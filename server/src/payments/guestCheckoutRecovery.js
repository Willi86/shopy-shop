import { z } from "zod";

import {
  createStripeExpirationService,
  StripeExpirationError,
} from "./stripeExpirationService.js";

import { findStoredStripeSession } from "./stripeCheckoutSessionService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const inputSchema = z.strictObject({
  attemptId: z.uuid(),
  cartUserId: z.uuid(),
  customerId: z.uuid(),
  orderId: z.uuid(),

  checkoutTokenHash: z.string().regex(/^[a-f0-9]{64}$/),

  checkoutTokenExpiresAt: z.string().nullable(),
});

const registrationSchema = z.strictObject({
  status: z.literal("registered"),
  originalAttemptId: z.uuid(),
  replacementAttemptId: z.uuid(),
  reused: z.boolean(),
});

// ============================================================
// 2. RESTRICTED RESPONSES
// ============================================================

function unauthorized() {
  return {
    status: "unauthorized",
  };
}

function pending() {
  return {
    status: "processing",
  };
}

function unavailable() {
  return {
    status: "unavailable",
  };
}

// ============================================================
// 3. REGISTER CUSTOMER-BOUND REPLACEMENT
// ============================================================

async function registerReplacement({
  paymentDb,
  attemptId,
  cartUserId,
  customerId,
  checkoutTokenHash,
}) {
  const result = await paymentDb(
    "/rest/v1/rpc/register_guest_checkout_replacement",
    {
      method: "POST",

      body: JSON.stringify({
        p_cart_user_id: cartUserId,
        p_original_attempt_id: attemptId,
        p_checkout_token_hash: checkoutTokenHash,
        p_target_customer_id: customerId,
      }),
    },
  );

  if (result?.status === "unauthorized") {
    return unauthorized();
  }

  if (result?.status === "expiration_not_confirmed") {
    return pending();
  }

  if (result?.status === "order_not_recoverable") {
    return unavailable();
  }

  const parsed = registrationSchema.safeParse(result);

  if (!parsed.success) {
    return unavailable();
  }

  const registration = parsed.data;

  if (
    registration.originalAttemptId !== attemptId ||
    registration.replacementAttemptId === attemptId
  ) {
    return unavailable();
  }

  return {
    status: "guest_replaced",

    originalAttemptId: registration.originalAttemptId,

    replacementAttemptId: registration.replacementAttemptId,
  };
}

// ============================================================
// 4. PUBLIC GUEST CHECKOUT RECOVERY
// ============================================================
//
// The calling route must independently verify:
//
// - Authenticated customer identity.
// - Original checkout attempt ownership.
// - Current cart ownership.
// - Original order is a guest order.
// - Reproduced checkout token hash.
//
// This service never returns original payment credentials.
//
// ============================================================

export async function recoverGuestCheckout({ stripe, paymentDb, input }) {
  const parsed = inputSchema.safeParse(input);

  if (!parsed.success) {
    return unauthorized();
  }

  const {
    attemptId,
    cartUserId,
    customerId,
    orderId,
    checkoutTokenHash,
    checkoutTokenExpiresAt,
  } = parsed.data;

  const registrationInput = {
    paymentDb,
    attemptId,
    cartUserId,
    customerId,
    checkoutTokenHash,
  };

  // ==========================================================
  // A. CHECK EXISTING VERIFIED EXPIRATION
  // ==========================================================
  //
  // The database independently validates ownership,
  // cancellation, payment state and expiration evidence.
  //
  // Repeated recovery requests reuse the same replacement.
  //
  // ==========================================================

  const existing = await registerReplacement(registrationInput);

  if (
    existing.status === "guest_replaced" ||
    existing.status === "unauthorized"
  ) {
    return existing;
  }

  // ==========================================================
  // B. REQUIRE UNEXPIRED ORIGINAL AUTHORIZATION
  // ==========================================================
  //
  // Expired authorization may recover a conclusively
  // cancelled checkout, but must not initiate expiration
  // of an active Stripe session.
  //
  // ==========================================================

  const expiresAt = Date.parse(checkoutTokenExpiresAt ?? "");

  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return unauthorized();
  }

  // ==========================================================
  // C. LOAD EXISTING STRIPE SESSION
  // ==========================================================

  const storedSession = await findStoredStripeSession(paymentDb, orderId);

  if (!storedSession) {
    // Do not recreate the original guest payment session.
    // Missing or unresolved reservations remain blocked.

    return pending();
  }

  if (storedSession.order_id !== orderId) {
    return unauthorized();
  }

  // ==========================================================
  // D. VERIFY AND EXPIRE ORIGINAL SESSION
  // ==========================================================

  const expirationService = createStripeExpirationService({
    stripe,
    paymentDb,
  });

  let expiration;

  try {
    expiration = await expirationService.reconcileExpiration({
      orderId,

      sessionId: storedSession.session_id,

      expireOpenSession: true,
    });
  } catch (error) {
    if (error instanceof StripeExpirationError && error.retryable) {
      return pending();
    }

    throw error;
  }

  // ==========================================================
  // E. VERIFY RESULT IDENTITY
  // ==========================================================

  if (
    expiration.orderId !== orderId ||
    expiration.sessionId !== storedSession.session_id
  ) {
    return unavailable();
  }

  // ==========================================================
  // F. PROTECT UNRESOLVED AND COMPLETED PAYMENTS
  // ==========================================================

  switch (expiration.status) {
    case "expired":
      break;

    case "open":
    case "processing":
      return pending();

    case "paid":
    case "refunded":
    case "partially_refunded":
      return unavailable();

    default:
      return unavailable();
  }

  // ==========================================================
  // G. REGISTER AUTHENTICATED REPLACEMENT
  // ==========================================================
  //
  // The RPC revalidates all persistent payment conditions
  // inside its database transaction.
  //
  // ==========================================================

  return registerReplacement(registrationInput);
}
