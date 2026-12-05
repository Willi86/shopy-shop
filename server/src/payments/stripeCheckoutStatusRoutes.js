import { Router } from "express";
import { z } from "zod";

import { verifyCheckoutToken } from "./checkoutToken.js";

import {
  createPaymentReconciliationService,
  PaymentReconciliationError,
} from "./paymentReconciliationService.js";

import {
  currencySchema,
  moneySchema,
  toStripeCurrency,
  toMinorUnits,
  fromMinorUnits,
} from "../commerce/commerceService.js";

// ============================================================
// 1. CONFIGURATION AND VALIDATION
// ============================================================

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

const orderSchema = z.object({
  id: z.uuid(),

  customer_id: z.uuid().nullable(),

  total_price: moneySchema.refine((value) => value > 0),

  currency: currencySchema,

  payment_status: z.string(),

  order_status: z.string(),

  paid_at: z.string().nullable(),

  stock_deducted: z.boolean(),

  checkout_token_hash: z.string().nullable(),

  checkout_token_expires_at: z.string().nullable(),
});

const storedSessionSchema = z.object({
  order_id: z.uuid(),

  session_id: z
    .string()
    .max(255)
    .regex(/^cs_test_[a-zA-Z0-9]+$/),

  status: z.string(),
});

const supportedPaymentStatuses = new Set([
  "paid",
  "pending",
  "processing",
  "failed",
  "expired",
  "cancelled",
  "refunded",
  "partially_refunded",
]);

// ============================================================
// 2. RESPONSE AND SECURITY HELPERS
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  next();
}

function denyAuthorization(res) {
  return res.status(403).json({
    code: "CHECKOUT_AUTHORIZATION_REQUIRED",

    error: "No se ha podido verificar el pedido.",
  });
}

function isAuthorizedOrder(order, checkoutToken, customerId) {
  if (
    !order ||
    !order.checkout_token_hash ||
    !order.checkout_token_expires_at
  ) {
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

function isAuthorizedSession(storedSession, orderId, sessionId) {
  return (
    storedSession !== null &&
    storedSession.order_id === orderId &&
    storedSession.session_id === sessionId
  );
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

  const response = await paymentDb(`/rest/v1/orders?${params}`);

  const orders = z.array(orderSchema).max(1).parse(response);

  const order = orders[0] ?? null;

  if (order && order.id !== orderId) {
    throw new Error("Unexpected order database response");
  }

  return order;
}

async function findStoredSession(paymentDb, orderId) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,

    select: "session_id,order_id,status",

    limit: "1",
  });

  const response = await paymentDb(
    `/rest/v1/stripe_checkout_sessions?${params}`,
  );

  const sessions = z.array(storedSessionSchema).max(1).parse(response);

  const session = sessions[0] ?? null;

  if (session && session.order_id !== orderId) {
    throw new Error("Unexpected payment session database response");
  }

  return session;
}

async function loadCheckoutState(paymentDb, orderId) {
  const [order, storedSession] = await Promise.all([
    findOrder(paymentDb, orderId),

    findStoredSession(paymentDb, orderId),
  ]);

  return {
    order,
    storedSession,
  };
}

// ============================================================
// 4. AUTHORITATIVE PAYMENT DETAILS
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

function paymentDetailsMatch(previousPayment, currentPayment) {
  return (
    previousPayment.amount === currentPayment.amount &&
    previousPayment.currency === currentPayment.currency
  );
}

// ============================================================
// 5. FINAL PAYMENT STATUS
// ============================================================

function resolvePaymentStatus({ order, storedSession, reconciliationStatus }) {
  // Refunds take precedence over the original payment.

  if (order.payment_status === "refunded") {
    return "refunded";
  }

  if (order.payment_status === "partially_refunded") {
    return "partially_refunded";
  }

  // Only return paid after authoritative verification
  // and successful database processing.

  if (
    reconciliationStatus === "paid" &&
    order.payment_status === "paid" &&
    order.stock_deducted === true &&
    order.paid_at &&
    storedSession.status === "complete"
  ) {
    return "paid";
  }

  // Never downgrade an already registered payment.

  if (reconciliationStatus === "paid" || order.payment_status === "paid") {
    return "processing";
  }

  if (order.order_status === "cancelled") {
    return "cancelled";
  }

  if (
    reconciliationStatus === "expired" ||
    storedSession.status === "expired"
  ) {
    return "expired";
  }

  if (
    reconciliationStatus === "failed" ||
    order.payment_status === "failed" ||
    storedSession.status === "failed"
  ) {
    return "failed";
  }

  if (
    reconciliationStatus === "processing" ||
    reconciliationStatus === "refunded" ||
    reconciliationStatus === "partially_refunded"
  ) {
    return "processing";
  }

  return "pending";
}

// ============================================================
// 6. RECONCILIATION ERROR HANDLING
// ============================================================

function handleReconciliationError(error, orderId, res) {
  if (!(error instanceof PaymentReconciliationError)) {
    console.error("Unexpected payment reconciliation failure", {
      orderId,

      errorType: error instanceof Error ? error.name : "UnknownError",
    });

    return res.status(500).json({
      code: "PAYMENT_STATUS_UNAVAILABLE",

      error: "No se ha podido consultar el pedido.",
    });
  }

  // Log technical information only on the server.

  console.error("Payment reconciliation failed", {
    orderId,

    code: error.code,

    retryable: error.retryable,
  });

  if (error.retryable || error.code === "PAYMENT_REQUIRES_RECONCILIATION") {
    res.setHeader("Retry-After", "3");

    return res.status(503).json({
      code: "PAYMENT_STATUS_UNAVAILABLE",

      error: "Estamos comprobando tu pedido.",
    });
  }

  if (
    error.code === "ORDER_NOT_FOUND" ||
    error.code === "SESSION_NOT_FOUND" ||
    error.code === "SESSION_OWNERSHIP_MISMATCH"
  ) {
    return denyAuthorization(res);
  }

  return res.status(409).json({
    code: "PAYMENT_VERIFICATION_FAILED",

    error: "No se ha podido verificar el pedido.",
  });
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

  const paymentReconciliation = createPaymentReconciliationService({
    stripe,
    paymentDb,
  });

  router.post(
    "/stripe/checkout/status",

    preventCaching,

    optionalCustomer,

    async (req, res) => {
      // ======================================================
      // A. VALIDATE REQUEST
      // ======================================================

      const parsed = checkoutStatusSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          code: "INVALID_PAYMENT_STATUS_REQUEST",

          error: "La solicitud no es válida.",
        });
      }

      const { orderId, checkoutToken, sessionId } = parsed.data;

      try {
        // ====================================================
        // B. VERIFY ORDER AUTHORIZATION
        // ====================================================

        const order = await findOrder(paymentDb, orderId);

        if (!isAuthorizedOrder(order, checkoutToken, res.locals.customerId)) {
          return denyAuthorization(res);
        }

        // ====================================================
        // C. VERIFY STORED SESSION OWNERSHIP
        // ====================================================

        const storedSession = await findStoredSession(paymentDb, orderId);

        if (!isAuthorizedSession(storedSession, orderId, sessionId)) {
          return denyAuthorization(res);
        }

        const expectedPayment = getOrderPaymentDetails(order);

        // ====================================================
        // D. AUTOMATIC PAYMENT RECONCILIATION
        // ====================================================

        // This service retrieves the authoritative Stripe
        // session and verifies the order, currency and amount.
        //
        // If Stripe confirms a successful payment, the service
        // invokes our existing atomic payment-processing RPC.
        //
        // This also works when the original webhook was missed.
        //
        // The browser cannot supply a payment status or amount.

        const reconciliation = await paymentReconciliation.reconcilePayment({
          orderId,
          sessionId,
        });

        if (
          reconciliation.orderId !== orderId ||
          reconciliation.sessionId !== sessionId ||
          !supportedPaymentStatuses.has(reconciliation.status)
        ) {
          throw new Error("Unexpected reconciliation response");
        }

        // ====================================================
        // E. REFRESH DATABASE STATE
        // ====================================================

        // The reconciliation service or a concurrent webhook
        // may have updated the order during processing.

        const { order: currentOrder, storedSession: currentStoredSession } =
          await loadCheckoutState(paymentDb, orderId);

        // ====================================================
        // F. REVALIDATE AUTHORIZATION
        // ====================================================

        if (
          !isAuthorizedOrder(currentOrder, checkoutToken, res.locals.customerId)
        ) {
          return denyAuthorization(res);
        }

        if (!isAuthorizedSession(currentStoredSession, orderId, sessionId)) {
          return denyAuthorization(res);
        }

        // ====================================================
        // G. REVALIDATE PAYMENT DETAILS
        // ====================================================

        const currentPayment = getOrderPaymentDetails(currentOrder);

        if (!paymentDetailsMatch(expectedPayment, currentPayment)) {
          console.error("Stored payment details changed", {
            orderId,
          });

          return res.status(409).json({
            code: "PAYMENT_DETAILS_CHANGED",

            error: "No se ha podido verificar el importe del pedido.",
          });
        }

        // ====================================================
        // H. RESOLVE FINAL PAYMENT STATUS
        // ====================================================

        const status = resolvePaymentStatus({
          order: currentOrder,

          storedSession: currentStoredSession,

          reconciliationStatus: reconciliation.status,
        });

        // ====================================================
        // I. RETURN MINIMAL AUTHORIZED INFORMATION
        // ====================================================

        return res.status(200).json({
          orderId: currentOrder.id,

          amount: fromMinorUnits(currentPayment.amount),

          currency: currentPayment.currency,

          status,

          paidAt: currentOrder.paid_at ?? null,
        });
      } catch (error) {
        return handleReconciliationError(error, orderId, res);
      }
    },
  );

  return router;
}
