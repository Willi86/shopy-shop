import { z } from "zod";

const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const EMAIL_REQUEST_TIMEOUT_MS = 8000;

// ============================================================
// EMAIL SCHEMAS
// ============================================================

const emailPayloadSchema = z.strictObject({
  from: z.string().trim().min(1).max(500),

  to: z.array(z.email()).min(1).max(50),

  reply_to: z.union([z.email(), z.array(z.email()).min(1).max(50)]).optional(),

  subject: z.string().min(1).max(998),

  html: z.string().min(1),

  text: z.string().min(1),
});

const idempotencyKeySchema = z.string().min(1).max(256);

const resendResponseSchema = z.object({
  id: z.string().min(1),
});

// ============================================================
// EMAIL DELIVERY ERROR
// ============================================================

export class EmailDeliveryError extends Error {
  constructor(
    message,
    {
      statusCode = null,
      retryable = true,
      code = "EMAIL_DELIVERY_FAILED",
    } = {},
  ) {
    super(message);

    this.name = "EmailDeliveryError";
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.code = code;
  }
}

// ============================================================
// 1. BUILD THE COMPLETE EMAIL PAYLOAD
// ============================================================

export function createEmailPayload({
  to,
  subject,
  html,
  text,
  replyTo,
  from = process.env.EMAIL_FROM,
}) {
  if (!from) {
    throw new EmailDeliveryError("Email sender is not configured", {
      code: "EMAIL_SENDER_NOT_CONFIGURED",
      retryable: false,
    });
  }

  return emailPayloadSchema.parse({
    from,

    to: Array.isArray(to) ? to : [to],

    subject,

    html,

    text,

    ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
  });
}

// ============================================================
// 2. VALIDATE A STORED EMAIL PAYLOAD
// ============================================================

export function validateEmailPayload(payload) {
  return emailPayloadSchema.parse(payload);
}

// ============================================================
// 3. SEND AN IMMUTABLE EMAIL PAYLOAD
// ============================================================

export async function sendPreparedEmail({ payload, idempotencyKey }) {
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    throw new EmailDeliveryError("Email provider is not configured", {
      code: "EMAIL_PROVIDER_NOT_CONFIGURED",
      retryable: false,
    });
  }

  const validatedPayload = validateEmailPayload(payload);

  const validatedKey = idempotencyKeySchema.parse(idempotencyKey);

  let response;

  try {
    response = await fetch(RESEND_EMAILS_URL, {
      method: "POST",

      headers: {
        Authorization: `Bearer ${apiKey}`,

        "Content-Type": "application/json",

        "Idempotency-Key": validatedKey,
      },

      body: JSON.stringify(validatedPayload),

      signal: AbortSignal.timeout(EMAIL_REQUEST_TIMEOUT_MS),

      cache: "no-store",

      redirect: "error",
    });
  } catch {
    throw new EmailDeliveryError("Email provider request failed or timed out", {
      code: "EMAIL_NETWORK_ERROR",
      retryable: true,
    });
  }

  let body = null;

  try {
    body = await response.json();
  } catch {
    // Invalid provider response is handled below.
  }

  // ==========================================================
  // 4. HANDLE PROVIDER ERRORS
  // ==========================================================

  if (!response.ok) {
    const statusCode = response.status;

    const retryable =
      statusCode === 408 ||
      statusCode === 409 ||
      statusCode === 425 ||
      statusCode === 429 ||
      statusCode >= 500;

    throw new EmailDeliveryError(`Email provider returned HTTP ${statusCode}`, {
      statusCode,

      retryable,

      code: "EMAIL_PROVIDER_REJECTED",
    });
  }

  // ==========================================================
  // 5. VALIDATE SUCCESSFUL PROVIDER RESPONSE
  // ==========================================================

  const result = resendResponseSchema.safeParse(body);

  if (!result.success) {
    throw new EmailDeliveryError(
      "Email provider returned an invalid success response",
      {
        statusCode: response.status,

        retryable: true,

        code: "EMAIL_RESPONSE_INVALID",
      },
    );
  }

  return result.data;
}

// ============================================================
// 6. BACKWARD-COMPATIBLE EMAIL FUNCTION
// ============================================================

export async function sendEmail({
  to,
  subject,
  html,
  text,
  idempotencyKey,
  replyTo,
  from,
}) {
  const payload = createEmailPayload({
    to,
    subject,
    html,
    text,
    replyTo,
    from,
  });

  return sendPreparedEmail({
    payload,
    idempotencyKey,
  });
}
