import { z } from "zod";

// ============================================================
// SURURHOME
// Safe stale checkout recovery
// Migration 025_23
// ============================================================

// ============================================================
// 1. VALIDATION SCHEMAS
// ============================================================

const requestSchema = z.strictObject({
  cartUserId: z.uuid(),

  attemptId: z.uuid(),

  checkoutTokenHash: z.string().regex(/^[a-f0-9]{64}$/),
});

const registeredSchema = z.strictObject({
  status: z.literal("registered"),

  originalAttemptId: z.uuid(),

  replacementAttemptId: z.uuid(),

  reused: z.boolean(),
});

const rejectedSchema = z.strictObject({
  status: z.enum([
    "invalid_request",
    "unauthorized",
    "order_not_recoverable",
    "expiration_not_confirmed",
  ]),
});

const responseSchema = z.discriminatedUnion("status", [
  registeredSchema,
  rejectedSchema,
]);

// ============================================================
// 2. STRUCTURED RECOVERY ERROR
// ============================================================

export class StaleCheckoutRecoveryError extends Error {
  constructor(message, code, retryable = false) {
    super(message);

    this.name = "StaleCheckoutRecoveryError";

    this.code = code;

    this.retryable = retryable;
  }
}

// ============================================================
// 3. REGISTER SAFE STALE CHECKOUT REPLACEMENT
// ============================================================
//
// This operation must only be called after:
//
// 1. Authenticating the cart user.
// 2. Verifying ownership of the original cart.
// 3. Loading the original checkout attempt.
// 4. Reproducing its server-generated token hash.
// 5. Restricting the permitted customer transition.
//
// Migration 025_23 independently verifies:
//
// - Original cart ownership.
// - Original checkout token hash.
// - Cancelled order status.
// - Pending payment status.
// - No inventory deduction.
// - No successful payment timestamp.
// - Expired Stripe session.
// - Authoritative expiration evidence.
//
// This service never grants access to the original order.
//
// ============================================================

export async function registerStaleCheckoutReplacement({
  paymentDb,
  cartUserId,
  attemptId,
  checkoutTokenHash,
}) {
  // ----------------------------------------------------------
  // A. Validate trusted database dependency
  // ----------------------------------------------------------

  if (typeof paymentDb !== "function") {
    throw new StaleCheckoutRecoveryError(
      "Invalid stale checkout database dependency",
      "STALE_RECOVERY_CONFIGURATION_ERROR",
    );
  }

  // ----------------------------------------------------------
  // B. Validate recovery parameters
  // ----------------------------------------------------------

  const request = requestSchema.safeParse({
    cartUserId,

    attemptId,

    checkoutTokenHash,
  });

  if (!request.success) {
    throw new StaleCheckoutRecoveryError(
      "Invalid stale checkout recovery parameters",
      "INVALID_STALE_RECOVERY_REQUEST",
    );
  }

  const normalizedCartUserId = request.data.cartUserId.toLowerCase();

  const normalizedAttemptId = request.data.attemptId.toLowerCase();

  // ----------------------------------------------------------
  // C. Execute atomic database operation
  // ----------------------------------------------------------

  let result;

  try {
    result = await paymentDb(
      "/rest/v1/rpc/register_stale_checkout_replacement",
      {
        method: "POST",

        body: JSON.stringify({
          p_cart_user_id: normalizedCartUserId,

          p_original_attempt_id: normalizedAttemptId,

          p_checkout_token_hash: request.data.checkoutTokenHash,
        }),
      },
    );
  } catch {
    // The database may have registered the replacement
    // before the response was interrupted.
    //
    // Repeating the operation is safe because the
    // replacement identifier is persistent and idempotent.

    throw new StaleCheckoutRecoveryError(
      "Stale checkout replacement could not be verified",
      "STALE_RECOVERY_DATABASE_UNAVAILABLE",
      true,
    );
  }

  // ----------------------------------------------------------
  // D. Validate authoritative database response
  // ----------------------------------------------------------

  const response = responseSchema.safeParse(result);

  if (!response.success) {
    throw new StaleCheckoutRecoveryError(
      "Invalid stale checkout replacement response",
      "INVALID_STALE_RECOVERY_RESPONSE",
    );
  }

  const replacement = response.data;

  // ----------------------------------------------------------
  // E. Handle rejected recovery
  // ----------------------------------------------------------

  switch (replacement.status) {
    case "unauthorized":
      return {
        status: "unauthorized",
      };

    case "order_not_recoverable":

    case "expiration_not_confirmed":
      return {
        status: "not_recoverable",
      };

    case "invalid_request":
      throw new StaleCheckoutRecoveryError(
        "Database rejected stale recovery parameters",
        "INVALID_STALE_RECOVERY_REQUEST",
      );

    case "registered":
      break;

    default:
      throw new StaleCheckoutRecoveryError(
        "Unexpected stale checkout recovery status",
        "INVALID_STALE_RECOVERY_RESPONSE",
      );
  }

  // ----------------------------------------------------------
  // F. Verify replacement identity
  // ----------------------------------------------------------

  const originalAttemptId = replacement.originalAttemptId.toLowerCase();

  const replacementAttemptId = replacement.replacementAttemptId.toLowerCase();

  if (
    originalAttemptId !== normalizedAttemptId ||
    replacementAttemptId === normalizedAttemptId
  ) {
    throw new StaleCheckoutRecoveryError(
      "Stale checkout replacement identity mismatch",
      "STALE_RECOVERY_IDENTITY_MISMATCH",
    );
  }

  // ----------------------------------------------------------
  // G. Return restricted replacement result
  // ----------------------------------------------------------
  //
  // Never expose:
  //
  // - Original order ID.
  // - Checkout authorization token.
  // - Checkout token hash.
  // - Stripe session ID.
  // - Original customer information.
  //
  // ----------------------------------------------------------

  return {
    status: "stale_replaced",

    originalAttemptId,

    replacementAttemptId,
  };
}
