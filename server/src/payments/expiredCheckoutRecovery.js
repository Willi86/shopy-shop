import { createHash, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import {
  currencySchema,
  moneySchema,
  toMinorUnits,
} from "../commerce/commerceService.js";

import {
  createStripeExpirationService,
  StripeExpirationError,
} from "./stripeExpirationService.js";

import { createPaymentReconciliationService } from "./paymentReconciliationService.js";

// ============================================================
// 1. VALIDATION
// ============================================================

const recoveryInputSchema = z.strictObject({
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

const orderSchema = z.object({
  id: z.uuid(),

  currency: currencySchema,

  total_price: moneySchema.refine((value) => value > 0),

  checkout_token_hash: z.string().regex(/^[a-f0-9]{64}$/),
});

const attemptSchema = z.object({
  cart_id: z.uuid(),
});

const cartSchema = z.object({
  id: z.uuid(),
});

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
  constructor(code, message, retryable = false) {
    super(message);

    this.name = "ExpiredCheckoutRecoveryError";

    this.code = code;

    this.retryable = retryable;
  }
}

// ============================================================
// 3. CHECKOUT TOKEN SECURITY
// ============================================================

function hashCheckoutToken(checkoutToken) {
  return createHash("sha256").update(checkoutToken, "utf8").digest("hex");
}

function hashesMatch(first, second) {
  if (!/^[a-f0-9]{64}$/.test(first) || !/^[a-f0-9]{64}$/.test(second)) {
    return false;
  }

  return timingSafeEqual(
    Buffer.from(first, "hex"),

    Buffer.from(second, "hex"),
  );
}

// ============================================================
// 4. DATABASE LOOKUP HELPER
// ============================================================

async function findRecord({ paymentDb, table, filters, fields, schema }) {
  const params = new URLSearchParams({
    ...filters,

    select: fields.join(","),

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/${table}?${params}`);

  const records = z.array(schema).max(1).parse(response);

  return records[0] ?? null;
}

// ============================================================
// 5. VERIFY ATTEMPT AND CART OWNERSHIP
// ============================================================

async function verifyAttemptOwnership({ paymentDb, input }) {
  const attempt = await findRecord({
    paymentDb,

    table: "checkout_order_attempts",

    filters: {
      cart_user_id: `eq.${input.cartUserId}`,

      attempt_id: `eq.${input.attemptId}`,

      order_id: `eq.${input.orderId}`,
    },

    fields: ["cart_id"],

    schema: attemptSchema,
  });

  if (!attempt) {
    throw new ExpiredCheckoutRecoveryError(
      "RECOVERY_UNAUTHORIZED",

      "Invalid checkout attempt authorization",
    );
  }

  const cart = await findRecord({
    paymentDb,

    table: "carts",

    filters: {
      id: `eq.${attempt.cart_id}`,

      user_id: `eq.${input.cartUserId}`,
    },

    fields: ["id"],

    schema: cartSchema,
  });

  if (!cart || cart.id !== attempt.cart_id) {
    throw new ExpiredCheckoutRecoveryError(
      "RECOVERY_UNAUTHORIZED",

      "Invalid cart authorization",
    );
  }
}

// ============================================================
// 6. VERIFY ORIGINAL ORDER AUTHORIZATION
// ============================================================

async function verifyOrderAuthorization({ paymentDb, input, tokenHash }) {
  const order = await findRecord({
    paymentDb,

    table: "orders",

    filters: {
      id: `eq.${input.orderId}`,
    },

    fields: ["id", "currency", "total_price", "checkout_token_hash"],

    schema: orderSchema,
  });

  if (!order || order.id !== input.orderId) {
    throw new ExpiredCheckoutRecoveryError(
      "RECOVERY_UNAUTHORIZED",

      "Invalid order authorization",
    );
  }

  if (
    !hashesMatch(
      order.checkout_token_hash,

      tokenHash,
    )
  ) {
    throw new ExpiredCheckoutRecoveryError(
      "RECOVERY_UNAUTHORIZED",

      "Invalid checkout token",
    );
  }

  let amount;

  try {
    amount = toMinorUnits(order.total_price);
  } catch {
    throw new ExpiredCheckoutRecoveryError(
      "ORDER_VERIFICATION_FAILED",

      "Invalid stored order amount",
    );
  }

  if (amount <= 0 || amount !== input.amount) {
    throw new ExpiredCheckoutRecoveryError(
      "ORDER_VERIFICATION_FAILED",

      "Stored order amount mismatch",
    );
  }
}

// ============================================================
// 7. REGISTER PERSISTENT REPLACEMENT
// ============================================================

async function registerReplacementAttempt({ paymentDb, input, tokenHash }) {
  const response = await paymentDb(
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

  const parsed = replacementResultSchema.safeParse(response);

  if (!parsed.success) {
    throw new ExpiredCheckoutRecoveryError(
      "INVALID_REPLACEMENT_RESPONSE",

      "Invalid replacement attempt response",

      true,
    );
  }

  const replacement = parsed.data;

  if (replacement.status === "unauthorized") {
    throw new ExpiredCheckoutRecoveryError(
      "RECOVERY_UNAUTHORIZED",

      "Checkout replacement is unauthorized",
    );
  }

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
// 8. RECOVER PREVIOUS CHECKOUT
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
  // A. Validate input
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

  const tokenHash = hashCheckoutToken(input.checkoutToken);

  // ----------------------------------------------------------
  // B. Verify ownership before modifying Stripe
  // ----------------------------------------------------------

  await verifyAttemptOwnership({
    paymentDb,

    input,
  });

  await verifyOrderAuthorization({
    paymentDb,

    input,

    tokenHash,
  });

  // ----------------------------------------------------------
  // C. Initialize shared payment services
  // ----------------------------------------------------------

  const expirationService = createStripeExpirationService({
    stripe,

    paymentDb,
  });

  const reconciliationService = createPaymentReconciliationService({
    stripe,

    paymentDb,
  });

  // ----------------------------------------------------------
  // D. Resolve previous Stripe session
  // ----------------------------------------------------------

  let expiration;

  try {
    expiration = await expirationService.reconcileExpiration({
      orderId: input.orderId,

      sessionId: input.sessionId,

      expireOpenSession: true,
    });
  } catch (error) {
    if (error instanceof StripeExpirationError) {
      if (error.retryable) {
        return {
          status: "awaiting_expiration_confirmation",

          orderId: input.orderId,
        };
      }

      throw new ExpiredCheckoutRecoveryError(
        "SESSION_VERIFICATION_FAILED",

        "Previous payment session could not be verified",
      );
    }

    throw error;
  }

  if (
    expiration.orderId !== input.orderId ||
    expiration.sessionId !== input.sessionId
  ) {
    throw new ExpiredCheckoutRecoveryError(
      "SESSION_VERIFICATION_FAILED",

      "Unexpected expiration response identity",
    );
  }

  // ----------------------------------------------------------
  // E. Protect successful payments
  // ----------------------------------------------------------

  if (expiration.status === "paid") {
    const payment = await reconciliationService.reconcilePayment({
      orderId: input.orderId,

      sessionId: input.sessionId,
    });

    // Never register a replacement for a paid order.

    return {
      status: "not_recoverable",

      orderId: input.orderId,

      paymentStatus: payment.status,
    };
  }

  if (
    expiration.status === "refunded" ||
    expiration.status === "partially_refunded"
  ) {
    return {
      status: "not_recoverable",

      orderId: input.orderId,

      paymentStatus: expiration.status,
    };
  }

  // ----------------------------------------------------------
  // F. Protect unresolved payments
  // ----------------------------------------------------------

  if (expiration.status === "processing" || expiration.status === "open") {
    return {
      status: "awaiting_expiration_confirmation",

      orderId: input.orderId,
    };
  }

  if (expiration.status !== "expired") {
    return {
      status: "not_recoverable",

      orderId: input.orderId,
    };
  }

  // ----------------------------------------------------------
  // G. Register one safe replacement
  // ----------------------------------------------------------

  // The expiration service has already recorded
  // terminal expiration and cancelled the original
  // unpaid order in one database transaction.
  //
  // The replacement RPC independently verifies
  // ownership, cancellation and expiration evidence.

  const replacement = await registerReplacementAttempt({
    paymentDb,

    input,

    tokenHash,
  });

  // ----------------------------------------------------------
  // H. Preserve the existing recovery response contract
  // ----------------------------------------------------------

  return {
    status: "recovered",

    orderId: input.orderId,

    originalAttemptId: input.attemptId,

    replacementAttemptId: replacement.replacementAttemptId,

    alreadyCancelled: expiration.alreadyCancelled === true,

    reusedReplacement: replacement.reused,
  };
}
