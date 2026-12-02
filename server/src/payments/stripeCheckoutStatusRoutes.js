import { Router } from "express";
import { z } from "zod";

import { verifyCheckoutToken } from "./checkoutToken.js";

import {
  toStripeCurrency,
  toMinorUnits,
  fromMinorUnits,
} from "../commerce/commerceService.js";

// ============================================================
// 1. CONFIGURATION AND VALIDATION
// ============================================================

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const checkoutStatusSchema = z
  .object({
    orderId: z.uuid(),

    checkoutToken: z.string().regex(/^[a-f0-9]{64}$/),

    sessionId: z
      .string()
      .min(10)
      .max(255)
      .regex(/^cs_test_[a-zA-Z0-9]+$/),
  })
  .strict();

// ============================================================
// 2. SECURITY HELPERS
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  next();
}

function denyAuthorization(res) {
  return res.status(403).json({
    error: "Invalid or expired checkout authorization",
  });
}

function isAuthorizedOrder(order, checkoutToken, customerId) {
  if (!order) {
    return false;
  }

  if (
    !verifyCheckoutToken({
      token: checkoutToken,

      tokenHash: order.checkout_token_hash,

      expiresAt: order.checkout_token_expires_at,
    })
  ) {
    return false;
  }

  if (order.customer_id !== null && order.customer_id !== customerId) {
    return false;
  }

  return true;
}

// ============================================================
// 3. DATABASE OPERATIONS
// ============================================================

async function findOrder(paymentDb, orderId) {
  const params = new URLSearchParams({
    id: `eq.${orderId}`,

    select: [
      "id",
      "customer_id",
      "total_price",
      "currency",
      "payment_status",
      "order_status",
      "paid_at",
      "stock_deducted",
      "checkout_token_hash",
      "checkout_token_expires_at",
    ].join(","),

    limit: "1",
  });

  const orders = await paymentDb(`/rest/v1/orders?${params}`);

  if (!Array.isArray(orders)) {
    throw new Error("Invalid order database response");
  }

  return orders[0] ?? null;
}

async function findStoredSession(paymentDb, orderId) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,

    select: "session_id,order_id,status",

    limit: "1",
  });

  const sessions = await paymentDb(
    `/rest/v1/stripe_checkout_sessions?${params}`,
  );

  if (!Array.isArray(sessions)) {
    throw new Error("Invalid Stripe session database response");
  }

  return sessions[0] ?? null;
}

// ============================================================
// 4. AUTHORITATIVE ORDER PAYMENT DETAILS
// ============================================================

function getOrderPaymentDetails(order) {
  const currency = toStripeCurrency(order.currency);

  const amount = toMinorUnits(order.total_price);

  if (amount <= 0) {
    throw new Error("Invalid stored payment amount");
  }

  return {
    currency,
    amount,
  };
}

// ============================================================
// 5. STRIPE SESSION VERIFICATION
// ============================================================

function isMatchingStripeSession({
  session,
  sessionId,
  orderId,
  expectedAmount,
  expectedCurrency,
}) {
  return (
    session.id === sessionId &&
    session.mode === "payment" &&
    session.livemode === false &&
    session.client_reference_id === orderId &&
    session.metadata?.orderId === orderId &&
    session.currency === expectedCurrency &&
    session.amount_total === expectedAmount
  );
}

// ============================================================
// 6. RESOLVE PAYMENT STATUS
// ============================================================

function resolvePaymentStatus(order, storedSession, stripeSession) {
  // Refunds take precedence over the original
  // Stripe payment.

  if (order.payment_status === "refunded") {
    return "refunded";
  }

  if (order.payment_status === "partially_refunded") {
    return "partially_refunded";
  }

  // Never report a successful payment until
  // both systems agree and stock processing
  // has completed.

  if (
    stripeSession.status === "complete" &&
    stripeSession.payment_status === "paid" &&
    order.payment_status === "paid" &&
    order.stock_deducted === true &&
    order.paid_at &&
    storedSession.status === "complete"
  ) {
    return "paid";
  }

  // Stripe received the payment, but our
  // backend has not finished processing it.

  if (
    stripeSession.payment_status === "paid" ||
    order.payment_status === "paid"
  ) {
    return "processing";
  }

  if (order.order_status === "cancelled") {
    return "cancelled";
  }

  if (
    stripeSession.status === "expired" ||
    storedSession.status === "expired"
  ) {
    return "expired";
  }

  if (order.payment_status === "failed" || storedSession.status === "failed") {
    return "failed";
  }

  return "pending";
}

// ============================================================
// 7. SECURE PAYMENT STATUS ROUTER
// ============================================================

export function createStripeCheckoutStatusRouter({
  stripe,
  paymentDb,
  optionalCustomer,
}) {
  const router = Router();

  router.post(
    "/stripe/checkout/status",

    preventCaching,

    optionalCustomer,

    async (req, res) => {
      // ------------------------------------------------------
      // A. Validate request
      // ------------------------------------------------------

      const parsed = checkoutStatusSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid payment status request",
        });
      }

      const { orderId, checkoutToken, sessionId } = parsed.data;

      try {
        // ----------------------------------------------------
        // B. Verify order ownership
        // ----------------------------------------------------

        const order = await findOrder(paymentDb, orderId);

        if (!isAuthorizedOrder(order, checkoutToken, res.locals.customerId)) {
          return denyAuthorization(res);
        }

        // ----------------------------------------------------
        // C. Verify stored Stripe session ownership
        // ----------------------------------------------------

        const storedSession = await findStoredSession(paymentDb, orderId);

        if (
          !storedSession ||
          storedSession.order_id !== orderId ||
          storedSession.session_id !== sessionId
        ) {
          return denyAuthorization(res);
        }

        // ----------------------------------------------------
        // D. Validate authoritative amount and currency
        // ----------------------------------------------------

        let expectedPayment;

        try {
          expectedPayment = getOrderPaymentDetails(order);
        } catch {
          return res.status(409).json({
            code: "INVALID_STORED_PAYMENT",

            error: "Invalid stored payment amount or currency",
          });
        }

        // ----------------------------------------------------
        // E. Retrieve authoritative Stripe session
        // ----------------------------------------------------

        const stripeSession = await stripe.checkout.sessions.retrieve(
          sessionId,
          {},
          {
            timeout: STRIPE_REQUEST_TIMEOUT_MS,

            maxNetworkRetries: 0,
          },
        );

        // ----------------------------------------------------
        // F. Verify Stripe payment details
        // ----------------------------------------------------

        if (
          !isMatchingStripeSession({
            session: stripeSession,

            sessionId,

            orderId,

            expectedAmount: expectedPayment.amount,

            expectedCurrency: expectedPayment.currency,
          })
        ) {
          console.error("Stripe payment status verification failed", {
            orderId,
          });

          return res.status(409).json({
            code: "PAYMENT_VERIFICATION_FAILED",

            error: "Payment session verification failed",
          });
        }

        // ----------------------------------------------------
        // G. Refresh database state
        // ----------------------------------------------------

        // The Stripe webhook may have updated
        // the order while the external Stripe
        // request was running.

        const [currentOrder, currentStoredSession] = await Promise.all([
          findOrder(paymentDb, orderId),

          findStoredSession(paymentDb, orderId),
        ]);

        if (
          !isAuthorizedOrder(currentOrder, checkoutToken, res.locals.customerId)
        ) {
          return denyAuthorization(res);
        }

        if (
          !currentStoredSession ||
          currentStoredSession.order_id !== orderId ||
          currentStoredSession.session_id !== sessionId
        ) {
          return denyAuthorization(res);
        }

        // ----------------------------------------------------
        // H. Revalidate stored payment details
        // ----------------------------------------------------

        let currentPayment;

        try {
          currentPayment = getOrderPaymentDetails(currentOrder);
        } catch {
          return res.status(409).json({
            code: "INVALID_STORED_PAYMENT",

            error: "Invalid stored payment amount or currency",
          });
        }

        if (
          currentPayment.amount !== expectedPayment.amount ||
          currentPayment.currency !== expectedPayment.currency
        ) {
          console.error("Stored payment details changed", {
            orderId,
          });

          return res.status(409).json({
            code: "PAYMENT_DETAILS_CHANGED",

            error: "Stored payment amount or currency changed",
          });
        }

        // ----------------------------------------------------
        // I. Resolve verified payment status
        // ----------------------------------------------------

        const status = resolvePaymentStatus(
          currentOrder,
          currentStoredSession,
          stripeSession,
        );

        // ----------------------------------------------------
        // J. Return minimal authorized payment information
        // ----------------------------------------------------

        return res.status(200).json({
          orderId: currentOrder.id,

          amount: fromMinorUnits(currentPayment.amount),

          currency: currentPayment.currency,

          status,

          paidAt: currentOrder.paid_at ?? null,
        });
      } catch (error) {
        // Never log checkout tokens or complete
        // Stripe objects.

        console.error("Secure payment status verification failed", {
          orderId,

          type: error?.type ?? error?.name ?? "UnknownError",

          code: error?.code ?? null,
        });

        return res.status(500).json({
          error: "Could not verify payment status",
        });
      }
    },
  );

  return router;
}
