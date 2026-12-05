import { z } from "zod";

// ============================================================
// SURURHOME
// Checkout attempt retirement service
// ============================================================

// ============================================================
// 1. VALIDATION SCHEMAS
// ============================================================

const uuidSchema = z.string().uuid();

const retirementInputSchema = z.object({
  cartUserId: uuidSchema,
  attemptId: uuidSchema,
});

const retirementResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("retired"),
    originalAttemptId: uuidSchema,
    replacementAttemptId: uuidSchema,
    reused: z.boolean(),
  }),

  z.object({
    status: z.literal("order_exists"),
    originalAttemptId: uuidSchema,
    orderId: uuidSchema,
  }),

  z.object({
    status: z.literal("unauthorized"),
  }),

  z.object({
    status: z.literal("invalid_request"),
  }),
]);

// ============================================================
// 2. STRUCTURED SERVICE ERROR
// ============================================================

export class CheckoutAttemptRetirementError extends Error {
  constructor(code, message, retryable = false) {
    super(message);

    this.name = "CheckoutAttemptRetirementError";

    this.code = code;

    this.retryable = retryable;
  }
}

// ============================================================
// 3. RETIRE UNCREATED CHECKOUT ATTEMPT
// ============================================================
//
// This service never creates an order.
//
// This service never creates a Stripe session.
//
// The database is responsible for serializing retirement
// against concurrent order creation.
//
// The cart user ID must originate from authenticated
// server-side cart authorization.
//
// ============================================================

export async function retireUncreatedCheckoutAttempt({
  paymentDb,
  cartUserId,
  attemptId,
}) {
  // ----------------------------------------------------------
  // A. Validate database dependency
  // ----------------------------------------------------------

  if (typeof paymentDb !== "function") {
    throw new CheckoutAttemptRetirementError(
      "RETIREMENT_CONFIGURATION_INVALID",
      "Checkout retirement database dependency is invalid",
    );
  }

  // ----------------------------------------------------------
  // B. Validate authenticated request
  // ----------------------------------------------------------

  const input = retirementInputSchema.safeParse({
    cartUserId,
    attemptId,
  });

  if (!input.success) {
    throw new CheckoutAttemptRetirementError(
      "INVALID_RETIREMENT_REQUEST",
      "Invalid checkout retirement request",
    );
  }

  const normalizedCartUserId = input.data.cartUserId.toLowerCase();

  const normalizedAttemptId = input.data.attemptId.toLowerCase();

  // ----------------------------------------------------------
  // C. Execute secure database retirement RPC
  // ----------------------------------------------------------

  let result;

  try {
    result = await paymentDb("/rest/v1/rpc/retire_uncreated_checkout_attempt", {
      method: "POST",

      body: JSON.stringify({
        p_cart_user_id: normalizedCartUserId,

        p_original_attempt_id: normalizedAttemptId,
      }),
    });
  } catch {
    // The database transaction may already have completed.
    //
    // Retrying the same original attempt is safe because
    // the RPC returns the existing registered replacement.

    throw new CheckoutAttemptRetirementError(
      "RETIREMENT_DATABASE_UNAVAILABLE",
      "Checkout retirement could not be confirmed",
      true,
    );
  }

  // ----------------------------------------------------------
  // D. Validate database response
  // ----------------------------------------------------------

  const parsed = retirementResponseSchema.safeParse(result);

  if (!parsed.success) {
    throw new CheckoutAttemptRetirementError(
      "INVALID_RETIREMENT_RESPONSE",
      "Invalid checkout retirement database response",
    );
  }

  const retirement = parsed.data;

  // ----------------------------------------------------------
  // E. Handle authorization failure
  // ----------------------------------------------------------

  if (retirement.status === "unauthorized") {
    return {
      status: "unauthorized",
    };
  }

  // ----------------------------------------------------------
  // F. Handle invalid database request
  // ----------------------------------------------------------

  if (retirement.status === "invalid_request") {
    throw new CheckoutAttemptRetirementError(
      "RETIREMENT_REQUEST_REJECTED",
      "Checkout retirement request was rejected",
    );
  }

  // ----------------------------------------------------------
  // G. Verify original checkout attempt identity
  // ----------------------------------------------------------

  if (retirement.originalAttemptId.toLowerCase() !== normalizedAttemptId) {
    throw new CheckoutAttemptRetirementError(
      "RETIREMENT_ATTEMPT_MISMATCH",
      "Checkout retirement attempt identity mismatch",
    );
  }

  // ----------------------------------------------------------
  // H. Existing order discovered
  // ----------------------------------------------------------
  //
  // Order creation may have completed before retirement
  // acquired the database transaction lock.
  //
  // The caller must continue normal order recovery.
  //
  // Never create a replacement in this branch.
  //
  // ----------------------------------------------------------

  if (retirement.status === "order_exists") {
    return {
      status: "order_exists",

      originalAttemptId: normalizedAttemptId,

      orderId: retirement.orderId.toLowerCase(),
    };
  }

  // ----------------------------------------------------------
  // I. Verify registered replacement
  // ----------------------------------------------------------

  const replacementAttemptId = retirement.replacementAttemptId.toLowerCase();

  if (replacementAttemptId === normalizedAttemptId) {
    throw new CheckoutAttemptRetirementError(
      "INVALID_RETIREMENT_REPLACEMENT",
      "Retirement replacement matches original attempt",
    );
  }

  // ----------------------------------------------------------
  // J. Return persistent retirement result
  // ----------------------------------------------------------

  return {
    status: "retired",

    originalAttemptId: normalizedAttemptId,

    replacementAttemptId,

    reused: retirement.reused,
  };
}
