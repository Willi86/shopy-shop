import { z } from "zod";

import {
  createEmailPayload,
  validateEmailPayload,
  sendPreparedEmail,
  EmailDeliveryError,
} from "../integrations/emailAdapter.js";

import {
  currencySchema,
  moneySchema,
  formatMoney,
  toMinorUnits,
  fromMinorUnits,
  STORE_LOCALE,
} from "../commerce/commerceService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const MINIMUM_LEASE_TIME_MS = 20_000;

const WORKER_INTERVAL_MS = 30_000;

const MAX_JOBS_PER_RUN = 10;

const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

// ============================================================
// 2. VALIDATION
// ============================================================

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

const orderItemSchema = z.object({
  product_name: z.string().min(1),

  price: moneySchema,

  quantity: z.number().int().positive(),
});

const paidOrderSchema = z.object({
  id: z.uuid(),

  customer_name: z.string().min(1),

  customer_email: z.email(),

  currency: currencySchema,

  total_price: moneySchema.refine((value) => value > 0),

  shipping_price: moneySchema,

  payment_status: z.literal("paid"),

  stock_deducted: z.literal(true),

  paid_at: z.string().refine((value) => Number.isFinite(Date.parse(value))),

  order_items: z.array(orderItemSchema).min(1),
});

// ============================================================
// 3. SPANISH EMAIL CONTENT
// ============================================================

// Email language is independent of payment currency.
//
// Additional customer languages can be introduced
// without changing the store currency.

const emailCopy = Object.freeze({
  language: "es",

  locale: STORE_LOCALE,

  subject: "Confirmación de pedido",

  greeting: "Hola",

  paymentConfirmed: "PAGO CONFIRMADO",

  title: "¡Gracias por tu pedido!",

  description: "Hemos recibido tu pago y tu pedido está confirmado.",

  orderNumber: "Número de pedido",

  orderNumberLabel: "NÚMERO DE PEDIDO",

  subtotal: "Subtotal",

  shipping: "Envío",

  total: "Total pagado",

  closing: "Gracias por confiar en SururHome.",

  tagline: "Hogar · Amor · Significado",
});

// ============================================================
// 4. SAFE HTML FORMATTING
// ============================================================

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// ============================================================
// 5. AUTHORITATIVE ORDER TOTALS
// ============================================================

function calculateOrderTotals(order) {
  const items = order.order_items.map((item) => {
    const unitPriceMinor = toMinorUnits(item.price);

    const lineTotalMinor = unitPriceMinor * item.quantity;

    if (!Number.isSafeInteger(lineTotalMinor)) {
      throw new EmailDeliveryError("Invalid order item amount", {
        retryable: false,

        code: "INVALID_ORDER_ITEM_AMOUNT",
      });
    }

    return {
      name: item.product_name,

      quantity: item.quantity,

      lineTotalMinor,
    };
  });

  const subtotalMinor = items.reduce(
    (sum, item) => sum + item.lineTotalMinor,
    0,
  );

  const shippingMinor = toMinorUnits(order.shipping_price);

  const totalMinor = toMinorUnits(order.total_price);

  if (
    !Number.isSafeInteger(subtotalMinor) ||
    !Number.isSafeInteger(subtotalMinor + shippingMinor) ||
    subtotalMinor + shippingMinor !== totalMinor
  ) {
    throw new EmailDeliveryError("Order confirmation totals do not match", {
      retryable: false,

      code: "ORDER_TOTAL_MISMATCH",
    });
  }

  return {
    items,

    subtotalMinor,

    shippingMinor,

    totalMinor,
  };
}

// ============================================================
// 6. BUILD ORDER CONFIRMATION EMAIL
// ============================================================

function buildConfirmation(order) {
  const currency = currencySchema.parse(order.currency);

  const copy = emailCopy;

  const orderNumber = order.id.slice(0, 8).toUpperCase();

  const { items, subtotalMinor, shippingMinor, totalMinor } =
    calculateOrderTotals(order);

  function money(amountMinor) {
    return formatMoney(
      fromMinorUnits(amountMinor),

      currency,

      copy.locale,
    );
  }

  const subject = `${copy.subject} – ${orderNumber}`;

  // ----------------------------------------------------------
  // A. Plain-text email
  // ----------------------------------------------------------

  const text = [
    "SURURHOME",

    copy.tagline,

    "",

    `${copy.greeting} ${order.customer_name}!`,

    "",

    copy.title,

    copy.description,

    "",

    `${copy.orderNumber}: ${orderNumber}`,

    "",

    ...items.map(
      (item) =>
        `${item.name} × ${item.quantity}: ${money(item.lineTotalMinor)}`,
    ),

    "",

    `${copy.subtotal}: ${money(subtotalMinor)}`,

    `${copy.shipping}: ${money(shippingMinor)}`,

    `${copy.total}: ${money(totalMinor)}`,

    "",

    copy.closing,

    "",

    "SururHome",
  ].join("\n");

  // ----------------------------------------------------------
  // B. HTML order item rows
  // ----------------------------------------------------------

  const rows = items
    .map(
      (item) => `
        <tr>
          <td style="
            padding:16px 8px 16px 0;
            border-bottom:1px solid #E8DFD9;
            overflow-wrap:anywhere;
          ">
            ${escapeHtml(item.name)}

            <div style="
              margin-top:5px;
              font-size:12px;
              color:#6B625D;
            ">
              × ${item.quantity}
            </div>
          </td>

          <td style="
            padding:16px 0;
            text-align:right;
            white-space:nowrap;
            border-bottom:1px solid #E8DFD9;
          ">
            ${escapeHtml(money(item.lineTotalMinor))}
          </td>
        </tr>
      `,
    )
    .join("");

  // ----------------------------------------------------------
  // C. Responsive branded HTML email
  // ----------------------------------------------------------

  const html = `<!doctype html>
<html lang="${copy.language}">
<head>
  <meta charset="utf-8">

  <meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  >

  <meta
    name="color-scheme"
    content="light"
  >

  <title>${escapeHtml(subject)}</title>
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
      <td
        align="center"
        style="padding:32px 12px"
      >

        <table
          role="presentation"
          width="100%"
          cellspacing="0"
          cellpadding="0"
          style="
            max-width:560px;
            background:#FFFFFF;
            border:1px solid #E8DFD9;
            border-radius:12px;
            overflow:hidden;
          "
        >

          <!-- BRAND HEADER -->

          <tr>
            <td style="
              padding:36px 24px;
              text-align:center;
              background:#CDB5B1;
            ">

              <div
                lang="ar"
                dir="rtl"
                style="
                  font-family:Georgia,serif;
                  font-size:32px;
                  line-height:1.4;
                  margin-bottom:8px;
                "
              >
                سرور
              </div>

              <div style="
                font-family:Georgia,serif;
                font-size:27px;
                letter-spacing:5px;
              ">
                SURURHOME
              </div>

              <div style="
                margin-top:12px;
                font-size:11px;
                letter-spacing:1px;
              ">
                ${escapeHtml(copy.tagline)}
              </div>

            </td>
          </tr>

          <!-- CONFIRMATION CONTENT -->

          <tr>
            <td style="padding:32px 24px">

              <div style="
                display:inline-block;
                background:#E8EFE7;
                color:#36563B;
                padding:8px 12px;
                border-radius:4px;
                font-size:10px;
                font-weight:bold;
                letter-spacing:1px;
              ">
                ${escapeHtml(copy.paymentConfirmed)}
              </div>

              <h1 style="
                font-family:Georgia,serif;
                font-weight:normal;
                font-size:30px;
                line-height:1.2;
                margin:24px 0;
              ">
                ${escapeHtml(copy.title)}
              </h1>

              <p style="
                font-size:15px;
                line-height:1.7;
              ">
                ${escapeHtml(copy.greeting)}
                ${escapeHtml(order.customer_name)},
              </p>

              <p style="
                font-size:15px;
                line-height:1.7;
              ">
                ${escapeHtml(copy.description)}
              </p>

              <!-- ORDER REFERENCE -->

              <div style="
                padding:20px;
                background:#FAF5F2;
                border:1px solid #E8DFD9;
                border-radius:6px;
                margin:28px 0;
              ">

                <div style="
                  font-size:11px;
                  letter-spacing:1px;
                  color:#625B55;
                  margin-bottom:8px;
                ">
                  ${escapeHtml(copy.orderNumberLabel)}
                </div>

                <strong style="
                  font-size:22px;
                  letter-spacing:2px;
                ">
                  ${escapeHtml(orderNumber)}
                </strong>

              </div>

              <!-- ORDER SUMMARY -->

              <table
                width="100%"
                cellspacing="0"
                cellpadding="0"
                style="
                  border-collapse:collapse;
                  font-size:14px;
                "
              >

                ${rows}

                <tr>
                  <td style="padding:18px 0 8px">
                    ${escapeHtml(copy.subtotal)}
                  </td>

                  <td style="
                    padding:18px 0 8px;
                    text-align:right;
                    white-space:nowrap;
                  ">
                    ${escapeHtml(money(subtotalMinor))}
                  </td>
                </tr>

                <tr>
                  <td style="padding:8px 0 18px">
                    ${escapeHtml(copy.shipping)}
                  </td>

                  <td style="
                    padding:8px 0 18px;
                    text-align:right;
                    white-space:nowrap;
                  ">
                    ${escapeHtml(money(shippingMinor))}
                  </td>
                </tr>

                <tr>
                  <td style="
                    padding:20px 0;
                    border-top:1px solid #CDB5B1;
                  ">
                    <strong>
                      ${escapeHtml(copy.total)}
                    </strong>
                  </td>

                  <td style="
                    padding:20px 0;
                    text-align:right;
                    border-top:1px solid #CDB5B1;
                    white-space:nowrap;
                  ">
                    <strong style="
                      font-size:22px;
                      font-family:Georgia,serif;
                    ">
                      ${escapeHtml(money(totalMinor))}
                    </strong>
                  </td>
                </tr>

              </table>

              <p style="
                margin:28px 0 0;
                font-size:14px;
                line-height:1.7;
                color:#625B55;
              ">
                ${escapeHtml(copy.closing)}
              </p>

            </td>
          </tr>

          <!-- BRAND FOOTER -->

          <tr>
            <td style="
              padding:28px 24px;
              text-align:center;
              background:#FAF5F2;
              border-top:1px solid #E8DFD9;
            ">

              <div style="
                font-size:13px;
                letter-spacing:3px;
              ">
                SURURHOME
              </div>

              <div style="
                margin-top:10px;
                font-size:11px;
                color:#625B55;
              ">
                ${escapeHtml(copy.tagline)}
              </div>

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
// 7. DATABASE RPC HELPER
// ============================================================

function callRpc(paymentDb, name, parameters) {
  return paymentDb(`/rest/v1/rpc/${name}`, {
    method: "POST",

    body: JSON.stringify(parameters),
  });
}

// ============================================================
// 8. LOAD AND VALIDATE PAID ORDER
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
      "currency",
      "total_price",
      "shipping_price",
      "payment_status",
      "stock_deducted",
      "paid_at",
      "order_items(product_name,price,quantity)",
    ].join(","),

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/orders?${params}`);

  const parsed = z.array(paidOrderSchema).length(1).safeParse(response);

  if (!parsed.success || parsed.data[0].id !== orderId) {
    throw new EmailDeliveryError("Order is not eligible for confirmation", {
      retryable: false,

      code: "ORDER_NOT_ELIGIBLE",
    });
  }

  return parsed.data[0];
}

// ============================================================
// 9. RECORD DELIVERY RESULT
// ============================================================

function finishJob(
  paymentDb,
  claim,
  outcome,
  providerEmailId = null,
  error = null,
) {
  return callRpc(
    paymentDb,

    "finish_order_confirmation",

    {
      p_order_id: claim.orderId,

      p_claim_token: claim.claimToken,

      p_outcome: outcome,

      p_provider_email_id: providerEmailId,

      p_error: error,
    },
  );
}

// ============================================================
// 10. PROCESS ONE EMAIL JOB
// ============================================================

export async function processOrderConfirmation({ paymentDb, orderId = null }) {
  const result = await callRpc(
    paymentDb,

    "claim_order_confirmation",

    {
      p_order_id: orderId,
    },
  );

  if (result?.status === "no_job") {
    return {
      status: "no_job",
    };
  }

  const claim = claimSchema.parse(result);

  let delivery;

  try {
    // --------------------------------------------------------
    // A. Reuse existing immutable payload
    // --------------------------------------------------------

    // Never regenerate an already prepared email.
    //
    // Changing its content while reusing the same
    // provider idempotency key could cause conflicts.

    const payload =
      claim.requestPayload === null
        ? buildConfirmation(await loadPaidOrder(paymentDb, claim.orderId))
        : validateEmailPayload(claim.requestPayload);

    // --------------------------------------------------------
    // B. Persist complete payload before delivery
    // --------------------------------------------------------

    const preparation = await callRpc(
      paymentDb,

      "prepare_order_confirmation",

      {
        p_order_id: claim.orderId,

        p_claim_token: claim.claimToken,

        p_request_payload: payload,
      },
    );

    if (preparation?.status === "claim_lost") {
      return {
        status: "claim_lost",
      };
    }

    const prepared = preparedSchema.parse(preparation);

    // --------------------------------------------------------
    // C. Verify preparation identity
    // --------------------------------------------------------

    if (
      prepared.orderId !== claim.orderId ||
      prepared.idempotencyKey !== claim.idempotencyKey
    ) {
      throw new EmailDeliveryError("Email preparation identity mismatch", {
        retryable: false,

        code: "EMAIL_IDENTITY_MISMATCH",
      });
    }

    // --------------------------------------------------------
    // D. Validate remaining lease and retry window
    // --------------------------------------------------------

    const remainingLeaseTime = Date.parse(prepared.lockedUntil) - Date.now();

    const remainingRetryTime =
      Date.parse(claim.firstAttemptAt) + RETRY_WINDOW_MS - Date.now();

    if (
      !Number.isFinite(remainingLeaseTime) ||
      remainingLeaseTime < MINIMUM_LEASE_TIME_MS
    ) {
      return {
        status: "claim_expiring",
      };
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

    // --------------------------------------------------------
    // E. Deliver immutable database payload
    // --------------------------------------------------------

    delivery = await sendPreparedEmail({
      payload: prepared.requestPayload,

      idempotencyKey: prepared.idempotencyKey,
    });
  } catch (error) {
    // --------------------------------------------------------
    // F. Handle validation and delivery failures
    // --------------------------------------------------------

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

    const failure = await finishJob(
      paymentDb,

      claim,

      outcome,

      null,

      errorCode,
    );

    console.warn("Order confirmation unsuccessful", {
      orderId: claim.orderId,

      status: failure?.status,

      code: errorCode,
    });

    return failure;
  }

  // ----------------------------------------------------------
  // G. Record successful provider acceptance
  // ----------------------------------------------------------

  // Keep this outside the delivery try/catch.
  //
  // If the provider accepted the email but saving
  // the result fails, preserve the original claim
  // and idempotency key for safe recovery.

  const completed = await finishJob(
    paymentDb,

    claim,

    "sent",

    delivery.id,
  );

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
// 11. BACKGROUND WORKER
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
