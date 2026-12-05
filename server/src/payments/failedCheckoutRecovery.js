import { z } from "zod";

import {
  createRecoverableCheckoutToken,
  verifyCheckoutToken,
} from "./checkoutToken.js";

import {
  currencySchema,
  moneySchema,
  toMinorUnits,
  toStripeCurrency,
} from "../commerce/commerceService.js";

// ============================================================
// 1. VALIDATION
// ============================================================

const uuidSchema = z.uuid();

const sessionIdSchema = z
  .string()
  .max(255)
  .regex(/^cs_test_[a-zA-Z0-9]+$/);

const attemptSchema = z.object({
  cart_id: z.uuid(),
  order_id: z.uuid(),
  request_hash: z.string().regex(/^[a-f0-9]{64}$/),
});

const orderSchema = z.object({
  id: z.uuid(),
  customer_id: z.uuid().nullable(),
  checkout_token_hash: z.string().regex(/^[a-f0-9]{64}$/),
  checkout_token_expires_at: z.string().nullable(),
  total_price: moneySchema,
  currency: currencySchema,
  order_status: z.enum(["active", "completed", "cancelled"]),
  payment_status: z.enum([
    "pending",
    "paid",
    "failed",
    "refunded",
    "partially_refunded",
  ]),
  stock_deducted: z.boolean(),
  paid_at: z.string().nullable(),
});

const cartSchema = z.object({
  id: z.uuid(),
  user_id: z.uuid(),
});

const rpcResultSchema = z.object({
  status: z.string(),
  orderId: z.uuid().optional(),
  sessionId: z.string().optional(),
  originalAttemptId: z.uuid().optional(),
  replacementAttemptId: z.uuid().optional(),
});

const refundedStatuses = new Set(["refunded", "partially_refunded"]);

// ============================================================
// 2. SERVICE ERROR
// ============================================================

export class FailedCheckoutRecoveryError extends Error {
  constructor(code, message, retryable = false) {
    super(message);

    this.name = "FailedCheckoutRecoveryError";
    this.code = code;
    this.retryable = retryable;
  }
}

// ============================================================
// 3. DATABASE LOOKUPS
// ============================================================

async function findRecord({ paymentDb, table, filters, fields, schema }) {
  const params = new URLSearchParams({
    ...filters,
    select: fields.join(","),
    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/${table}?${params}`);

  return z.array(schema).max(1).parse(response)[0] ?? null;
}

async function findOrder(paymentDb, orderId) {
  return findRecord({
    paymentDb,
    table: "orders",
    filters: {
      id: `eq.${orderId}`,
    },
    fields: [
      "id",
      "customer_id",
      "checkout_token_hash",
      "checkout_token_expires_at",
      "total_price",
      "currency",
      "order_status",
      "payment_status",
      "stock_deducted",
      "paid_at",
    ],
    schema: orderSchema,
  });
}

// ============================================================
// 4. VERIFY RECOVERY AUTHORIZATION
// ============================================================

async function verifyRecoveryAuthorization({
  paymentDb,
  orderId,
  attemptId,
  cartUserId,
  customerId,
  checkoutToken,
}) {
  const attempt = await findRecord({
    paymentDb,
    table: "checkout_order_attempts",
    filters: {
      attempt_id: `eq.${attemptId}`,
      cart_user_id: `eq.${cartUserId}`,
    },
    fields: ["cart_id", "order_id", "request_hash"],
    schema: attemptSchema,
  });

  if (!attempt || attempt.order_id !== orderId) {
    return null;
  }

  const cart = await findRecord({
    paymentDb,
    table: "carts",
    filters: {
      id: `eq.${attempt.cart_id}`,
      user_id: `eq.${cartUserId}`,
    },
    fields: ["id", "user_id"],
    schema: cartSchema,
  });

  if (!cart || cart.id !== attempt.cart_id || cart.user_id !== cartUserId) {
    return null;
  }

  const order = await findOrder(paymentDb, orderId);

  if (!order || order.id !== orderId || order.customer_id !== customerId) {
    return null;
  }

  const authorization = createRecoverableCheckoutToken({
    attemptId,
    cartId: attempt.cart_id,
    cartUserId,
    requestHash: attempt.request_hash,
  });

  if (
    authorization.token !== checkoutToken ||
    authorization.tokenHash !== order.checkout_token_hash ||
    !verifyCheckoutToken({
      token: checkoutToken,
      tokenHash: order.checkout_token_hash,
      expiresAt: order.checkout_token_expires_at,
    })
  ) {
    return null;
  }

  return {
    order,
    authorization,
  };
}

// ============================================================
// 5. ORDER STATE PROTECTION
// ============================================================

function isRecoverableOrder(order) {
  return (
    order.payment_status === "pending" &&
    order.stock_deducted === false &&
    order.paid_at === null &&
    ["active", "cancelled"].includes(order.order_status)
  );
}

function createProtectedPaymentResult(order, orderId) {
  if (refundedStatuses.has(order.payment_status)) {
    return {
      status: "not_recoverable",
      orderId,
      paymentStatus: order.payment_status,
    };
  }

  if (
    order.payment_status === "paid" ||
    order.stock_deducted ||
    order.paid_at !== null
  ) {
    return {
      status: "not_recoverable",
      orderId,
      paymentStatus: "processing",
    };
  }

  return {
    status: "not_recoverable",
    orderId,
    paymentStatus: order.payment_status,
  };
}

// ============================================================
// 6. VERIFY AUTHORITATIVE AMOUNT
// ============================================================

function assertMatchingAmount(order, amount, currency) {
  if (
    toMinorUnits(order.total_price) !== amount ||
    toStripeCurrency(order.currency) !== currency
  ) {
    throw new FailedCheckoutRecoveryError(
      "AMOUNT_MISMATCH",
      "Original order payment information has changed",
    );
  }
}

// ============================================================
// 7. ATOMIC FAILED ORDER CANCELLATION
// ============================================================
//
// Migration 025_20 independently verifies:
//
// - Order identity.
// - Checkout token and expiration.
// - Pending payment state.
// - No stock deduction.
// - Registered Stripe session.
// - Persistent terminal failure evidence.
//
// ============================================================

async function cancelFailedOrder({
  paymentDb,
  orderId,
  sessionId,
  checkoutTokenHash,
}) {
  const response = await paymentDb(
    "/rest/v1/rpc/cancel_failed_checkout_order",
    {
      method: "POST",
      body: JSON.stringify({
        p_order_id: orderId,
        p_session_id: sessionId,
        p_checkout_token_hash: checkoutTokenHash,
      }),
    },
  );

  const result = rpcResultSchema.parse(response);

  if (result.status === "cancelled" || result.status === "already_cancelled") {
    if (result.orderId !== orderId || result.sessionId !== sessionId) {
      throw new FailedCheckoutRecoveryError(
        "CANCELLATION_REJECTED",
        "Failed checkout cancellation identity mismatch",
      );
    }
  }

  return result;
}

// ============================================================
// 8. PERSISTENT REPLACEMENT REGISTRATION
// ============================================================

async function registerReplacement({
  paymentDb,
  cartUserId,
  attemptId,
  checkoutTokenHash,
}) {
  const response = await paymentDb(
    "/rest/v1/rpc/register_checkout_replacement",
    {
      method: "POST",
      body: JSON.stringify({
        p_cart_user_id: cartUserId,
        p_original_attempt_id: attemptId,
        p_checkout_token_hash: checkoutTokenHash,
      }),
    },
  );

  const result = rpcResultSchema.parse(response);

  if (
    result.status === "registered" &&
    (result.originalAttemptId !== attemptId ||
      !uuidSchema.safeParse(result.replacementAttemptId).success ||
      result.replacementAttemptId === attemptId)
  ) {
    throw new FailedCheckoutRecoveryError(
      "REPLACEMENT_REJECTED",
      "Invalid persistent replacement identifier",
    );
  }

  return result;
}

// ============================================================
// 9. PUBLIC FAILED CHECKOUT RECOVERY
// ============================================================

export async function recoverFailedCheckout({
  paymentDb,
  orderId,
  attemptId,
  cartUserId,
  customerId,
  sessionId,
  checkoutToken,
  amount,
  currency,
}) {
  // ----------------------------------------------------------
  // A. Validate request
  // ----------------------------------------------------------

  if (
    typeof paymentDb !== "function" ||
    !uuidSchema.safeParse(orderId).success ||
    !uuidSchema.safeParse(attemptId).success ||
    !uuidSchema.safeParse(cartUserId).success ||
    (customerId !== null && !uuidSchema.safeParse(customerId).success) ||
    !sessionIdSchema.safeParse(sessionId).success ||
    typeof checkoutToken !== "string" ||
    checkoutToken.length === 0 ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    currency !== "eur"
  ) {
    throw new FailedCheckoutRecoveryError(
      "INVALID_RECOVERY_REQUEST",
      "Invalid failed checkout recovery request",
    );
  }

  // ----------------------------------------------------------
  // B. Verify authorization
  // ----------------------------------------------------------

  const authorizationContext = {
    paymentDb,
    orderId,
    attemptId,
    cartUserId,
    customerId,
    checkoutToken,
  };

  const authorized = await verifyRecoveryAuthorization(authorizationContext);

  if (!authorized) {
    return {
      status: "unauthorized",
      orderId,
    };
  }

  assertMatchingAmount(authorized.order, amount, currency);

  // ----------------------------------------------------------
  // C. Protect successful and refunded payments
  // ----------------------------------------------------------

  if (!isRecoverableOrder(authorized.order)) {
    return createProtectedPaymentResult(authorized.order, orderId);
  }

  // ----------------------------------------------------------
  // D. Require persistent failure evidence
  // ----------------------------------------------------------

  const failureConfirmed = await paymentDb(
    "/rest/v1/rpc/is_checkout_failure_confirmed",
    {
      method: "POST",
      body: JSON.stringify({
        p_order_id: orderId,
        p_session_id: sessionId,
      }),
    },
  );

  if (failureConfirmed !== true) {
    return {
      status: "awaiting_failure_confirmation",
      orderId,
    };
  }

  // ----------------------------------------------------------
  // E. Safely cancel the original order
  // ----------------------------------------------------------

  const cancellation = await cancelFailedOrder({
    paymentDb,
    orderId,
    sessionId,
    checkoutTokenHash: authorized.authorization.tokenHash,
  });

  if (cancellation.status === "unauthorized") {
    return {
      status: "unauthorized",
      orderId,
    };
  }

  if (cancellation.status === "failure_not_confirmed") {
    return {
      status: "awaiting_failure_confirmation",
      orderId,
    };
  }

  if (cancellation.status === "order_not_recoverable") {
    const currentOrder = await findOrder(paymentDb, orderId);

    if (!currentOrder || currentOrder.id !== orderId) {
      throw new FailedCheckoutRecoveryError(
        "ORDER_VERIFICATION_FAILED",
        "Original order could not be verified",
      );
    }

    return createProtectedPaymentResult(currentOrder, orderId);
  }

  if (
    cancellation.status !== "cancelled" &&
    cancellation.status !== "already_cancelled"
  ) {
    throw new FailedCheckoutRecoveryError(
      "CANCELLATION_REJECTED",
      "Failed checkout cancellation was rejected",
    );
  }

  // ----------------------------------------------------------
  // F. Revalidate authorization after cancellation
  // ----------------------------------------------------------

  const current = await verifyRecoveryAuthorization(authorizationContext);

  if (!current) {
    return {
      status: "unauthorized",
      orderId,
    };
  }

  assertMatchingAmount(current.order, amount, currency);

  if (
    !isRecoverableOrder(current.order) ||
    current.order.order_status !== "cancelled"
  ) {
    return createProtectedPaymentResult(current.order, orderId);
  }

  // ----------------------------------------------------------
  // G. Register or reuse persistent replacement
  // ----------------------------------------------------------

  const replacement = await registerReplacement({
    paymentDb,
    cartUserId,
    attemptId,
    checkoutTokenHash: current.authorization.tokenHash,
  });

  if (replacement.status === "unauthorized") {
    return {
      status: "unauthorized",
      orderId,
    };
  }

  if (replacement.status === "failure_not_confirmed") {
    return {
      status: "awaiting_failure_confirmation",
      orderId,
    };
  }

  if (replacement.status === "order_not_recoverable") {
    const latestOrder = await findOrder(paymentDb, orderId);

    if (!latestOrder || latestOrder.id !== orderId) {
      throw new FailedCheckoutRecoveryError(
        "ORDER_VERIFICATION_FAILED",
        "Original order could not be verified",
      );
    }

    return createProtectedPaymentResult(latestOrder, orderId);
  }

  if (replacement.status !== "registered") {
    throw new FailedCheckoutRecoveryError(
      "REPLACEMENT_REJECTED",
      "Failed checkout replacement was rejected",
    );
  }

  // ----------------------------------------------------------
  // H. Return existing recovery response contract
  // ----------------------------------------------------------

  return {
    status: "recovered",
    orderId,
    originalAttemptId: attemptId,
    replacementAttemptId: replacement.replacementAttemptId,
  };
}
