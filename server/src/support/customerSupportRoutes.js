import { Router } from "express";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";

import { optionalCustomer } from "../../auth/googleAuthRoutes.js";
import { requireCartUser } from "../../auth/cartAuth.js";

// ============================================================
// 1. SECURITY CONSTANTS
// ============================================================

const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";

const TURNSTILE_TIMEOUT_MS = 8000;

const RATE_LIMITS = Object.freeze({
  ip: {
    scope: "support_ticket_ip",
    maxRequests: 5,
    windowSeconds: 900,
  },

  email: {
    scope: "support_ticket_email",
    maxRequests: 3,
    windowSeconds: 3600,
  },
});

const HASH_PATTERN = /^[a-f0-9]{64}$/u;

// ============================================================
// 2. REQUEST VALIDATION
// ============================================================

const createSupportTicketSchema = z.strictObject({
  requestId: z.uuidv4("El identificador de la solicitud no es válido."),

  customerName: z
    .string()
    .trim()
    .min(2, "Introduce tu nombre.")
    .max(100, "El nombre es demasiado largo."),

  customerEmail: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email("Introduce un correo electrónico válido.")),

  subject: z
    .string()
    .trim()
    .min(3, "Introduce un asunto.")
    .max(150, "El asunto es demasiado largo.")
    .refine(
      (value) => !/[\u0000-\u001f\u007f]/u.test(value),
      "El asunto contiene caracteres no válidos.",
    ),

  message: z
    .string()
    .trim()
    .min(10, "El mensaje debe contener al menos 10 caracteres.")
    .max(5000, "El mensaje no puede superar los 5000 caracteres."),

  orderId: z
    .preprocess(
      (value) => (value === "" ? null : value),
      z.uuid("La referencia del pedido no es válida.").nullable(),
    )
    .optional()
    .default(null),

  turnstileToken: z
    .string()
    .trim()
    .min(1, "Completa la verificación de seguridad.")
    .max(2048),
});

const customerSchema = z.object({
  id: z.uuid(),
  email: z.email(),
});

const rateLimitResultSchema = z.object({
  allowed: z.boolean(),
  remaining: z.number().int().nonnegative(),
  retry_after_seconds: z.number().int().nonnegative(),
  reset_at: z.string(),
});

const ticketResultSchema = z.object({
  ticket_id: z.uuid(),
  ticket_number: z.coerce.number().int().positive().safe(),
  recovered: z.boolean(),
});

const existingRequestSchema = z.object({
  request_id: z.uuid(),
  request_hash: z.string().regex(HASH_PATTERN),
  ticket_id: z.uuid(),
  expires_at: z.string(),
});

const existingTicketSchema = z.object({
  id: z.uuid(),
  ticket_number: z.coerce.number().int().positive().safe(),
});

const turnstileResponseSchema = z.object({
  success: z.boolean(),
  challenge_ts: z.string().optional(),
  hostname: z.string().optional(),
  action: z.string().optional(),
  "error-codes": z.array(z.string()).optional(),
});

// ============================================================
// 3. APPLICATION ERRORS
// ============================================================

class SupportError extends Error {
  constructor(status, code, message, retryAfter = null) {
    super(message);

    this.name = "SupportError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

// ============================================================
// 4. ENVIRONMENT CONFIGURATION
// ============================================================

function isProduction() {
  return process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
}

function getSecurityConfig() {
  const production = isProduction();

  const apiSecuritySecret = process.env.API_SECURITY_SECRET?.trim();

  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY?.trim();

  const expectedAction =
    process.env.TURNSTILE_EXPECTED_ACTION?.trim() || "support_ticket";

  const allowedHostnames = new Set(
    (process.env.TURNSTILE_ALLOWED_HOSTNAMES ?? "")
      .split(",")
      .map((hostname) => hostname.trim().toLowerCase())
      .filter(Boolean),
  );

  const frontendOrigin = new URL(
    process.env.FRONTEND_ORIGIN ?? "http://localhost:5173",
  ).origin;

  if (!apiSecuritySecret || !HASH_PATTERN.test(apiSecuritySecret)) {
    throw new Error(
      "API_SECURITY_SECRET must contain 64 hexadecimal characters",
    );
  }

  if (!turnstileSecret) {
    throw new Error("TURNSTILE_SECRET_KEY is missing");
  }

  if (allowedHostnames.size === 0) {
    throw new Error("TURNSTILE_ALLOWED_HOSTNAMES is missing");
  }

  if (!/^[a-zA-Z0-9_-]{1,32}$/u.test(expectedAction)) {
    throw new Error("Invalid Turnstile action configuration");
  }

  const usingTestSecret = turnstileSecret === TURNSTILE_TEST_SECRET;

  // Never allow Cloudflare test credentials in production.

  if (production && (usingTestSecret || /^[123]x0+/u.test(turnstileSecret))) {
    throw new Error("Turnstile test credentials are forbidden in production");
  }

  if (production && new URL(frontendOrigin).protocol !== "https:") {
    throw new Error("Production frontend origin must use HTTPS");
  }

  if (
    production &&
    (allowedHostnames.has("localhost") || allowedHostnames.has("127.0.0.1"))
  ) {
    throw new Error("Local development hostnames are forbidden in production");
  }

  return {
    production,
    frontendOrigin,
    apiSecuritySecret,
    turnstileSecret,
    expectedAction,
    allowedHostnames,
    usingTestSecret,
  };
}

// ============================================================
// 5. PRIVACY-PRESERVING HASHING
// ============================================================

function createSecurityHash(config, namespace, value) {
  return createHmac("sha256", Buffer.from(config.apiSecuritySecret, "hex"))
    .update(namespace)
    .update("\u0000")
    .update(value)
    .digest("hex");
}

function hashesMatch(first, second) {
  if (!HASH_PATTERN.test(first) || !HASH_PATTERN.test(second)) {
    return false;
  }

  return timingSafeEqual(Buffer.from(first, "hex"), Buffer.from(second, "hex"));
}

function createRequestHash(config, request) {
  // The Turnstile token is intentionally excluded.
  // Customers can retry using a fresh challenge token.

  const canonicalRequest = JSON.stringify({
    version: 1,

    customerName: request.customerName,
    customerEmail: request.customerEmail,
    subject: request.subject,
    message: request.message,

    orderId: request.orderId ?? null,
    userId: request.userId ?? null,
    verifiedCustomerId: request.verifiedCustomerId ?? null,
  });

  return createSecurityHash(config, "support-ticket-request", canonicalRequest);
}

// ============================================================
// 6. HTTP SECURITY MIDDLEWARE
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  return next();
}

function validateRequestOrigin(config) {
  return function checkOrigin(req, res, next) {
    if (req.get("origin") !== config.frontendOrigin) {
      return res.status(403).json({
        code: "INVALID_REQUEST_ORIGIN",
        error: "El origen de la solicitud no está permitido.",
      });
    }

    return next();
  };
}

function requireJson(req, res, next) {
  if (!req.is("application/json")) {
    return res.status(415).json({
      code: "INVALID_CONTENT_TYPE",
      error: "El formato de la solicitud no es válido.",
    });
  }

  return next();
}

function optionalCartUser(req, res, next) {
  res.locals.cartUserId = null;

  if (req.get("authorization") === undefined) {
    return next();
  }

  return requireCartUser(req, res, next);
}

// ============================================================
// 7. CLIENT IP RESOLUTION
// ============================================================

function getClientIp(req) {
  // Use Express's trusted proxy resolution.
  // Never trust arbitrary forwarded headers directly.

  let ip = req.ip ?? req.socket.remoteAddress;

  if (typeof ip !== "string") {
    throw new SupportError(
      503,
      "CLIENT_IDENTITY_UNAVAILABLE",
      "No se pudo procesar la solicitud.",
    );
  }

  ip = ip.trim().toLowerCase();

  // Normalize IPv4-mapped IPv6 addresses.

  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) {
    ip = ip.slice(7);
  }

  if (isIP(ip) === 0) {
    throw new SupportError(
      503,
      "CLIENT_IDENTITY_UNAVAILABLE",
      "No se pudo procesar la solicitud.",
    );
  }

  return ip;
}

// ============================================================
// 8. PERSISTENT DATABASE RATE LIMITING
// ============================================================

async function consumeRateLimit(paymentDb, config, rule, identifier) {
  const identifierHash = createSecurityHash(
    config,
    `rate-limit:${rule.scope}`,
    identifier,
  );

  const result = await paymentDb("/rest/v1/rpc/consume_api_rate_limit", {
    method: "POST",

    body: JSON.stringify({
      p_scope: rule.scope,
      p_identifier_hash: identifierHash,
      p_max_requests: rule.maxRequests,
      p_window_seconds: rule.windowSeconds,
    }),
  });

  if (!Array.isArray(result) || result.length !== 1) {
    throw new Error("Unexpected rate-limit response");
  }

  const rateLimit = rateLimitResultSchema.parse(result[0]);

  if (!rateLimit.allowed) {
    throw new SupportError(
      429,
      "SUPPORT_RATE_LIMITED",
      "Has enviado demasiadas solicitudes. Inténtalo más tarde.",
      Math.max(1, rateLimit.retry_after_seconds),
    );
  }

  return rateLimit;
}

// ============================================================
// 9. CLOUDFLARE TURNSTILE VERIFICATION
// ============================================================

async function verifyTurnstile(config, token, clientIp) {
  const verificationId = randomUUID();

  const form = new URLSearchParams({
    secret: config.turnstileSecret,
    response: token,
    remoteip: clientIp,
    idempotency_key: verificationId,
  });

  let response;

  try {
    response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",

      headers: {
        "Content-Type": "application/x-www-form-urlencoded",

        Accept: "application/json",
      },

      body: form,

      cache: "no-store",
      redirect: "error",

      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
  } catch {
    throw new SupportError(
      503,
      "TURNSTILE_UNAVAILABLE",
      "La verificación de seguridad no está disponible. Inténtalo de nuevo.",
    );
  }

  if (!response.ok) {
    throw new SupportError(
      503,
      "TURNSTILE_UNAVAILABLE",
      "La verificación de seguridad no está disponible.",
    );
  }

  const validation = turnstileResponseSchema.safeParse(await response.json());

  if (!validation.success) {
    throw new SupportError(
      503,
      "TURNSTILE_INVALID_RESPONSE",
      "No se pudo completar la verificación de seguridad.",
    );
  }

  const result = validation.data;

  if (!result.success) {
    const errorCodes = result["error-codes"] ?? [];

    if (
      errorCodes.includes("internal-error") ||
      errorCodes.includes("invalid-input-secret") ||
      errorCodes.includes("missing-input-secret")
    ) {
      throw new SupportError(
        503,
        "TURNSTILE_UNAVAILABLE",
        "La verificación de seguridad no está disponible.",
      );
    }

    throw new SupportError(
      400,
      "TURNSTILE_VERIFICATION_FAILED",
      "Completa de nuevo la verificación de seguridad.",
    );
  }

  // Cloudflare dummy credentials return test metadata.
  // Skip production metadata checks only in development.

  if (!config.production && config.usingTestSecret) {
    return;
  }

  const hostname = result.hostname?.trim().toLowerCase();

  if (!hostname || !config.allowedHostnames.has(hostname)) {
    throw new SupportError(
      403,
      "TURNSTILE_HOSTNAME_MISMATCH",
      "No se pudo verificar el origen de la solicitud.",
    );
  }

  if (result.action !== config.expectedAction) {
    throw new SupportError(
      403,
      "TURNSTILE_ACTION_MISMATCH",
      "La verificación de seguridad no es válida.",
    );
  }
}

// ============================================================
// 10. VERIFIED CUSTOMER LOOKUP
// ============================================================

async function findVerifiedCustomer(paymentDb, customerId) {
  if (!customerId) {
    return null;
  }

  const validation = z.uuid().safeParse(customerId);

  if (!validation.success) {
    throw new SupportError(
      401,
      "CUSTOMER_SESSION_INVALID",
      "Tu sesión no es válida. Vuelve a iniciar sesión.",
    );
  }

  const params = new URLSearchParams({
    select: "id,email",
    id: `eq.${validation.data}`,
    limit: "1",
  });

  const customers = await paymentDb(`/rest/v1/customers?${params.toString()}`);

  if (!Array.isArray(customers) || customers.length !== 1) {
    throw new SupportError(
      401,
      "CUSTOMER_SESSION_INVALID",
      "Tu sesión ha caducado. Vuelve a iniciar sesión.",
    );
  }

  return customerSchema.parse(customers[0]);
}

// ============================================================
// 11. ORDER OWNERSHIP
// ============================================================

async function verifyOrderOwnership(paymentDb, customerId, orderId) {
  if (!orderId) {
    return;
  }

  if (!customerId) {
    throw new SupportError(
      403,
      "ORDER_OWNERSHIP_REQUIRED",
      "Inicia sesión para vincular un pedido a tu consulta.",
    );
  }

  const params = new URLSearchParams({
    select: "id",
    id: `eq.${orderId}`,
    customer_id: `eq.${customerId}`,
    limit: "1",
  });

  const orders = await paymentDb(`/rest/v1/orders?${params.toString()}`);

  if (!Array.isArray(orders) || orders.length !== 1) {
    throw new SupportError(
      403,
      "ORDER_OWNERSHIP_REQUIRED",
      "No se pudo verificar la referencia del pedido.",
    );
  }
}

// ============================================================
// 12. IDEMPOTENT REQUEST RECOVERY
// ============================================================

async function recoverExistingTicket(paymentDb, requestId, requestHash) {
  const requestParams = new URLSearchParams({
    select: "request_id,request_hash,ticket_id,expires_at",

    request_id: `eq.${requestId}`,
    limit: "1",
  });

  const requests = await paymentDb(
    `/rest/v1/support_ticket_requests?${requestParams.toString()}`,
  );

  if (!Array.isArray(requests)) {
    throw new Error("Unexpected support request lookup response");
  }

  if (requests.length === 0) {
    return null;
  }

  const existingRequest = existingRequestSchema.parse(requests[0]);

  if (!hashesMatch(existingRequest.request_hash, requestHash)) {
    throw new SupportError(
      409,
      "SUPPORT_REQUEST_CONFLICT",
      "Esta solicitud ya se ha utilizado con otros datos.",
    );
  }

  const expiresAt = Date.parse(existingRequest.expires_at);

  if (!Number.isFinite(expiresAt)) {
    throw new Error("Invalid support request expiration");
  }

  if (expiresAt <= Date.now()) {
    throw new SupportError(
      409,
      "SUPPORT_REQUEST_EXPIRED",
      "La solicitud ha caducado. Contacta con nosotros antes de volver a enviarla.",
    );
  }

  const ticketParams = new URLSearchParams({
    select: "id,ticket_number",
    id: `eq.${existingRequest.ticket_id}`,
    limit: "1",
  });

  const tickets = await paymentDb(
    `/rest/v1/support_tickets?${ticketParams.toString()}`,
  );

  if (!Array.isArray(tickets) || tickets.length !== 1) {
    throw new SupportError(
      409,
      "SUPPORT_TICKET_UNAVAILABLE",
      "No se pudo recuperar la consulta original.",
    );
  }

  const ticket = existingTicketSchema.parse(tickets[0]);

  return {
    ticket_id: ticket.id,
    ticket_number: ticket.ticket_number,
    recovered: true,
  };
}

// ============================================================
// 13. ATOMIC SUPPORT TICKET CREATION
// ============================================================

async function createSupportTicket(paymentDb, request, requestHash) {
  try {
    const result = await paymentDb(
      "/rest/v1/rpc/create_idempotent_support_ticket",
      {
        method: "POST",

        body: JSON.stringify({
          p_request_id: request.requestId,
          p_request_hash: requestHash,

          p_customer_name: request.customerName,
          p_customer_email: request.customerEmail,
          p_subject: request.subject,
          p_message: request.message,

          p_user_id: request.userId ?? null,
          p_order_id: request.orderId ?? null,

          p_verified_customer_id: request.verifiedCustomerId ?? null,
        }),
      },
    );

    if (!Array.isArray(result) || result.length !== 1) {
      throw new Error("Unexpected support ticket creation result");
    }

    return ticketResultSchema.parse(result[0]);
  } catch (error) {
    // The database might have committed successfully
    // even if the HTTP response was interrupted.

    const recovered = await recoverExistingTicket(
      paymentDb,
      request.requestId,
      requestHash,
    );

    if (recovered) {
      return recovered;
    }

    throw error;
  }
}

// ============================================================
// 14. HTTP RESPONSES
// ============================================================

function sendTicketResponse(res, ticket) {
  return res.status(ticket.recovered ? 200 : 201).json({
    ticketId: ticket.ticket_id,
    ticketNumber: ticket.ticket_number,
    recovered: ticket.recovered,

    message:
      "Hemos recibido tu consulta. Nuestro equipo se pondrá en contacto contigo.",
  });
}

function sendSupportError(res, error) {
  if (error instanceof SupportError) {
    if (error.retryAfter !== null) {
      res.setHeader("Retry-After", String(error.retryAfter));
    }

    return res.status(error.status).json({
      code: error.code,
      error: error.message,
    });
  }

  // Never log customer messages, emails, tokens,
  // secrets or raw IP addresses here.
  console.error("Customer support request failed", {
    errorName: error instanceof Error ? error.name : "UnknownError",

    ...(!isProduction() && error instanceof Error
      ? {
          errorMessage: error.message,
          stack: error.stack,
          cause: error.cause,
        }
      : {}),
  });

  return res.status(503).json({
    code: "SUPPORT_CREATION_FAILED",

    error:
      "No hemos podido confirmar el envío de tu consulta. Inténtalo de nuevo sin modificar los datos.",
  });
}

// ============================================================
// 15. CUSTOMER SUPPORT ROUTER
// ============================================================

export function createCustomerSupportRouter({ paymentDb }) {
  if (typeof paymentDb !== "function") {
    throw new TypeError(
      "Customer support requires a database request function",
    );
  }

  // Validate configuration during server startup.
  // Invalid production security settings must fail closed.

  const config = getSecurityConfig();

  const router = Router();

  // ----------------------------------------------------------
  // POST /api/support/tickets
  // ----------------------------------------------------------

  router.post(
    "/support/tickets",

    preventCaching,
    validateRequestOrigin(config),
    requireJson,

    // Persistent IP protection applies before expensive
    // authentication and external verification requests.

    async (req, res, next) => {
      try {
        const validation = createSupportTicketSchema.safeParse(req.body);

        if (!validation.success) {
          return res.status(400).json({
            code: "INVALID_SUPPORT_REQUEST",

            error:
              validation.error.issues[0]?.message ??
              "Comprueba los datos del formulario.",
          });
        }

        res.locals.supportRequest = validation.data;

        const clientIp = getClientIp(req);

        res.locals.supportClientIp = clientIp;

        await consumeRateLimit(paymentDb, config, RATE_LIMITS.ip, clientIp);

        return next();
      } catch (error) {
        return sendSupportError(res, error);
      }
    },

    optionalCustomer,
    optionalCartUser,

    async (_req, res) => {
      try {
        const body = res.locals.supportRequest;

        const clientIp = res.locals.supportClientIp;

        // Verify customer identity using existing
        // server-side authentication middleware.

        const verifiedCustomer = await findVerifiedCustomer(
          paymentDb,
          res.locals.customerId,
        );

        const contactEmail = verifiedCustomer
          ? verifiedCustomer.email.trim().toLowerCase()
          : body.customerEmail;

        const request = {
          requestId: body.requestId,

          customerName: body.customerName,
          customerEmail: contactEmail,
          subject: body.subject,
          message: body.message,

          orderId: body.orderId ?? null,

          userId: res.locals.cartUserId ?? null,

          verifiedCustomerId: verifiedCustomer?.id ?? null,
        };

        // Verify optional order ownership.

        await verifyOrderOwnership(
          paymentDb,
          request.verifiedCustomerId,
          request.orderId,
        );

        // Build a deterministic request fingerprint.

        const requestHash = createRequestHash(config, request);

        // Recover completed submissions before consuming
        // another email allowance or Turnstile token.

        const existingTicket = await recoverExistingTicket(
          paymentDb,
          request.requestId,
          requestHash,
        );

        if (existingTicket) {
          return sendTicketResponse(res, existingTicket);
        }

        // Verify the Turnstile token with Cloudflare.

        await verifyTurnstile(config, body.turnstileToken, clientIp);

        // Prevent repeated submissions targeting
        // the same email address.

        await consumeRateLimit(
          paymentDb,
          config,
          RATE_LIMITS.email,
          contactEmail,
        );

        // Atomically create the ticket, first message
        // and idempotency record.

        const ticket = await createSupportTicket(
          paymentDb,
          request,
          requestHash,
        );

        return sendTicketResponse(res, ticket);
      } catch (error) {
        return sendSupportError(res, error);
      }
    },
  );

  return router;
}
