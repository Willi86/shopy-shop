import { Router } from "express";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";

import {
  createEmailPayload,
  sendPreparedEmail,
} from "../integrations/emailAdapter.js";

// ============================================================
// CONFIGURATION
// ============================================================

const TICKET_COLUMNS = [
  "id",
  "ticket_number",
  "user_id",
  "order_id",
  "customer_name",
  "customer_email",
  "subject",
  "status",
  "priority",
  "assigned_to",
  "created_at",
  "updated_at",
  "resolved_at",
  "closed_at",
  "last_message_at",
].join(",");

const MESSAGE_COLUMNS = [
  "id",
  "ticket_id",
  "sender_type",
  "sender_user_id",
  "github_admin_id",
  "message",
  "created_at",
  "email_delivery_status",
  "email_provider_id",
  "email_sent_at",
  "email_error_code",
  "email_attempts",
  "email_last_attempt_at",
  "reply_request_id",
].join(",");

// Internal database fields must never be exposed
// through the administrator API.

const INTERNAL_MESSAGE_COLUMNS = `${MESSAGE_COLUMNS},email_payload`;

const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

const ATTEMPT_LOCK_MS = 120_000;

// ============================================================
// VALIDATION
// ============================================================

const idSchema = z.uuid();

const ticketUpdateSchema = z.strictObject({
  status: z.enum(["new", "open", "waiting_for_customer", "resolved", "closed"]),

  priority: z.enum(["low", "normal", "high", "urgent"]),
});

const replySchema = z.strictObject({
  requestId: z.uuid(),

  message: z.string().trim().min(1).max(5000),
});

// ============================================================
// HELPERS
// ============================================================

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function logError(operation, error) {
  console.error("[ADMIN SUPPORT]", {
    operation,

    errorName: error instanceof Error ? error.name : "UnknownError",
  });
}

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");

  next();
}

function firstRow(rows) {
  if (!Array.isArray(rows)) {
    throw new Error("Invalid database response.");
  }

  return rows[0] ?? null;
}

function publicMessage(message) {
  if (!message) {
    return null;
  }

  return Object.fromEntries(
    MESSAGE_COLUMNS.split(",").map((column) => [column, message[column]]),
  );
}

// ============================================================
// REPLY AUTHORIZATION
// ============================================================

function deriveReplyToken(ticketId, secret) {
  return createHmac("sha256", secret)
    .update(`sururhome:support:reply:v1:${ticketId}`, "utf8")
    .digest("hex");
}

function hashReplyToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// ============================================================
// EMAIL CONFIGURATION
// ============================================================

function getEmailConfiguration() {
  const from = process.env.SUPPORT_FROM_EMAIL
    ? `SururHome <${process.env.SUPPORT_FROM_EMAIL}>`
    : process.env.EMAIL_FROM;

  const replyTo = (process.env.SUPPORT_REPLY_TO ?? "").trim().toLowerCase();

  const inboundEmail = (process.env.SUPPORT_INBOUND_EMAIL ?? "")
    .trim()
    .toLowerCase();

  if (
    !from ||
    !z.email().safeParse(replyTo).success ||
    !z.email().safeParse(inboundEmail).success ||
    replyTo !== inboundEmail
  ) {
    throw new Error("Invalid support email configuration.");
  }

  return {
    from,
    replyTo,
  };
}

// ============================================================
// SUPPORT EMAIL TEMPLATE
// ============================================================

function createSupportEmail(ticket, message, replyToken) {
  const { from, replyTo } = getEmailConfiguration();

  // Prevent customer-controlled subjects from
  // introducing additional authorization markers.

  const cleanSubject = String(ticket.subject)
    .replace(/[\r\n]+/g, " ")
    .replaceAll("[", "(")
    .replaceAll("]", ")")
    .trim()
    .slice(0, 150);

  const subject =
    `[SururHome #${ticket.ticket_number} ref:${replyToken}] ` + cleanSubject;

  const text = [
    `Hola, ${ticket.customer_name}:`,
    "",
    "Hemos respondido a tu consulta.",
    "",
    message,
    "",
    `Consulta #${ticket.ticket_number}`,
    `Asunto: ${cleanSubject}`,
    "",
    "Puedes responder directamente a este correo.",
    "",
    "Con cariño,",
    "El equipo de SururHome",
  ].join("\n");

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1.0"
  >
  <title>Respuesta a tu consulta · SururHome</title>
</head>

<body style="
  margin:0;
  padding:0;
  background:#FAF5F2;
  color:#3A3531;
  font-family:Arial,Helvetica,sans-serif;
">

<table
  role="presentation"
  width="100%"
  cellspacing="0"
  cellpadding="0"
>
<tr>
<td align="center" style="padding:32px 16px;">

<table
  role="presentation"
  width="100%"
  cellspacing="0"
  cellpadding="0"
  style="
    max-width:600px;
    background:#ffffff;
    border-radius:16px;
  "
>

<tr>
<td align="center" style="padding:32px 24px;">

  <div
    lang="ar"
    dir="rtl"
    style="
      font-size:36px;
      color:#3A3531;
    "
  >سرور</div>

  <div style="
    font-family:Georgia,serif;
    font-size:24px;
    letter-spacing:4px;
  ">SURURHOME</div>

  <p style="
    font-size:11px;
    letter-spacing:2px;
    color:#746A65;
  ">HOGAR · AMOR · SIGNIFICADO</p>

</td>
</tr>

<tr>
<td style="padding:0 28px 24px;">

  <h1 style="
    font-family:Georgia,serif;
    font-size:26px;
    font-weight:normal;
  ">Estamos aquí para ayudarte</h1>

  <p>Hola, ${escapeHtml(ticket.customer_name)}:</p>

  <p style="line-height:1.7;">
    Hemos respondido a tu consulta.
  </p>

  <div style="
    background:#FAF5F2;
    border-left:3px solid #CDB5B1;
    padding:20px;
    border-radius:8px;
    line-height:1.8;
    overflow-wrap:anywhere;
  ">
    ${escapeHtml(message).replaceAll("\n", "<br>")}
  </div>

  <p style="
    font-size:13px;
    color:#746A65;
    line-height:1.7;
  ">
    Consulta #${escapeHtml(ticket.ticket_number)}
    <br>
    ${escapeHtml(cleanSubject)}
  </p>

  <p style="line-height:1.7;">
    Puedes responder directamente a este correo.
    Estaremos encantados de ayudarte.
  </p>

  <p>
    Con cariño,<br>
    <strong>El equipo de SururHome</strong>
  </p>

</td>
</tr>

<tr>
<td align="center" style="
  background:#C7D0C5;
  padding:20px;
  font-size:12px;
">
  SURURHOME · Atención al cliente
</td>
</tr>

</table>

</td>
</tr>
</table>

</body>
</html>
  `.trim();

  return createEmailPayload({
    from,
    to: ticket.customer_email,
    replyTo,
    subject,
    html,
    text,
  });
}

// ============================================================
// ROUTER
// ============================================================

export function createAdminSupportRouter({ paymentDb, requireAdmin }) {
  if (typeof paymentDb !== "function" || typeof requireAdmin !== "function") {
    throw new TypeError(
      "Admin support router requires database and authentication.",
    );
  }

  const configuredSecret = process.env.SUPPORT_REPLY_TOKEN_SECRET;

  if (!configuredSecret || !/^[a-f0-9]{64}$/i.test(configuredSecret)) {
    throw new Error(
      "SUPPORT_REPLY_TOKEN_SECRET must contain 64 hexadecimal characters.",
    );
  }

  const replyTokenSecret = Buffer.from(configuredSecret, "hex");

  const router = Router();

  router.use("/admin/support", preventCaching, requireAdmin);

  // ==========================================================
  // DATABASE HELPERS
  // ==========================================================

  async function getTicket(ticketId) {
    const params = new URLSearchParams({
      select: TICKET_COLUMNS,

      id: `eq.${ticketId}`,

      limit: "1",
    });

    return firstRow(await paymentDb(`/rest/v1/support_tickets?${params}`));
  }

  async function getReply(requestId) {
    const params = new URLSearchParams({
      select: INTERNAL_MESSAGE_COLUMNS,

      reply_request_id: `eq.${requestId}`,

      limit: "1",
    });

    return firstRow(
      await paymentDb(`/rest/v1/support_ticket_messages?${params}`),
    );
  }

  async function patchMessage(messageId, updates, filters = {}) {
    const params = new URLSearchParams({
      id: `eq.${messageId}`,

      select: INTERNAL_MESSAGE_COLUMNS,

      ...filters,
    });

    return firstRow(
      await paymentDb(`/rest/v1/support_ticket_messages?${params}`, {
        method: "PATCH",

        headers: {
          Prefer: "return=representation",
        },

        body: JSON.stringify(updates),
      }),
    );
  }

  async function registerReplyToken(ticketId) {
    const token = deriveReplyToken(ticketId, replyTokenSecret);

    const registered = await paymentDb(
      "/rest/v1/rpc/register_support_reply_token",
      {
        method: "POST",

        body: JSON.stringify({
          p_ticket_id: ticketId,

          p_reply_token_hash: hashReplyToken(token),
        }),
      },
    );

    if (registered !== true) {
      throw new Error("Support reply authorization could not be registered.");
    }

    return token;
  }

  async function insertPreparedReply({ ticket, adminId, requestId, message }) {
    const replyToken = await registerReplyToken(ticket.id);

    const payload = createSupportEmail(ticket, message, replyToken);

    const params = new URLSearchParams({
      select: INTERNAL_MESSAGE_COLUMNS,
    });

    try {
      return firstRow(
        await paymentDb(`/rest/v1/support_ticket_messages?${params}`, {
          method: "POST",

          headers: {
            Prefer: "return=representation",
          },

          body: JSON.stringify({
            ticket_id: ticket.id,

            sender_type: "admin",

            sender_user_id: null,

            github_admin_id: adminId,

            message,

            reply_request_id: requestId,

            email_delivery_status: "pending",

            email_attempts: 0,

            email_payload: payload,
          }),
        }),
      );
    } catch (insertError) {
      // Recover a concurrent insertion or an
      // uncertain database response.

      const existing = await getReply(requestId);

      if (!existing) {
        throw insertError;
      }

      return existing;
    }
  }

  // ==========================================================
  // GET /api/admin/support/tickets
  // ==========================================================

  router.get("/admin/support/tickets", async (_req, res) => {
    try {
      const params = new URLSearchParams({
        select: TICKET_COLUMNS,

        order: "updated_at.desc,id.asc",

        limit: "500",
      });

      const tickets = await paymentDb(`/rest/v1/support_tickets?${params}`);

      if (!Array.isArray(tickets)) {
        throw new Error("Invalid ticket response.");
      }

      return res.json({ tickets });
    } catch (error) {
      logError("list_tickets", error);

      return res.status(502).json({
        error: "No se han podido cargar las consultas.",

        code: "SUPPORT_TICKETS_LOAD_FAILED",
      });
    }
  });

  // ==========================================================
  // GET /api/admin/support/tickets/:id/messages
  // ==========================================================

  router.get("/admin/support/tickets/:id/messages", async (req, res) => {
    const id = idSchema.safeParse(req.params.id);

    if (!id.success) {
      return res.status(400).json({
        error: "El identificador no es válido.",

        code: "INVALID_TICKET_ID",
      });
    }

    try {
      const ticket = await getTicket(id.data);

      if (!ticket) {
        return res.status(404).json({
          error: "No se ha encontrado la consulta.",

          code: "TICKET_NOT_FOUND",
        });
      }

      const params = new URLSearchParams({
        select: MESSAGE_COLUMNS,

        ticket_id: `eq.${id.data}`,

        order: "created_at.asc,id.asc",
      });

      const messages = await paymentDb(
        `/rest/v1/support_ticket_messages?${params}`,
      );

      if (!Array.isArray(messages)) {
        throw new Error("Invalid message response.");
      }

      return res.json({
        messages: messages.map(publicMessage),
      });
    } catch (error) {
      logError("load_messages", error);

      return res.status(502).json({
        error: "No se ha podido cargar la conversación.",

        code: "SUPPORT_MESSAGES_LOAD_FAILED",
      });
    }
  });

  // ==========================================================
  // PATCH /api/admin/support/tickets/:id
  // ==========================================================

  router.patch("/admin/support/tickets/:id", async (req, res) => {
    const id = idSchema.safeParse(req.params.id);

    const parsed = ticketUpdateSchema.safeParse(req.body);

    if (!id.success || !parsed.success) {
      return res.status(400).json({
        error: "La información de la consulta no es válida.",

        code: "INVALID_TICKET_DATA",
      });
    }

    try {
      const ticket = await getTicket(id.data);

      if (!ticket) {
        return res.status(404).json({
          error: "No se ha encontrado la consulta.",

          code: "TICKET_NOT_FOUND",
        });
      }

      const now = new Date().toISOString();

      const updates = {
        status: parsed.data.status,

        priority: parsed.data.priority,

        updated_at: now,
      };

      if (parsed.data.status === "resolved") {
        updates.resolved_at = ticket.resolved_at ?? now;

        updates.closed_at = null;
      } else if (parsed.data.status === "closed") {
        updates.closed_at = ticket.closed_at ?? now;
      } else {
        updates.resolved_at = null;

        updates.closed_at = null;
      }

      const params = new URLSearchParams({
        id: `eq.${id.data}`,

        updated_at: `eq.${ticket.updated_at}`,

        select: TICKET_COLUMNS,
      });

      const updatedTicket = firstRow(
        await paymentDb(`/rest/v1/support_tickets?${params}`, {
          method: "PATCH",

          headers: {
            Prefer: "return=representation",
          },

          body: JSON.stringify(updates),
        }),
      );

      if (!updatedTicket) {
        return res.status(409).json({
          error:
            "La consulta ha cambiado. Actualiza la página e inténtalo de nuevo.",

          code: "TICKET_UPDATE_CONFLICT",
        });
      }

      return res.json({
        success: true,

        ticket: updatedTicket,
      });
    } catch (error) {
      logError("update_ticket", error);

      return res.status(502).json({
        error: "No se ha podido actualizar la consulta.",

        code: "TICKET_UPDATE_FAILED",
      });
    }
  });

  // ==========================================================
  // POST /api/admin/support/tickets/:id/reply
  // ==========================================================

  router.post("/admin/support/tickets/:id/reply", async (req, res) => {
    const adminId = idSchema.safeParse(res.locals.githubAdmin?.id);

    if (!adminId.success) {
      return res.status(401).json({
        error: "Se requiere una sesión de administrador.",

        code: "ADMIN_AUTH_REQUIRED",
      });
    }

    const id = idSchema.safeParse(req.params.id);

    const parsed = replySchema.safeParse(req.body);

    if (!id.success || !parsed.success) {
      return res.status(400).json({
        error: "La respuesta debe contener entre 1 y 5000 caracteres.",

        code: "INVALID_SUPPORT_REPLY",
      });
    }

    const { requestId, message } = parsed.data;

    try {
      const ticket = await getTicket(id.data);

      if (!ticket) {
        return res.status(404).json({
          error: "No se ha encontrado la consulta.",

          code: "TICKET_NOT_FOUND",
        });
      }

      let reply = await getReply(requestId);

      // ====================================================
      // PREPARE AND STORE A NEW REPLY
      // ====================================================

      if (!reply) {
        if (ticket.status === "closed") {
          return res.status(409).json({
            error: "Debes reabrir la consulta antes de responder.",

            code: "TICKET_CLOSED",
          });
        }

        // Validate configuration before preparing
        // and persisting the outgoing email.

        getEmailConfiguration();

        reply = await insertPreparedReply({
          ticket,

          adminId: adminId.data,

          requestId,

          message,
        });
      }

      // ====================================================
      // VERIFY REQUEST OWNERSHIP
      // ====================================================

      if (
        !reply ||
        reply.ticket_id !== ticket.id ||
        reply.github_admin_id !== adminId.data ||
        reply.message !== message
      ) {
        return res.status(409).json({
          error: "El identificador de esta respuesta ya está en uso.",

          code: "REPLY_REQUEST_CONFLICT",
        });
      }

      // ====================================================
      // RECOVER PREVIOUSLY ACCEPTED EMAIL
      // ====================================================

      if (reply.email_delivery_status === "sent") {
        return res.json({
          success: true,

          recovered: true,

          message: publicMessage(reply),
        });
      }

      // ====================================================
      // ENFORCE SAFE RETRY WINDOW
      // ====================================================

      const age = Date.now() - Date.parse(reply.created_at);

      if (!Number.isFinite(age) || age < 0 || age >= RETRY_WINDOW_MS) {
        return res.status(409).json({
          error:
            "El plazo de reintento ha terminado. Comprueba el envío antes de responder de nuevo.",

          code: "REPLY_RETRY_EXPIRED",
        });
      }

      // Legacy messages may not have an immutable
      // payload. Never reconstruct a previously
      // attempted email with different content.

      if (
        !reply.email_payload ||
        typeof reply.email_payload !== "object" ||
        Array.isArray(reply.email_payload)
      ) {
        return res.status(409).json({
          error:
            "Esta respuesta pertenece al sistema anterior. Comprueba su envío antes de crear una nueva.",

          code: "LEGACY_REPLY_REQUIRES_REVIEW",
        });
      }

      // ====================================================
      // CHECK ACTIVE DELIVERY ATTEMPT
      // ====================================================

      const lastAttempt = reply.email_last_attempt_at
        ? Date.parse(reply.email_last_attempt_at)
        : 0;

      if (
        reply.email_delivery_status === "pending" &&
        Number.isFinite(lastAttempt) &&
        Date.now() - lastAttempt < ATTEMPT_LOCK_MS
      ) {
        return res.status(409).json({
          error: "La respuesta se está enviando. Espera unos instantes.",

          code: "REPLY_IN_PROGRESS",
        });
      }

      if (
        !["pending", "failed", "unknown"].includes(reply.email_delivery_status)
      ) {
        return res.status(409).json({
          error: "No se puede reintentar esta respuesta.",

          code: "INVALID_REPLY_DELIVERY_STATE",
        });
      }

      // ====================================================
      // CLAIM DELIVERY ATTEMPT
      // ====================================================

      const attemptAt = new Date().toISOString();

      const claimed = await patchMessage(
        reply.id,

        {
          email_delivery_status: "pending",

          email_attempts: reply.email_attempts + 1,

          email_last_attempt_at: attemptAt,

          email_error_code: null,
        },

        {
          email_attempts: `eq.${reply.email_attempts}`,

          email_delivery_status: `eq.${reply.email_delivery_status}`,
        },
      );

      if (!claimed) {
        return res.status(409).json({
          error: "La respuesta se está procesando.",

          code: "REPLY_IN_PROGRESS",
        });
      }

      const attemptFilters = {
        email_attempts: `eq.${claimed.email_attempts}`,

        email_delivery_status: "eq.pending",
      };

      // ====================================================
      // SEND THE EXACT STORED PAYLOAD
      // ====================================================

      let emailResult;

      try {
        emailResult = await sendPreparedEmail({
          payload: claimed.email_payload,

          idempotencyKey: `support-reply/${claimed.id}`,
        });

        if (typeof emailResult?.id !== "string" || !emailResult.id.trim()) {
          throw new Error("Email provider acceptance could not be confirmed.");
        }
      } catch (error) {
        logError("send_support_email", error);

        const errorCode =
          typeof error?.code === "string" &&
          /^[A-Z0-9_]{1,100}$/.test(error.code)
            ? error.code
            : "EMAIL_DELIVERY_UNCONFIRMED";

        // Conservatively treat uncertain provider
        // responses as unknown. The same payload
        // and idempotency key will be reused.

        await patchMessage(
          claimed.id,

          {
            email_delivery_status: "unknown",

            email_error_code: errorCode,
          },

          attemptFilters,
        );

        return res.status(502).json({
          error:
            "La respuesta se ha guardado, pero no se ha podido confirmar el envío del correo.",

          code: "SUPPORT_EMAIL_FAILED",

          messageId: claimed.id,

          requestId,
        });
      }

      // ====================================================
      // PERSIST PROVIDER ACCEPTANCE
      // ====================================================

      const sentReply = await patchMessage(
        claimed.id,

        {
          email_delivery_status: "sent",

          email_provider_id: emailResult.id,

          email_sent_at: new Date().toISOString(),

          email_error_code: null,
        },

        attemptFilters,
      );

      if (!sentReply) {
        throw new Error(
          "Email accepted but delivery state could not be updated.",
        );
      }

      return res.json({
        success: true,

        recovered: false,

        message: publicMessage(sentReply),
      });
    } catch (error) {
      logError("create_support_reply", error);

      return res.status(502).json({
        error:
          "No se ha podido confirmar la respuesta. Conserva el identificador para volver a intentarlo.",

        code: "SUPPORT_REPLY_UNCONFIRMED",

        requestId,
      });
    }
  });

  return router;
}
