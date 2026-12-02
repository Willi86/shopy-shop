import { createHash } from "node:crypto";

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

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const recoveryInputSchema = z.object({
  orderId: z.uuid(),

  attemptId: z.uuid(),

  cartUserId: z.uuid(),

  sessionId: z
    .string()
    .max(255)
    .regex(/^cs_test_[a-zA-Z0-9]+$/),

  checkoutToken: z.string().regex(/^[a-f0-9]{64}$/),

  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

const orderPaymentSchema = z.object({
  id: z.uuid(),

  currency: currencySchema,

  total_price: moneySchema.refine((value) => value > 0),
});

const cancellationResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("cancelled"),

    orderId: z.uuid(),
  }),

  z.object({
    status: z.literal("already_cancelled"),

    orderId: z.uuid(),
  }),

  z.object({
    status: z.enum([
      "invalid_request",
      "unauthorized",
      "session_not_found",
      "session_mismatch",
      "payment_not_cancellable",
      "session_not_expired",
      "expiration_not_confirmed",
      "invalid_order_state",
    ]),
  }),
]);

const replacementResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("registered"),

    originalAttemptId: z.uuid(),

    replacementAttemptId: z.uuid(),

    reused: z.boolean(),
  }),

  z.object({
    status: z.enum([
      "invalid_request",
      "unauthorized",
      "order_not_found",
      "order_not_recoverable",
      "expiration_not_confirmed",
    ]),
  }),
]);

// ============================================================
// 2. RECOVERY ERROR
// ============================================================

export class ExpiredCheckoutRecoveryError extends Error {
  constructor(code, message) {
    super(message);

    this.name = "ExpiredCheckoutRecoveryError";

    this.code = code;
  }
}

// ============================================================
// 3. CHECKOUT TOKEN HASH
// ============================================================

function hashCheckoutToken(checkoutToken) {
  return createHash("sha256").update(checkoutToken, "utf8").digest("hex");
}

// ============================================================
// 4. LOAD AUTHORITATIVE ORDER PAYMENT DETAILS
// ============================================================

async function getOrderPaymentDetails({ paymentDb, input }) {
  const params = new URLSearchParams({
    id: `eq.${input.orderId}`,

    select: "id,currency,total_price",

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/orders?${params}`);

  const parsed = z.array(orderPaymentSchema).length(1).safeParse(response);

  if (!parsed.success) {
    throw new ExpiredCheckoutRecoveryError(
      "ORDER_VERIFICATION_FAILED",

      "Invalid stored order payment details",
    );
  }

  const order = parsed.data[0];

  if (order.id !== input.orderId) {
    throw new ExpiredCheckoutRecoveryError(
      "ORDER_VERIFICATION_FAILED",

      "Stored order identity mismatch",
    );
  }

  let currency;

  let amount;

  try {
    currency = toStripeCurrency(order.currency);

    amount = toMinorUnits(order.total_price);
  } catch {
    throw new ExpiredCheckoutRecoveryError(
      "ORDER_VERIFICATION_FAILED",

      "Invalid stored order amount or currency",
    );
  }

  if (amount <= 0 || amount !== input.amount) {
    throw new ExpiredCheckoutRecoveryError(
      "ORDER_VERIFICATION_FAILED",

      "Stored order amount mismatch",
    );
  }

  return {
    currency,

    amount,
  };
}

// ============================================================
// 5. VERIFY STRIPE SESSION IDENTITY
// ============================================================

function verifySessionIdentity(session, input, payment) {
  return (
    session.id === input.sessionId &&
    session.object === "checkout.session" &&
    session.mode === "payment" &&
    session.livemode === false &&
    session.client_reference_id === input.orderId &&
    session.metadata?.orderId === input.orderId &&
    session.currency === payment.currency &&
    session.amount_total === payment.amount
  );
}

// ============================================================
// 6. VERIFY TERMINAL PAYMENT STATE
// ============================================================

function isSafelyExpiredSession(session) {
  return (
    session.status === "expired" &&
    session.payment_status === "unpaid" &&
    session.payment_intent === null &&
    session.url === null
  );
}

// ============================================================
// 7. VERIFY ORIGINAL ATTEMPT OWNERSHIP
// ============================================================

async function verifyAttemptOwnership({ paymentDb, input }) {
  const params = new URLSearchParams({
    cart_user_id: `eq.${input.cartUserId}`,

    attempt_id: `eq.${input.attemptId}`,

    order_id: `eq.${input.orderId}`,

    select: "cart_id",

    limit: "1",
  });

  const response = await paymentDb(
    `/rest/v1/checkout_order_attempts?${params}`,
  );

  const attempts = z
    .array(
      z.object({
        cart_id: z.uuid(),
      }),
    )
    .length(1)
    .safeParse(response);

  if (!attempts.success) {
    throw new ExpiredCheckoutRecoveryError(
      "RECOVERY_UNAUTHORIZED",

      "Invalid checkout attempt authorization",
    );
  }

  const cartId = attempts.data[0].cart_id;

  const cartParams = new URLSearchParams({
    id: `eq.${cartId}`,

    user_id: `eq.${input.cartUserId}`,

    select: "id",

    limit: "1",
  });

  const cartResponse = await paymentDb(`/rest/v1/carts?${cartParams}`);

  const carts = z
    .array(
      z.object({
        id: z.uuid(),
      }),
    )
    .length(1)
    .safeParse(cartResponse);

  if (!carts.success || carts.data[0].id !== cartId) {
    throw new ExpiredCheckoutRecoveryError(
      "RECOVERY_UNAUTHORIZED",

      "Invalid cart authorization",
    );
  }
}

// ============================================================
// 8. CANCEL ORIGINAL EXPIRED ORDER
// ============================================================

async function cancelExpiredOrder({ paymentDb, input, tokenHash }) {
  const databaseResult = await paymentDb(
    "/rest/v1/rpc/cancel_expired_checkout_order",

    {
      method: "POST",

      body: JSON.stringify({
        p_order_id: input.orderId,

        p_session_id: input.sessionId,

        p_checkout_token_hash: tokenHash,
      }),
    },
  );

  const result = cancellationResultSchema.safeParse(databaseResult);

  if (!result.success) {
    throw new ExpiredCheckoutRecoveryError(
      "INVALID_CANCELLATION_RESPONSE",

      "Invalid checkout cancellation response",
    );
  }

  const cancellation = result.data;

  if (
    cancellation.status === "cancelled" ||
    cancellation.status === "already_cancelled"
  ) {
    if (cancellation.orderId !== input.orderId) {
      throw new ExpiredCheckoutRecoveryError(
        "ORDER_VERIFICATION_FAILED",

        "Checkout cancellation order mismatch",
      );
    }

    return {
      status: "cancelled",

      alreadyCancelled: cancellation.status === "already_cancelled",
    };
  }

  if (
    cancellation.status === "expiration_not_confirmed" ||
    cancellation.status === "session_not_expired"
  ) {
    return {
      status: "awaiting_expiration_confirmation",
    };
  }

  throw new ExpiredCheckoutRecoveryError(
    "CANCELLATION_REJECTED",

    `Checkout cancellation rejected: ${cancellation.status}`,
  );
}

// ============================================================
// 9. REGISTER PERSISTENT REPLACEMENT ATTEMPT
// ============================================================

async function registerReplacementAttempt({ paymentDb, input, tokenHash }) {
  const databaseResult = await paymentDb(
    "/rest/v1/rpc/register_checkout_replacement",

    {
      method: "POST",

      body: JSON.stringify({
        p_cart_user_id: input.cartUserId,

        p_original_attempt_id: input.attemptId,

        p_checkout_token_hash: tokenHash,
      }),
    },
  );

  const result = replacementResultSchema.safeParse(databaseResult);

  if (!result.success) {
    throw new ExpiredCheckoutRecoveryError(
      "INVALID_REPLACEMENT_RESPONSE",

      "Invalid replacement attempt response",
    );
  }

  const replacement = result.data;

  if (replacement.status !== "registered") {
    throw new ExpiredCheckoutRecoveryError(
      "REPLACEMENT_REJECTED",

      `Checkout replacement rejected: ${replacement.status}`,
    );
  }

  if (
    replacement.originalAttemptId !== input.attemptId ||
    replacement.replacementAttemptId === input.attemptId
  ) {
    throw new ExpiredCheckoutRecoveryError(
      "REPLACEMENT_VERIFICATION_FAILED",

      "Invalid replacement attempt identity",
    );
  }

  return replacement;
}

// ============================================================
// 10. RECOVER EXPIRED CHECKOUT
// ============================================================

export async function recoverExpiredCheckout({
  stripe,
  paymentDb,
  orderId,
  attemptId,
  cartUserId,
  sessionId,
  checkoutToken,
  amount,
}) {
  // ----------------------------------------------------------
  // A. Validate recovery input
  // ----------------------------------------------------------

  const parsed = recoveryInputSchema.safeParse({
    orderId,

    attemptId,

    cartUserId,

    sessionId,

    checkoutToken,

    amount,
  });

  if (!parsed.success) {
    throw new ExpiredCheckoutRecoveryError(
      "INVALID_RECOVERY_REQUEST",

      "Invalid checkout recovery information",
    );
  }

  const input = {
    ...parsed.data,

    orderId: parsed.data.orderId.toLowerCase(),

    attemptId: parsed.data.attemptId.toLowerCase(),

    cartUserId: parsed.data.cartUserId.toLowerCase(),
  };

  // ----------------------------------------------------------
  // B. Verify original attempt and cart ownership
  // ----------------------------------------------------------

  await verifyAttemptOwnership({
    paymentDb,

    input,
  });

  // ----------------------------------------------------------
  // C. Load authoritative order currency and amount
  // ----------------------------------------------------------

  // All store orders must use EUR.
  //
  // The stored order remains authoritative for
  // the original payment amount.
  //
  // Never trust a client-supplied payment amount
  // without verifying it against the database.

  const payment = await getOrderPaymentDetails({
    paymentDb,

    input,
  });

  // ----------------------------------------------------------
  // D. Retrieve authoritative Stripe session
  // ----------------------------------------------------------

  const session = await stripe.checkout.sessions.retrieve(
    input.sessionId,

    {},

    {
      timeout: STRIPE_REQUEST_TIMEOUT_MS,

      maxNetworkRetries: 0,
    },
  );

  // ----------------------------------------------------------
  // E. Verify session belongs to the original order
  // ----------------------------------------------------------

  if (!verifySessionIdentity(session, input, payment)) {
    throw new ExpiredCheckoutRecoveryError(
      "SESSION_VERIFICATION_FAILED",

      "Stripe session verification failed",
    );
  }

  // ----------------------------------------------------------
  // F. Protect paid or potentially payable sessions
  // ----------------------------------------------------------

  if (!isSafelyExpiredSession(session)) {
    return {
      status: "not_recoverable",

      orderId: input.orderId,
    };
  }

  // ----------------------------------------------------------
  // G. Hash checkout authorization
  // ----------------------------------------------------------

  const tokenHash = hashCheckoutToken(input.checkoutToken);

  // ----------------------------------------------------------
  // H. Atomically cancel original expired order
  // ----------------------------------------------------------

  const cancellation = await cancelExpiredOrder({
    paymentDb,

    input,

    tokenHash,
  });

  if (cancellation.status === "awaiting_expiration_confirmation") {
    return {
      status: "awaiting_expiration_confirmation",

      orderId: input.orderId,
    };
  }

  // ----------------------------------------------------------
  // I. Register or reuse replacement attempt
  // ----------------------------------------------------------

  const replacement = await registerReplacementAttempt({
    paymentDb,

    input,

    tokenHash,
  });

  // ----------------------------------------------------------
  // J. Return verified replacement information
  // ----------------------------------------------------------

  return {
    status: "recovered",

    orderId: input.orderId,

    originalAttemptId: input.attemptId,

    replacementAttemptId: replacement.replacementAttemptId,

    alreadyCancelled: cancellation.alreadyCancelled,

    reusedReplacement: replacement.reused,
  };
}
