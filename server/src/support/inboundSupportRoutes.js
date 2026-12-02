import { Router, raw } from "express";
import { createHash } from "node:crypto";
import { Webhook } from "svix";
import { z } from "zod";

// ============================================================
// CONFIGURATION
// ============================================================

const WEBHOOK_PATH = "/webhooks/resend/inbound";

const RESEND_API_URL = "https://api.resend.com/emails/receiving";

const REQUEST_TIMEOUT_MS = 10000;

const MAX_MESSAGE_LENGTH = 5000;

const MAX_EMAIL_BODY_LENGTH = 250000;

// ============================================================
// VALIDATION
// ============================================================

const webhookEventSchema = z.object({
  type: z.string(),
});

const receivedEventSchema = z.object({
  type: z.literal("email.received"),

  data: z.object({
    email_id: z.uuid(),

    from: z.string().min(1).max(1000),

    to: z.array(z.string().min(1).max(1000)).min(1).max(100),

    subject: z.string().max(2000),
  }),
});

const receivedEmailSchema = z.object({
  from: z.string().min(1).max(1000),

  to: z.array(z.string().min(1).max(1000)).min(1).max(100),

  subject: z.string().max(2000),

  text: z.string().nullish(),

  html: z.string().nullish(),
});

const processingResultSchema = z
  .array(
    z.object({
      outcome: z.enum(["processed", "duplicate", "ignored"]),

      ticket_id: z.uuid().nullable(),

      message_id: z.uuid().nullable(),
    }),
  )
  .length(1);

// ============================================================
// EMAIL ADDRESS NORMALIZATION
// ============================================================

function extractEmailAddress(value) {
  if (typeof value !== "string") {
    return null;
  }

  const normalized = value.trim();

  const match = normalized.match(/<([^<>]+)>\s*$/);

  const address = (match ? match[1] : normalized).trim().toLowerCase();

  const result = z.email().max(254).safeParse(address);

  return result.success ? result.data : null;
}

function hasExpectedRecipient(recipients, expectedAddress) {
  return recipients.some(
    (recipient) => extractEmailAddress(recipient) === expectedAddress,
  );
}

// ============================================================
// SECURE REPLY AUTHORIZATION
// ============================================================

// Expected outgoing subject:
//
// [SururHome #4 ref:64-character-hex-token]
//
// Only the SHA-256 hash of the token is stored
// in the support ticket.

function extractReplyAuthorization(subject) {
  const matches = [
    ...subject.matchAll(/\[SururHome #([1-9]\d{0,15}) ref:([a-f0-9]{64})\]/gi),
  ];

  if (matches.length !== 1) {
    return null;
  }

  const ticketNumber = Number(matches[0][1]);

  const replyToken = matches[0][2].toLowerCase();

  if (!Number.isSafeInteger(ticketNumber) || ticketNumber < 1) {
    return null;
  }

  const replyTokenHash = createHash("sha256")
    .update(replyToken, "utf8")
    .digest("hex");

  return {
    ticketNumber,
    replyTokenHash,
  };
}

// ============================================================
// EMAIL CONTENT NORMALIZATION
// ============================================================

function decodeHtmlEntities(value) {
  const namedEntities = {
    nbsp: " ",
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
  };

  return value.replace(
    /&(#x[0-9a-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);/gi,

    (original, entity) => {
      const normalized = entity.toLowerCase();

      if (Object.hasOwn(namedEntities, normalized)) {
        return namedEntities[normalized];
      }

      const codePoint = normalized.startsWith("#x")
        ? Number.parseInt(normalized.slice(2), 16)
        : Number.parseInt(normalized.slice(1), 10);

      if (
        !Number.isInteger(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return original;
      }

      return String.fromCodePoint(codePoint);
    },
  );
}

function htmlToPlainText(html) {
  const boundedHtml = html.slice(0, MAX_EMAIL_BODY_LENGTH);

  const plainText = boundedHtml

    .replace(/<!--[\s\S]*?-->/g, "")

    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")

    .replace(/<blockquote\b[^>]*>[\s\S]*$/i, "")

    .replace(/<br\b[^>]*>/gi, "\n")

    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, "\n")

    .replace(/<[^>]+>/g, "");

  return decodeHtmlEntities(plainText);
}

// ============================================================
// REMOVE QUOTED EMAIL CONVERSATIONS
// ============================================================

function cleanCustomerReply(text) {
  if (typeof text !== "string") {
    return "";
  }

  let cleaned = text

    .slice(0, MAX_EMAIL_BODY_LENGTH)

    .replace(/\r\n?/g, "\n")

    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")

    .replace(/\u00a0/g, " ");

  // Supports Spanish and English email clients.
  // Includes Yahoo's inline reply markers.

  const quoteMarkers = [
    /(?:^|\s)En\s+(?:lunes|martes|miércoles|miercoles|jueves|viernes|sábado|sabado|domingo),[^\n]{0,1000}?escribió:/i,

    /(?:^|\n)\s*El\s+[^\n]{0,1000}?escribió:/i,

    /(?:^|\n)\s*On\s+[^\n]{0,1000}?wrote:/i,

    /\n-{2,}\s*Original Message\s*-{2,}/i,

    /\n-{2,}\s*Mensaje original\s*-{2,}/i,

    /\n(?:From|De):\s+/i,

    /\n(?:Sent|Enviado):\s+/i,
  ];

  let cutAt = cleaned.length;

  for (const marker of quoteMarkers) {
    const match = cleaned.match(marker);

    if (match && typeof match.index === "number") {
      cutAt = Math.min(cutAt, match.index);
    }
  }

  cleaned = cleaned.slice(0, cutAt);

  const replyLines = [];

  for (const line of cleaned.split("\n")) {
    if (line.trim().startsWith(">")) {
      break;
    }

    replyLines.push(line);
  }

  const normalized = replyLines
    .join("\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // Truncate by Unicode code points to avoid
  // splitting surrogate pairs.

  return Array.from(normalized).slice(0, MAX_MESSAGE_LENGTH).join("");
}

function getCustomerMessage(email) {
  const plainText = cleanCustomerReply(email.text ?? "");

  if (plainText) {
    return plainText;
  }

  if (email.html) {
    return cleanCustomerReply(htmlToPlainText(email.html));
  }

  return "";
}

// ============================================================
// RESEND RECEIVING API
// ============================================================

async function retrieveReceivedEmail(emailId, apiKey) {
  const response = await fetch(
    `${RESEND_API_URL}/${encodeURIComponent(emailId)}`,
    {
      method: "GET",

      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },

      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),

      cache: "no-store",

      redirect: "error",
    },
  );

  if (!response.ok) {
    throw new Error(`Resend receiving API returned ${response.status}`);
  }

  const payload = await response.json();

  return receivedEmailSchema.parse(payload);
}

// ============================================================
// ROUTER FACTORY
// ============================================================

export function createInboundSupportRouter({ paymentDb }) {
  const router = Router();

  const resendApiKey = process.env.RESEND_INBOUND_API_KEY;

  const webhookSecret = process.env.RESEND_WEBHOOK_SECRET;

  const supportInboundEmail = extractEmailAddress(
    process.env.SUPPORT_INBOUND_EMAIL,
  );

  if (
    !resendApiKey?.startsWith("re_") ||
    !webhookSecret?.startsWith("whsec_") ||
    !supportInboundEmail
  ) {
    throw new Error("Missing or invalid inbound support configuration");
  }

  const verifier = new Webhook(webhookSecret);

  // ==========================================================
  // INBOUND WEBHOOK
  // ==========================================================

  router.post(
    WEBHOOK_PATH,

    raw({
      type: "application/json",

      limit: "256kb",

      inflate: false,
    }),

    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");

      // ======================================================
      // 1. VALIDATE RAW REQUEST
      // ======================================================

      if (!req.is("application/json")) {
        return res.status(415).json({
          error: "Unsupported content type",
        });
      }

      if (!Buffer.isBuffer(req.body)) {
        return res.status(400).json({
          error: "Raw webhook body required",
        });
      }

      const webhookId = req.get("svix-id");

      const webhookTimestamp = req.get("svix-timestamp");

      const webhookSignature = req.get("svix-signature");

      if (
        !webhookId ||
        webhookId.length > 255 ||
        !webhookTimestamp ||
        !webhookSignature
      ) {
        return res.status(400).json({
          error: "Missing webhook signature headers",
        });
      }

      // ======================================================
      // 2. VERIFY WEBHOOK SIGNATURE
      // ======================================================

      // Keep the original payload unchanged.
      // Never reconstruct JSON before signature verification.

      const rawPayload = req.body.toString("utf8");

      try {
        // Svix verification succeeds without throwing.
        //
        // Do not rely on its return value. The installed
        // Svix version returns undefined on success.

        await verifier.verify(rawPayload, {
          "svix-id": webhookId,

          "svix-timestamp": webhookTimestamp,

          "svix-signature": webhookSignature,
        });
      } catch {
        return res.status(400).json({
          error: "Invalid webhook signature",
        });
      }

      // ======================================================
      // 3. PARSE VERIFIED JSON PAYLOAD
      // ======================================================

      // Parse only after successful signature verification.

      let verifiedPayload;

      try {
        verifiedPayload = JSON.parse(rawPayload);
      } catch {
        return res.status(400).json({
          error: "Invalid webhook JSON payload",
        });
      }

      // ======================================================
      // 4. VALIDATE EVENT TYPE
      // ======================================================

      const eventType = webhookEventSchema.safeParse(verifiedPayload);

      if (!eventType.success) {
        return res.status(400).json({
          error: "Invalid webhook event",
        });
      }

      if (eventType.data.type !== "email.received") {
        return res.status(200).json({
          success: true,

          ignored: true,
        });
      }

      const parsedEvent = receivedEventSchema.safeParse(verifiedPayload);

      if (!parsedEvent.success) {
        return res.status(400).json({
          error: "Invalid received email event",
        });
      }

      const event = parsedEvent.data.data;

      try {
        // ====================================================
        // 5. VALIDATE INBOUND RECIPIENT
        // ====================================================

        if (!hasExpectedRecipient(event.to, supportInboundEmail)) {
          return res.status(200).json({
            success: true,

            ignored: true,
          });
        }

        // ====================================================
        // 6. CHECK ALREADY PROCESSED EMAIL
        // ====================================================

        const duplicateParams = new URLSearchParams({
          select: "id",

          resend_email_id: `eq.${event.email_id}`,

          limit: "1",
        });

        const existingEvents = await paymentDb(
          `/rest/v1/support_inbound_events?${duplicateParams}`,
        );

        if (!Array.isArray(existingEvents)) {
          throw new Error("Invalid inbound event lookup response");
        }

        if (existingEvents.length > 0) {
          return res.status(200).json({
            success: true,

            duplicate: true,
          });
        }

        // ====================================================
        // 7. VALIDATE REPLY AUTHORIZATION
        // ====================================================

        const authorization = extractReplyAuthorization(event.subject);

        if (!authorization) {
          return res.status(200).json({
            success: true,

            ignored: true,
          });
        }

        // ====================================================
        // 8. RETRIEVE ACTUAL EMAIL
        // ====================================================

        const receivedEmail = await retrieveReceivedEmail(
          event.email_id,
          resendApiKey,
        );

        // Verify retrieved metadata matches the
        // signed webhook metadata.

        const eventSender = extractEmailAddress(event.from);

        const receivedSender = extractEmailAddress(receivedEmail.from);

        if (
          !eventSender ||
          !receivedSender ||
          eventSender !== receivedSender ||
          !hasExpectedRecipient(receivedEmail.to, supportInboundEmail)
        ) {
          return res.status(200).json({
            success: true,

            ignored: true,
          });
        }

        const receivedAuthorization = extractReplyAuthorization(
          receivedEmail.subject,
        );

        if (
          !receivedAuthorization ||
          receivedAuthorization.ticketNumber !== authorization.ticketNumber ||
          receivedAuthorization.replyTokenHash !== authorization.replyTokenHash
        ) {
          return res.status(200).json({
            success: true,

            ignored: true,
          });
        }

        // ====================================================
        // 9. NORMALIZE CUSTOMER MESSAGE
        // ====================================================

        const customerMessage = getCustomerMessage(receivedEmail);

        if (!customerMessage) {
          return res.status(200).json({
            success: true,

            ignored: true,
          });
        }

        // ====================================================
        // 10. ATOMIC DATABASE PROCESSING
        // ====================================================

        const databaseResponse = await paymentDb(
          "/rest/v1/rpc/process_support_inbound_email",
          {
            method: "POST",

            body: JSON.stringify({
              p_webhook_id: webhookId,

              p_resend_email_id: event.email_id,

              p_ticket_number: authorization.ticketNumber,

              p_sender_email: receivedSender,

              p_reply_token_hash: authorization.replyTokenHash,

              p_message: customerMessage,
            }),
          },
        );

        const [result] = processingResultSchema.parse(databaseResponse);

        // ====================================================
        // 11. RETURN PROCESSING RESULT
        // ====================================================

        if (result.outcome === "duplicate") {
          return res.status(200).json({
            success: true,

            duplicate: true,
          });
        }

        if (result.outcome === "ignored") {
          return res.status(200).json({
            success: true,

            ignored: true,
          });
        }

        console.info("Inbound support email processed");

        return res.status(200).json({
          success: true,

          processed: true,
        });
      } catch (error) {
        // Do not log email addresses, message bodies,
        // subjects, tokens or provider credentials.

        console.error("Inbound support processing failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });

        // Non-200 response allows Resend to retry.
        // Database idempotency protects against
        // duplicate customer messages.

        return res.status(503).json({
          error: "Inbound email processing unavailable",
        });
      }
    },
  );

  return router;
}
