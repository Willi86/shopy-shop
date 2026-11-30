import express, { Router } from "express";
import { z } from "zod";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const CURRENCY = "sek";

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const paymentEvents = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);

const lifecycleEvents = new Set([
  "checkout.session.expired",
  "checkout.session.async_payment_failed",
]);

const successfulPaymentStatuses = new Set([
  "paid",
  "already_paid",
  "duplicate_event",
]);

const successfulCartCompletionStatuses = new Set([
  "completed",
  "already_completed",
  "no_snapshot",
]);

const successfulLifecycleStatuses = new Set([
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

// ============================================================
// 3. STRIPE ORDER VALIDATION
// ============================================================

function getOrderId(session) {
  const metadataOrderId = orderIdSchema.safeParse(session.metadata?.orderId);

  const referenceOrderId = orderIdSchema.safeParse(session.client_reference_id);

  if (
    !metadataOrderId.success ||
    !referenceOrderId.success ||
    metadataOrderId.data !== referenceOrderId.data
  ) {
    throw new Error("Invalid Stripe order reference");
  }

  return metadataOrderId.data;
}

function validateSession(session, expectedSessionId) {
  if (
    session.object !== "checkout.session" ||
    session.id !== expectedSessionId ||
    session.mode !== "payment" ||
    session.livemode !== false
  ) {
    throw new Error("Invalid Stripe Checkout session");
  }

  if (session.currency !== CURRENCY) {
    throw new Error("Invalid Stripe payment currency");
  }

  if (
    !Number.isSafeInteger(session.amount_total) ||
    session.amount_total < 100
  ) {
    throw new Error("Invalid Stripe payment amount");
  }

  return getOrderId(session);
}

// ============================================================
// 4. ATOMIC PAYMENT PROCESSING
// ============================================================

async function processPaidSession({ paymentDb, event, session, orderId }) {
  return paymentDb("/rest/v1/rpc/process_stripe_payment_event", {
    method: "POST",

    body: JSON.stringify({
      p_event_id: event.id,

      p_event_type: event.type,

      p_order_id: orderId,

      p_session_id: session.id,

      p_livemode: event.livemode,

      p_amount_total: session.amount_total,

      p_currency: session.currency,
    }),
  });
}

// ============================================================
// 5. SAFE CART COMPLETION
// ============================================================

async function completeCheckoutCart({ paymentDb, orderId }) {
  const result = await paymentDb("/rest/v1/rpc/complete_checkout_cart", {
    method: "POST",

    body: JSON.stringify({
      p_order_id: orderId,
    }),
  });

  if (!successfulCartCompletionStatuses.has(result?.status)) {
    console.error("Checkout cart completion rejected", {
      orderId,
      status: result?.status ?? "unknown",
    });

    throw new Error("Unexpected checkout cart completion result");
  }

  return result;
}

// ============================================================
// 6. SESSION LIFECYCLE PROCESSING
// ============================================================

async function processLifecycleEvent({ paymentDb, event, session, orderId }) {
  return paymentDb("/rest/v1/rpc/process_stripe_session_event", {
    method: "POST",

    body: JSON.stringify({
      p_event_id: event.id,

      p_event_type: event.type,

      p_order_id: orderId,

      p_session_id: session.id,

      p_livemode: event.livemode,
    }),
  });
}

// ============================================================
// 7. STRIPE WEBHOOK ROUTER
// ============================================================

export function createStripeWebhookRouter({
  stripe,
  paymentDb,
  webhookSecret,
}) {
  if (!webhookSecret?.startsWith("whsec_")) {
    throw new Error("Invalid Stripe webhook configuration");
  }

  const router = Router();

  router.post(
    "/stripe/webhook",

    express.raw({
      type: "application/json",
      limit: "64kb",
    }),

    async (req, res) => {
      res.set("Cache-Control", "no-store");

      const signature = req.get("stripe-signature");

      if (!signature || !Buffer.isBuffer(req.body)) {
        return res.status(400).json({
          error: "Missing Stripe signature or raw request body",
        });
      }

      let event;

      // ======================================================
      // 8. VERIFY STRIPE SIGNATURE
      // ======================================================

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
      // 9. VALIDATE EVENT ENVIRONMENT AND IDENTITY
      // ======================================================

      if (
        event.livemode !== false ||
        !eventIdSchema.safeParse(event.id).success
      ) {
        return res.status(400).json({
          error: "Invalid Stripe webhook event",
        });
      }

      const isPaymentEvent = paymentEvents.has(event.type);

      const isLifecycleEvent = lifecycleEvents.has(event.type);

      if (!isPaymentEvent && !isLifecycleEvent) {
        return res.json({
          received: true,
          ignored: event.type,
        });
      }

      const eventSession = event.data?.object;

      if (
        eventSession?.object !== "checkout.session" ||
        eventSession.livemode !== false ||
        eventSession.mode !== "payment" ||
        !sessionIdSchema.safeParse(eventSession.id).success
      ) {
        return res.status(400).json({
          error: "Invalid Stripe Checkout event",
        });
      }

      try {
        // ====================================================
        // 10. RETRIEVE CURRENT SESSION FROM STRIPE
        // ====================================================

        const session = await stripe.checkout.sessions.retrieve(
          eventSession.id,
          {},
          {
            timeout: STRIPE_REQUEST_TIMEOUT_MS,
            maxNetworkRetries: 0,
          },
        );

        const orderId = validateSession(session, eventSession.id);

        const eventOrderId = getOrderId(eventSession);

        if (eventOrderId !== orderId) {
          throw new Error("Stripe event order reference mismatch");
        }

        // ====================================================
        // 11. PROCESS SUCCESSFUL PAYMENTS
        // ====================================================

        if (isPaymentEvent) {
          if (
            session.status !== "complete" ||
            session.payment_status !== "paid"
          ) {
            if (
              event.type === "checkout.session.completed" &&
              session.status === "complete" &&
              session.payment_status === "unpaid"
            ) {
              return res.json({
                received: true,
                ignored: "Payment awaiting confirmation",
              });
            }

            throw new Error("Stripe payment has not reached a confirmed state");
          }

          // --------------------------------------------------
          // A. Confirm payment, deduct stock and queue email.
          //
          // This database operation is atomic and idempotent.
          // --------------------------------------------------

          const result = await processPaidSession({
            paymentDb,
            event,
            session,
            orderId,
          });

          if (result?.status === "requires_reconciliation") {
            console.error("Stripe payment requires reconciliation", {
              eventId: event.id,
              orderId,
              sessionId: session.id,
            });

            return res.status(500).json({
              error: "Payment requires reconciliation",
            });
          }

          if (!successfulPaymentStatuses.has(result?.status)) {
            throw new Error("Unexpected payment processing result");
          }

          // --------------------------------------------------
          // B. Complete the original checkout cart snapshot.
          //
          // This runs for:
          // - paid
          // - already_paid
          // - duplicate_event
          //
          // Never delete the entire customer cart.
          //
          // The database removes only items whose identity,
          // quantity and revision match the checkout snapshot.
          //
          // If this operation fails, return HTTP 500 so Stripe
          // can retry without processing the payment twice.
          // --------------------------------------------------

          const cartCompletion = await completeCheckoutCart({
            paymentDb,
            orderId,
          });

          console.log("Stripe payment event processed", {
            eventId: event.id,
            orderId,
            status: result.status,
            cartStatus: cartCompletion.status,
            removedItems: cartCompletion.removedItems ?? null,
          });

          // --------------------------------------------------
          // C. Acknowledge successful webhook processing.
          // --------------------------------------------------

          return res.json({
            received: true,
            result,
            cartCompletion,
          });
        }

        // ====================================================
        // 12. PROTECT PAID SESSIONS FROM DELAYED EVENTS
        // ====================================================

        if (session.payment_status === "paid") {
          return res.json({
            received: true,
            ignored: "Session already paid",
          });
        }

        // ====================================================
        // 13. VALIDATE SESSION LIFECYCLE STATE
        // ====================================================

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
          throw new Error("Stripe asynchronous failure state not confirmed");
        }

        // ====================================================
        // 14. PROCESS EXPIRED OR FAILED SESSION
        // ====================================================

        const result = await processLifecycleEvent({
          paymentDb,
          event,
          session,
          orderId,
        });

        if (!successfulLifecycleStatuses.has(result?.status)) {
          throw new Error("Unexpected session lifecycle result");
        }

        console.log("Stripe session event processed", {
          eventId: event.id,
          orderId,
          status: result.status,
        });

        return res.json({
          received: true,
          result,
        });
      } catch (error) {
        // Never log raw webhook bodies, signatures,
        // access tokens or secrets.

        console.error("Stripe webhook processing failed", {
          eventId: event.id,
          eventType: event.type,
          errorType: error instanceof Error ? error.name : "UnknownError",
        });

        return res.status(500).json({
          error: "Could not process Stripe webhook",
        });
      }
    },
  );

  return router;
}
