import express, { Router } from "express";
import { z } from "zod";

const CURRENCY = "sek";
const STRIPE_REQUEST_TIMEOUT_MS = 15000;

const paymentEvents = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);

const lifecycleEvents = new Set([
  "checkout.session.expired",
  "checkout.session.async_payment_failed",
]);

const eventIdSchema = z
  .string()
  .max(255)
  .regex(/^evt_[a-zA-Z0-9]+$/);

const sessionIdSchema = z
  .string()
  .max(255)
  .regex(/^cs_test_[a-zA-Z0-9]+$/);

const orderIdSchema = z.uuid();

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
      // 1. VERIFY STRIPE SIGNATURE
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
      // 2. VALIDATE EVENT ENVIRONMENT AND IDENTITY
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
        // 3. RETRIEVE CURRENT SESSION DIRECTLY FROM STRIPE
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
        // 4. PROCESS SUCCESSFUL PAYMENTS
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

          if (
            !["paid", "already_paid", "duplicate_event"].includes(
              result?.status,
            )
          ) {
            throw new Error("Unexpected payment processing result");
          }

          console.log("Stripe payment event processed", {
            eventId: event.id,
            orderId,
            status: result.status,
          });

          return res.json({
            received: true,
            result,
          });
        }

        // ====================================================
        // 5. PROTECT PAID SESSIONS FROM DELAYED EVENTS
        // ====================================================

        if (session.payment_status === "paid") {
          return res.json({
            received: true,
            ignored: "Session already paid",
          });
        }

        // ====================================================
        // 6. VALIDATE SESSION LIFECYCLE STATE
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
        // 7. PROCESS EXPIRED OR FAILED SESSION
        // ====================================================

        const result = await processLifecycleEvent({
          paymentDb,
          event,
          session,
          orderId,
        });

        if (
          !["expired", "failed", "ignored", "duplicate_event"].includes(
            result?.status,
          )
        ) {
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
        // Never log raw webhook bodies, signatures or secrets.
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
