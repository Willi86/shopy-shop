import { z } from "zod";

import {
  currencySchema,
  moneySchema,
  toStripeCurrency,
  toMinorUnits,
} from "../commerce/commerceService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const STRIPE_TIMEOUT_MS = 15_000;

const stripeRequestOptions = {
  timeout: STRIPE_TIMEOUT_MS,
  maxNetworkRetries: 0,
};

const inputSchema = z
  .object({
    orderId: z.uuid(),

    sessionId: z
      .string()
      .max(255)
      .regex(/^cs_test_[a-zA-Z0-9]+$/),

    expireOpenSession: z.boolean().default(false),
  })
  .strict();

const orderSchema = z.object({
  id: z.uuid(),
  currency: currencySchema,
  total_price: moneySchema.refine((value) => value > 0),
  payment_status: z.string(),
  order_status: z.string(),
  stock_deducted: z.boolean(),
  paid_at: z.string().nullable(),
});

const storedSessionSchema = z.object({
  order_id: z.uuid(),
  session_id: z.string(),
  status: z.string(),
});

// ============================================================
// 2. SERVICE ERRORS
// ============================================================

export class StripeExpirationError extends Error {
  constructor(code, message, retryable = false) {
    super(message);

    this.name = "StripeExpirationError";
    this.code = code;
    this.retryable = retryable;
  }
}

// ============================================================
// 3. LOAD STORED PAYMENT STATE
// ============================================================

async function loadPaymentState({ paymentDb, orderId, sessionId }) {
  const orderParams = new URLSearchParams({
    id: `eq.${orderId}`,

    select: [
      "id",
      "currency",
      "total_price",
      "payment_status",
      "order_status",
      "stock_deducted",
      "paid_at",
    ].join(","),

    limit: "1",
  });

  const sessionParams = new URLSearchParams({
    order_id: `eq.${orderId}`,

    select: "order_id,session_id,status",

    limit: "1",
  });

  const [orderResponse, sessionResponse] = await Promise.all([
    paymentDb(`/rest/v1/orders?${orderParams}`),

    paymentDb(`/rest/v1/stripe_checkout_sessions?${sessionParams}`),
  ]);

  const orders = z.array(orderSchema).max(1).parse(orderResponse);

  const sessions = z.array(storedSessionSchema).max(1).parse(sessionResponse);

  const order = orders[0];
  const storedSession = sessions[0];

  if (!order || order.id !== orderId) {
    throw new StripeExpirationError(
      "ORDER_NOT_FOUND",
      "Stored order was not found",
    );
  }

  if (
    !storedSession ||
    storedSession.order_id !== orderId ||
    storedSession.session_id !== sessionId
  ) {
    throw new StripeExpirationError(
      "SESSION_OWNERSHIP_MISMATCH",
      "Stored session does not belong to the order",
    );
  }

  return {
    order,
    storedSession,
  };
}

// ============================================================
// 4. VERIFY STRIPE SESSION IDENTITY
// ============================================================

function verifySession({ session, order, sessionId }) {
  if (
    !session ||
    session.object !== "checkout.session" ||
    session.id !== sessionId ||
    session.mode !== "payment" ||
    session.livemode !== false ||
    session.client_reference_id !== order.id ||
    session.metadata?.orderId !== order.id
  ) {
    throw new StripeExpirationError(
      "SESSION_VERIFICATION_FAILED",
      "Stripe session identity could not be verified",
    );
  }

  const expectedCurrency = toStripeCurrency(order.currency);

  const expectedAmount = toMinorUnits(order.total_price);

  if (
    session.currency !== expectedCurrency ||
    !Number.isSafeInteger(session.amount_total) ||
    session.amount_total <= 0 ||
    session.amount_total !== expectedAmount
  ) {
    throw new StripeExpirationError(
      "PAYMENT_DETAILS_MISMATCH",
      "Stripe payment details do not match the order",
    );
  }
}

// ============================================================
// 5. AUTHORITATIVE STRIPE RETRIEVAL
// ============================================================

async function retrieveSession(stripe, sessionId) {
  try {
    return await stripe.checkout.sessions.retrieve(
      sessionId,
      {},
      stripeRequestOptions,
    );
  } catch {
    throw new StripeExpirationError(
      "STRIPE_UNAVAILABLE",
      "Stripe session verification is unavailable",
      true,
    );
  }
}

// ============================================================
// 6. SAFE TERMINAL EXPIRATION
// ============================================================

function isSafelyExpired(session) {
  return (
    session.status === "expired" &&
    session.payment_status === "unpaid" &&
    session.payment_intent === null &&
    session.url === null
  );
}

function isLocallyCancellable(order, storedSession) {
  return (
    order.payment_status === "pending" &&
    order.stock_deducted === false &&
    order.paid_at === null &&
    ["active", "cancelled"].includes(order.order_status) &&
    storedSession.status !== "complete"
  );
}

function resolveSessionStatus(session) {
  if (session.payment_status === "paid") {
    return "paid";
  }

  if (isSafelyExpired(session)) {
    return "expired";
  }

  if (session.status === "open" && session.payment_status === "unpaid") {
    return "open";
  }

  return "processing";
}

// ============================================================
// 7. RECORD VERIFIED EXPIRATION
// ============================================================

async function persistExpiration({ paymentDb, order, session }) {
  const result = await paymentDb("/rest/v1/rpc/reconcile_stripe_expiration", {
    method: "POST",

    body: JSON.stringify({
      p_order_id: order.id,
      p_session_id: session.id,
      p_livemode: session.livemode,
      p_amount_total: session.amount_total,
      p_currency: session.currency,
    }),
  });

  if (result?.status === "payment_not_cancellable") {
    return {
      status: "processing",
      orderId: order.id,
      sessionId: session.id,
    };
  }

  if (
    result?.status !== "expired" ||
    result.orderId !== order.id ||
    result.sessionId !== session.id ||
    result.source !== "stripe_api" ||
    typeof result.alreadyCancelled !== "boolean"
  ) {
    throw new StripeExpirationError(
      "EXPIRATION_FINALIZATION_FAILED",
      "Verified expiration could not be recorded",
      true,
    );
  }

  return {
    status: "expired",
    orderId: order.id,
    sessionId: session.id,
    alreadyCancelled: result.alreadyCancelled,
  };
}

// ============================================================
// 8. PUBLIC SERVICE FACTORY
// ============================================================

export function createStripeExpirationService({ stripe, paymentDb }) {
  if (
    typeof stripe?.checkout?.sessions?.retrieve !== "function" ||
    typeof stripe?.checkout?.sessions?.expire !== "function" ||
    typeof paymentDb !== "function"
  ) {
    throw new Error("Invalid Stripe expiration service configuration");
  }

  // ==========================================================
  // 9. RECONCILE SESSION EXPIRATION
  // ==========================================================

  async function reconcileExpiration(input) {
    const parsed = inputSchema.safeParse(input);

    if (!parsed.success) {
      throw new StripeExpirationError(
        "INVALID_EXPIRATION_REQUEST",
        "Invalid expiration request",
      );
    }

    const { orderId, sessionId, expireOpenSession } = parsed.data;

    // This service is backend-only.
    // Calling routes must verify customer or cart ownership
    // before requesting expiration of an open session.

    const { order, storedSession } = await loadPaymentState({
      paymentDb,
      orderId,
      sessionId,
    });

    let session = await retrieveSession(stripe, sessionId);

    verifySession({
      session,
      order,
      sessionId,
    });

    function response(status) {
      return {
        status,
        orderId,
        sessionId,
      };
    }

    // Preserve refunded orders.

    if (
      order.payment_status === "refunded" ||
      order.payment_status === "partially_refunded"
    ) {
      return response(order.payment_status);
    }

    // Never attempt expiration of a paid session.

    if (session.payment_status === "paid") {
      return response("paid");
    }

    if (!isLocallyCancellable(order, storedSession)) {
      return response("processing");
    }

    // Background reconciliation must not expire
    // an open session simply because it exists.

    if (session.status === "open" && !expireOpenSession) {
      return response(resolveSessionStatus(session));
    }

    // Explicit checkout replacement may expire
    // an open session after ownership verification.

    if (session.status === "open" && expireOpenSession) {
      if (
        session.payment_status !== "unpaid" ||
        session.payment_intent !== null
      ) {
        return response("processing");
      }

      try {
        await stripe.checkout.sessions.expire(
          sessionId,
          {},
          stripeRequestOptions,
        );
      } catch {
        // The customer may have completed payment
        // concurrently, or the request may have timed out.
        //
        // Do not assume that expiration succeeded.
      }

      // Always retrieve the latest authoritative state,
      // including after an unsuccessful expiration request.

      session = await retrieveSession(stripe, sessionId);

      verifySession({
        session,
        order,
        sessionId,
      });
    }

    // Protect payments completed during expiration.

    if (session.payment_status === "paid") {
      return response("paid");
    }

    // Never cancel an ambiguous or asynchronous payment.

    if (!isSafelyExpired(session)) {
      return response(resolveSessionStatus(session));
    }

    // The database locks and revalidates the order
    // before recording expiration and cancellation.

    return persistExpiration({
      paymentDb,
      order,
      session,
    });
  }

  return Object.freeze({
    reconcileExpiration,
  });
}
