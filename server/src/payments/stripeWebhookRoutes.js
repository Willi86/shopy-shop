import express, { Router } from "express";
import { z } from "zod";

import {
  createPaymentReconciliationService,
  PaymentReconciliationError,
} from "./paymentReconciliationService.js";

import {
  currencySchema,
  moneySchema,
  toStripeCurrency,
  toMinorUnits,
} from "../commerce/commerceService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const PAYMENT_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);

const LIFECYCLE_EVENTS = new Set([
  "checkout.session.expired",
  "checkout.session.async_payment_failed",
]);

const SUCCESSFUL_LIFECYCLE_STATUSES = new Set([
  "expired",
  "failed",
  "ignored",
  "duplicate_event",
]);

// ============================================================
// 2. VALIDATION SCHEMAS
// ============================================================

const eventIdSchema = z
  .string()
  .max(255)
  .regex(/^evt_[a-zA-Z0-9]+$/);

const sessionIdSchema = z
  .string()
  .max(255)
  .regex(/^cs_test_[a-zA-Z0-9]+$/);

const orderIdSchema = z.uuid();

const orderPaymentSchema = z.object({
  id: orderIdSchema,

  currency: currencySchema,

  total_price: moneySchema.refine((value) => value > 0),
});

const storedSessionSchema = z.object({
  order_id: orderIdSchema,

  session_id: sessionIdSchema,

  status: z.string(),
});

// ============================================================
// 3. STRIPE EVENT VALIDATION
// ============================================================

function getOrderId(session) {
  const metadataOrderId = orderIdSchema.safeParse(session?.metadata?.orderId);

  const referenceOrderId = orderIdSchema.safeParse(
    session?.client_reference_id,
  );

  if (
    !metadataOrderId.success ||
    !referenceOrderId.success ||
    metadataOrderId.data !== referenceOrderId.data
  ) {
    throw new Error("Invalid Stripe order reference");
  }

  return metadataOrderId.data;
}

function isValidEventSession(session) {
  return (
    session?.object === "checkout.session" &&
    session.livemode === false &&
    session.mode === "payment" &&
    sessionIdSchema.safeParse(session.id).success
  );
}

// ============================================================
// 4. DATABASE LOOKUPS FOR LIFECYCLE EVENTS
// ============================================================

async function findOrder(paymentDb, orderId) {
  const params = new URLSearchParams({
    id: `eq.${orderId}`,

    select: "id,currency,total_price",

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/orders?${params}`);

  const orders = z.array(orderPaymentSchema).length(1).parse(response);

  const order = orders[0];

  if (order.id !== orderId) {
    throw new Error("Stripe order identity mismatch");
  }

  return order;
}

async function findStoredSession(paymentDb, orderId) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,

    select: "order_id,session_id,status",

    limit: "1",
  });

  const response = await paymentDb(
    `/rest/v1/stripe_checkout_sessions?${params}`,
  );

  const sessions = z.array(storedSessionSchema).length(1).parse(response);

  const session = sessions[0];

  if (session.order_id !== orderId) {
    throw new Error("Stored Stripe session ownership mismatch");
  }

  return session;
}

// ============================================================
// 5. AUTHORITATIVE LIFECYCLE VERIFICATION
// ============================================================

async function verifyLifecycleSession({
  stripe,
  paymentDb,
  orderId,
  sessionId,
}) {
  const [order, storedSession] = await Promise.all([
    findOrder(paymentDb, orderId),

    findStoredSession(paymentDb, orderId),
  ]);

  if (storedSession.session_id !== sessionId) {
    throw new Error("Stripe session ownership mismatch");
  }

  const session = await stripe.checkout.sessions.retrieve(
    sessionId,

    {},

    {
      timeout: STRIPE_REQUEST_TIMEOUT_MS,

      maxNetworkRetries: 0,
    },
  );

  if (
    !isValidEventSession(session) ||
    session.id !== sessionId ||
    getOrderId(session) !== orderId
  ) {
    throw new Error("Stripe lifecycle session verification failed");
  }

  const expectedCurrency = toStripeCurrency(order.currency);

  const expectedAmount = toMinorUnits(order.total_price);

  if (
    session.currency !== expectedCurrency ||
    !Number.isSafeInteger(session.amount_total) ||
    session.amount_total <= 0 ||
    session.amount_total !== expectedAmount
  ) {
    throw new Error("Stripe lifecycle payment details mismatch");
  }

  return session;
}

// ============================================================
// 6. ATOMIC LIFECYCLE PROCESSING
// ============================================================

async function processLifecycleEvent({ paymentDb, event, session, orderId }) {
  const result = await paymentDb(
    "/rest/v1/rpc/process_stripe_session_event",

    {
      method: "POST",

      body: JSON.stringify({
        p_event_id: event.id,

        p_event_type: event.type,

        p_order_id: orderId,

        p_session_id: session.id,

        p_livemode: event.livemode,
      }),
    },
  );

  if (!SUCCESSFUL_LIFECYCLE_STATUSES.has(result?.status)) {
    throw new Error("Unexpected Stripe lifecycle processing result");
  }

  return result;
}

// ============================================================
// 7. SUCCESSFUL PAYMENT EVENT HANDLING
// ============================================================

async function handlePaymentEvent({
  paymentReconciliation,
  event,
  eventSession,
  orderId,
  res,
}) {
  const reconciliation = await paymentReconciliation.reconcilePayment({
    orderId,

    sessionId: eventSession.id,

    event,
  });

  // A delayed payment method may complete checkout
  // before the payment itself has been confirmed.

  if (
    event.type === "checkout.session.completed" &&
    reconciliation.status === "processing"
  ) {
    return res.status(200).json({
      received: true,

      ignored: "Payment awaiting confirmation",
    });
  }

  // Never overwrite an existing refund because of
  // a delayed or repeated payment event.

  if (
    reconciliation.status === "refunded" ||
    reconciliation.status === "partially_refunded"
  ) {
    return res.status(200).json({
      received: true,

      ignored: "Payment already refunded",
    });
  }

  if (reconciliation.status !== "paid") {
    throw new Error("Stripe payment has not reached a confirmed state");
  }

  console.log("Stripe payment event processed", {
    eventId: event.id,

    orderId,

    currency: reconciliation.currency,

    status: reconciliation.paymentResult?.status,

    cartStatus: reconciliation.cartResult?.status,

    removedItems: reconciliation.cartResult?.removedItems ?? null,
  });

  return res.status(200).json({
    received: true,

    result: reconciliation.paymentResult,

    cartCompletion: reconciliation.cartResult,
  });
}

// ============================================================
// 8. EXPIRED AND FAILED PAYMENT HANDLING
// ============================================================

async function handleLifecycleEvent({
  stripe,
  paymentDb,
  paymentReconciliation,
  event,
  eventSession,
  orderId,
  res,
}) {
  const session = await verifyLifecycleSession({
    stripe,

    paymentDb,

    orderId,

    sessionId: eventSession.id,
  });

  // A delayed lifecycle event must never downgrade
  // an already successful payment.
  //
  // If Stripe confirms payment, use the shared
  // reconciliation service instead.

  if (session.payment_status === "paid") {
    const reconciliation = await paymentReconciliation.reconcilePayment({
      orderId,

      sessionId: session.id,
    });

    if (
      reconciliation.status !== "paid" &&
      reconciliation.status !== "refunded" &&
      reconciliation.status !== "partially_refunded"
    ) {
      throw new Error("Paid session reconciliation incomplete");
    }

    return res.status(200).json({
      received: true,

      ignored: "Session already paid",
    });
  }

  if (
    event.type === "checkout.session.expired" &&
    session.status !== "expired"
  ) {
    throw new Error("Stripe session expiration not confirmed");
  }

  if (
    event.type === "checkout.session.async_payment_failed" &&
    (session.status !== "complete" || session.payment_status !== "unpaid")
  ) {
    throw new Error("Stripe asynchronous failure not confirmed");
  }

  const result = await processLifecycleEvent({
    paymentDb,

    event,

    session,

    orderId,
  });

  console.log("Stripe lifecycle event processed", {
    eventId: event.id,

    orderId,

    eventType: event.type,

    status: result.status,
  });

  return res.status(200).json({
    received: true,

    result,
  });
}

// ============================================================
// 9. WEBHOOK ERROR HANDLING
// ============================================================

function handleWebhookError({ error, event, orderId, res }) {
  // Never log raw webhook bodies, signatures,
  // customer details, tokens or secrets.

  console.error("Stripe webhook processing failed", {
    eventId: event.id,

    eventType: event.type,

    orderId,

    errorType: error instanceof Error ? error.name : "UnknownError",

    code: error instanceof PaymentReconciliationError ? error.code : null,
  });

  // Do not acknowledge an unsuccessful operation.
  // Stripe can retry webhook delivery.

  return res.status(500).json({
    error: "Could not process Stripe webhook",
  });
}

// ============================================================
// 10. STRIPE WEBHOOK ROUTER
// ============================================================

export function createStripeWebhookRouter({
  stripe,
  paymentDb,
  webhookSecret,
}) {
  if (
    typeof webhookSecret !== "string" ||
    !webhookSecret.startsWith("whsec_")
  ) {
    throw new Error("Invalid Stripe webhook configuration");
  }

  const router = Router();

  const paymentReconciliation = createPaymentReconciliationService({
    stripe,

    paymentDb,
  });

  router.post(
    "/stripe/webhook",

    express.raw({
      type: "application/json",

      limit: "64kb",
    }),

    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");

      const signature = req.get("stripe-signature");

      if (!signature || !Buffer.isBuffer(req.body)) {
        return res.status(400).json({
          error: "Missing Stripe signature or raw request body",
        });
      }

      // ======================================================
      // A. VERIFY STRIPE SIGNATURE
      // ======================================================

      let event;

      try {
        event = stripe.webhooks.constructEvent(
          req.body,

          signature,

          webhookSecret,
        );
      } catch {
        console.warn("Stripe webhook signature rejected");

        return res.status(400).json({
          error: "Invalid Stripe webhook signature",
        });
      }

      // ======================================================
      // B. VALIDATE EVENT ENVIRONMENT
      // ======================================================

      if (
        event.livemode !== false ||
        !eventIdSchema.safeParse(event.id).success
      ) {
        return res.status(400).json({
          error: "Invalid Stripe webhook event",
        });
      }

      const isPaymentEvent = PAYMENT_EVENTS.has(event.type);

      const isLifecycleEvent = LIFECYCLE_EVENTS.has(event.type);

      // Ignore events unrelated to checkout.

      if (!isPaymentEvent && !isLifecycleEvent) {
        return res.status(200).json({
          received: true,

          ignored: event.type,
        });
      }

      // ======================================================
      // C. VALIDATE EVENT SESSION
      // ======================================================

      const eventSession = event.data?.object;

      if (!isValidEventSession(eventSession)) {
        return res.status(400).json({
          error: "Invalid Stripe Checkout event",
        });
      }

      let orderId;

      try {
        orderId = getOrderId(eventSession);
      } catch {
        return res.status(400).json({
          error: "Invalid Stripe order reference",
        });
      }

      try {
        // ====================================================
        // D. PROCESS SUCCESSFUL PAYMENTS
        // ====================================================

        if (isPaymentEvent) {
          return await handlePaymentEvent({
            paymentReconciliation,

            event,

            eventSession,

            orderId,

            res,
          });
        }

        // ====================================================
        // E. PROCESS FAILED OR EXPIRED PAYMENTS
        // ====================================================

        return await handleLifecycleEvent({
          stripe,

          paymentDb,

          paymentReconciliation,

          event,

          eventSession,

          orderId,

          res,
        });
      } catch (error) {
        return handleWebhookError({
          error,

          event,

          orderId,

          res,
        });
      }
    },
  );

  return router;
}
