import { z } from "zod";

import {
  createEmailPayload,
  validateEmailPayload,
  sendPreparedEmail,
  EmailDeliveryError,
} from "../integrations/emailAdapter.js";

const MINIMUM_LEASE_TIME_MS = 20000;
const WORKER_INTERVAL_MS = 30000;
const MAX_JOBS_PER_RUN = 10;

const claimSchema = z.object({
  status: z.literal("claimed"),
  orderId: z.uuid(),
  claimToken: z.uuid(),
  idempotencyKey: z.string().min(1),
  attemptCount: z.number().int().positive(),
  firstAttemptAt: z.string(),
  lockedUntil: z.string(),
  requestPayload: z.unknown(),
});

const preparedSchema = z.object({
  status: z.literal("prepared"),
  orderId: z.uuid(),
  idempotencyKey: z.string().min(1),
  requestPayload: z.unknown(),
  lockedUntil: z.string(),
});

// ============================================================
// 1. EMAIL FORMATTING
// ============================================================

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatSek(value) {
  return new Intl.NumberFormat("sv-SE", {
    style: "currency",
    currency: "SEK",
  }).format(value);
}

function buildConfirmation(order) {
  const orderNumber = order.id.slice(0, 8).toUpperCase();

  const items = order.order_items.map((item) => ({
    name: item.product_name,
    quantity: Number(item.quantity),
    price: Number(item.price),
  }));

  const itemsTotal = items.reduce(
    (sum, item) => sum + item.price * item.quantity,
    0,
  );

  const total = Number(order.total_price);
  const shipping = Math.round((total - itemsTotal) * 100) / 100;

  const subject = `Orderbekräftelse – ${orderNumber}`;

  const text = [
    "SURURHOME",
    "",
    `Hej ${order.customer_name}!`,
    "",
    "Tack för din beställning.",
    "Din betalning är mottagen.",
    "",
    `Ordernummer: ${orderNumber}`,
    "",
    ...items.map(
      (item) =>
        `${item.name} × ${item.quantity}: ${formatSek(
          item.price * item.quantity,
        )}`,
    ),
    "",
    `Frakt: ${formatSek(shipping)}`,
    `Totalt: ${formatSek(total)}`,
    "",
    "SururHome",
  ].join("\n");

  const rows = items
    .map(
      (item) => `
        <tr>
          <td style="padding:14px 0;border-bottom:1px solid #e8dfd9">
            ${escapeHtml(item.name)} × ${item.quantity}
          </td>
          <td style="padding:14px 0;text-align:right;border-bottom:1px solid #e8dfd9">
            ${escapeHtml(formatSek(item.price * item.quantity))}
          </td>
        </tr>
      `,
    )
    .join("");

  const html = `<!doctype html>
<html lang="sv">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;background:#FAF5F2;color:#3A3531;font-family:Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
    <tr>
      <td align="center" style="padding:32px 16px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
          style="max-width:560px;background:#ffffff">
          <tr>
            <td style="padding:36px 28px;text-align:center;background:#CDB5B1">
              <div style="font-family:Georgia,serif;font-size:30px;letter-spacing:5px">
                SURURHOME
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 28px">
              <p style="font-size:12px;letter-spacing:2px;color:#625b55">
                BETALNING BEKRÄFTAD
              </p>

              <h1 style="font-family:Georgia,serif;font-weight:normal;font-size:30px">
                Tack för din beställning!
              </h1>

              <p>Hej ${escapeHtml(order.customer_name)},</p>

              <p style="line-height:1.7">
                Vi har tagit emot din betalning och din beställning är bekräftad.
              </p>

              <div style="padding:20px;background:#FAF5F2;margin:24px 0">
                <div style="font-size:12px;color:#625b55">
                  ORDERNUMMER
                </div>
                <strong style="font-size:20px">
                  ${escapeHtml(orderNumber)}
                </strong>
              </div>

              <table width="100%" cellspacing="0" cellpadding="0"
                style="border-collapse:collapse;font-size:14px">
                ${rows}
                <tr>
                  <td style="padding:16px 0">Frakt</td>
                  <td style="padding:16px 0;text-align:right">
                    ${escapeHtml(formatSek(shipping))}
                  </td>
                </tr>
                <tr>
                  <td style="padding:20px 0;border-top:1px solid #CDB5B1">
                    <strong>Totalt</strong>
                  </td>
                  <td style="padding:20px 0;text-align:right;border-top:1px solid #CDB5B1">
                    <strong>${escapeHtml(formatSek(total))}</strong>
                  </td>
                </tr>
              </table>

              <p style="margin-top:32px;line-height:1.7">
                Tack för att du handlar hos SururHome.
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:24px;text-align:center;background:#FAF5F2">
              <span style="font-size:12px;letter-spacing:3px">
                SURURHOME
              </span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return createEmailPayload({
    to: order.customer_email,
    subject,
    html,
    text,
  });
}

// ============================================================
// 2. DATABASE RPC HELPER
// ============================================================

function callRpc(paymentDb, name, parameters) {
  return paymentDb(`/rest/v1/rpc/${name}`, {
    method: "POST",
    body: JSON.stringify(parameters),
  });
}

// ============================================================
// 3. LOAD AND VALIDATE PAID ORDER
// ============================================================

async function loadPaidOrder(paymentDb, orderId) {
  const params = new URLSearchParams({
    id: `eq.${orderId}`,
    payment_status: "eq.paid",
    stock_deducted: "eq.true",
    select: [
      "id",
      "customer_name",
      "customer_email",
      "total_price",
      "payment_status",
      "stock_deducted",
      "paid_at",
      "order_items(product_name,price,quantity)",
    ].join(","),
    limit: "1",
  });

  const orders = await paymentDb(`/rest/v1/orders?${params}`);

  const order = orders?.[0];

  if (
    !order ||
    order.id !== orderId ||
    order.payment_status !== "paid" ||
    order.stock_deducted !== true ||
    !order.paid_at ||
    !Array.isArray(order.order_items) ||
    order.order_items.length === 0
  ) {
    throw new EmailDeliveryError("Order is not eligible for confirmation", {
      retryable: false,
      code: "ORDER_NOT_ELIGIBLE",
    });
  }

  return order;
}

// ============================================================
// 4. RECORD DELIVERY RESULT
// ============================================================

function finishJob(
  paymentDb,
  claim,
  outcome,
  providerEmailId = null,
  error = null,
) {
  return callRpc(paymentDb, "finish_order_confirmation", {
    p_order_id: claim.orderId,
    p_claim_token: claim.claimToken,
    p_outcome: outcome,
    p_provider_email_id: providerEmailId,
    p_error: error,
  });
}

// ============================================================
// 5. PROCESS ONE EMAIL JOB
// ============================================================

export async function processOrderConfirmation({ paymentDb, orderId = null }) {
  const result = await callRpc(paymentDb, "claim_order_confirmation", {
    p_order_id: orderId,
  });

  if (result?.status === "no_job") {
    return { status: "no_job" };
  }

  const claim = claimSchema.parse(result);

  let delivery;

  try {
    // Reuse the existing payload whenever available.

    const payload =
      claim.requestPayload === null
        ? buildConfirmation(await loadPaidOrder(paymentDb, claim.orderId))
        : validateEmailPayload(claim.requestPayload);

    // Persist the complete payload before sending.

    const preparation = await callRpc(paymentDb, "prepare_order_confirmation", {
      p_order_id: claim.orderId,
      p_claim_token: claim.claimToken,
      p_request_payload: payload,
    });

    if (preparation?.status === "claim_lost") {
      return { status: "claim_lost" };
    }

    const prepared = preparedSchema.parse(preparation);

    if (
      prepared.orderId !== claim.orderId ||
      prepared.idempotencyKey !== claim.idempotencyKey
    ) {
      throw new EmailDeliveryError("Email preparation identity mismatch", {
        retryable: false,
        code: "EMAIL_IDENTITY_MISMATCH",
      });
    }

    const remainingLeaseTime = Date.parse(prepared.lockedUntil) - Date.now();

    const remainingRetryTime =
      Date.parse(claim.firstAttemptAt) + 23 * 60 * 60 * 1000 - Date.now();

    if (
      !Number.isFinite(remainingLeaseTime) ||
      remainingLeaseTime < MINIMUM_LEASE_TIME_MS
    ) {
      return { status: "claim_expiring" };
    }

    if (
      !Number.isFinite(remainingRetryTime) ||
      remainingRetryTime < MINIMUM_LEASE_TIME_MS
    ) {
      return await finishJob(
        paymentDb,
        claim,
        "requires_reconciliation",
        null,
        "EMAIL_RETRY_WINDOW_EXCEEDED",
      );
    }

    // Send only the payload returned by the database.

    delivery = await sendPreparedEmail({
      payload: prepared.requestPayload,
      idempotencyKey: prepared.idempotencyKey,
    });
  } catch (error) {
    const knownError = error instanceof EmailDeliveryError;

    const retryable = knownError
      ? error.retryable
      : !(error instanceof z.ZodError);

    const errorCode = knownError
      ? error.code
      : error instanceof z.ZodError
        ? "EMAIL_VALIDATION_FAILED"
        : "EMAIL_PROCESSING_FAILED";

    const outcome = retryable ? "failed" : "requires_reconciliation";

    const failure = await finishJob(paymentDb, claim, outcome, null, errorCode);

    console.warn("Order confirmation unsuccessful", {
      orderId: claim.orderId,
      status: failure?.status,
      code: errorCode,
    });

    return failure;
  }

  // Keep this outside the delivery try/catch.
  // If Resend accepted the email but saving the result fails,
  // leave the claim recoverable with the same idempotency key.

  const completed = await finishJob(paymentDb, claim, "sent", delivery.id);

  if (completed?.status === "sent") {
    console.log("Order confirmation accepted by provider", {
      orderId: claim.orderId,
      emailId: delivery.id,
    });
  } else {
    console.warn("Email delivery result requires recovery", {
      orderId: claim.orderId,
      status: completed?.status,
    });
  }

  return completed;
}

// ============================================================
// 6. BACKGROUND WORKER
// ============================================================

export function startOrderConfirmationWorker({ paymentDb }) {
  let stopped = false;
  let running = false;
  let timer = null;

  async function run() {
    if (stopped || running) {
      return;
    }

    running = true;

    try {
      for (let index = 0; index < MAX_JOBS_PER_RUN && !stopped; index++) {
        const result = await processOrderConfirmation({
          paymentDb,
        });

        if (result?.status === "no_job") {
          break;
        }
      }
    } catch (error) {
      console.error("Email outbox worker failed", {
        errorType: error instanceof Error ? error.name : "UnknownError",
      });
    } finally {
      running = false;

      if (!stopped) {
        timer = setTimeout(() => {
          void run();
        }, WORKER_INTERVAL_MS);

        timer.unref?.();
      }
    }
  }

  void run();

  console.log("Order confirmation worker started");

  return function stopWorker() {
    stopped = true;

    if (timer !== null) {
      clearTimeout(timer);
    }
  };
}
