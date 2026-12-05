import { z } from "zod";

import {
  findStoredStripeSession,
  retrieveVerifiedStripeSession,
} from "./stripeCheckoutSessionService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const paymentIntentIdSchema = z
  .string()
  .max(255)
  .regex(/^pi_[a-zA-Z0-9]+$/);

const orderIdSchema = z.uuid();

const verificationResultSchema = z.object({
  status: z.string(),

  orderId: z.uuid().optional(),

  sessionId: z.string().optional(),

  paymentIntentId: paymentIntentIdSchema.optional(),
});

// ============================================================
// 2. SERVICE ERROR
// ============================================================

export class StripeFailureVerificationError extends Error {
  constructor(message, code, retryable = false) {
    super(message);

    this.name = "StripeFailureVerificationError";

    this.code = code;

    this.retryable = retryable;
  }
}

// ============================================================
// 3. VALIDATE VERIFICATION REQUEST
// ============================================================

function validateVerificationRequest({ orderId, amount, currency }) {
  if (
    !orderIdSchema.safeParse(orderId).success ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    currency !== "eur"
  ) {
    throw new StripeFailureVerificationError(
      "Invalid payment failure verification request",
      "INVALID_VERIFICATION_REQUEST",
    );
  }
}

// ============================================================
// 4. EXTRACT ASSOCIATED PAYMENT INTENT
// ============================================================

function extractPaymentIntentId(session) {
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id;

  const parsed = paymentIntentIdSchema.safeParse(paymentIntentId);

  if (!parsed.success) {
    throw new StripeFailureVerificationError(
      "Associated Stripe PaymentIntent could not be verified",
      "PAYMENT_INTENT_UNRESOLVED",
      true,
    );
  }

  return parsed.data;
}

// ============================================================
// 5. RETRIEVE AUTHORITATIVE PAYMENT INTENT
// ============================================================

async function retrievePaymentIntent({ stripe, paymentIntentId }) {
  const paymentIntent = await stripe.paymentIntents.retrieve(
    paymentIntentId,
    {},
    {
      timeout: STRIPE_REQUEST_TIMEOUT_MS,

      maxNetworkRetries: 0,
    },
  );

  if (
    !paymentIntent ||
    paymentIntent.object !== "payment_intent" ||
    paymentIntent.id !== paymentIntentId ||
    paymentIntent.livemode !== false
  ) {
    throw new StripeFailureVerificationError(
      "Stripe PaymentIntent identity verification failed",
      "PAYMENT_INTENT_VERIFICATION_FAILED",
    );
  }

  return paymentIntent;
}

// ============================================================
// 6. VERIFY PAYMENT INTENT FINANCIAL INFORMATION
// ============================================================

function assertMatchingPaymentIntent({ paymentIntent, amount, currency }) {
  if (paymentIntent.currency !== currency || paymentIntent.amount !== amount) {
    throw new StripeFailureVerificationError(
      "Stripe PaymentIntent amount or currency mismatch",
      "PAYMENT_INTENT_AMOUNT_MISMATCH",
    );
  }

  if (
    !Number.isSafeInteger(paymentIntent.amount_received) ||
    paymentIntent.amount_received < 0 ||
    paymentIntent.amount_received > amount
  ) {
    throw new StripeFailureVerificationError(
      "Invalid Stripe received payment amount",
      "INVALID_RECEIVED_AMOUNT",
    );
  }
}

// ============================================================
// 7. PERSIST VERIFIED TERMINAL FAILURE
// ============================================================
//
// Migration 025_19:
//
// Only persist evidence after directly verifying the
// Stripe Checkout Session and associated PaymentIntent.
//
// The database independently verifies the local order,
// session identity, amount, currency and payment state.
//
// ============================================================

async function recordVerifiedFailure({
  paymentDb,
  orderId,
  session,
  paymentIntent,
}) {
  const response = await paymentDb(
    "/rest/v1/rpc/record_verified_stripe_failure",
    {
      method: "POST",

      body: JSON.stringify({
        p_order_id: orderId,

        p_session_id: session.id,

        p_payment_intent_id: paymentIntent.id,

        p_livemode: paymentIntent.livemode,

        p_session_status: session.status,

        p_session_payment_status: session.payment_status,

        p_payment_intent_status: paymentIntent.status,

        p_amount_total: session.amount_total,

        p_amount_received: paymentIntent.amount_received,

        p_currency: session.currency,
      }),
    },
  );

  const parsed = verificationResultSchema.safeParse(response);

  if (!parsed.success) {
    throw new StripeFailureVerificationError(
      "Invalid database failure verification response",
      "INVALID_VERIFICATION_RESPONSE",
    );
  }

  const result = parsed.data;

  if (result.status === "verified" || result.status === "already_verified") {
    if (
      result.orderId !== orderId ||
      result.sessionId !== session.id ||
      result.paymentIntentId !== paymentIntent.id
    ) {
      throw new StripeFailureVerificationError(
        "Failure verification identity mismatch",
        "VERIFICATION_IDENTITY_MISMATCH",
      );
    }
  }

  return result;
}

// ============================================================
// 8. CREATE STRIPE FAILURE VERIFICATION SERVICE
// ============================================================

export function createStripeFailureVerificationService({ stripe, paymentDb }) {
  if (
    typeof stripe?.checkout?.sessions?.retrieve !== "function" ||
    typeof stripe?.paymentIntents?.retrieve !== "function"
  ) {
    throw new TypeError("Stripe Checkout and PaymentIntent client is required");
  }

  if (typeof paymentDb !== "function") {
    throw new TypeError("Payment database helper is required");
  }

  // ==========================================================
  // 8.1 VERIFY TERMINAL PAYMENT FAILURE
  // ==========================================================

  async function verifyPaymentFailure({
    orderId,
    sessionId,
    amount,
    currency,
  }) {
    // --------------------------------------------------------
    // A. Validate authoritative order information
    // --------------------------------------------------------

    validateVerificationRequest({
      orderId,

      amount,

      currency,
    });

    // --------------------------------------------------------
    // B. Retrieve registered Stripe session
    // --------------------------------------------------------

    const storedSession = await findStoredStripeSession(paymentDb, orderId);

    if (!storedSession || storedSession.session_id !== sessionId) {
      throw new StripeFailureVerificationError(
        "Registered Stripe session could not be verified",
        "SESSION_OWNERSHIP_MISMATCH",
      );
    }

    // --------------------------------------------------------
    // C. Retrieve and verify authoritative Stripe session
    // --------------------------------------------------------

    const session = await retrieveVerifiedStripeSession({
      stripe,

      storedSession,

      orderId,

      amount,

      currency,
    });

    // --------------------------------------------------------
    // D. Protect successful payments
    // --------------------------------------------------------

    if (session.payment_status === "paid") {
      return {
        status: "payment_succeeded",

        orderId,

        sessionId: session.id,
      };
    }

    // --------------------------------------------------------
    // E. Require completed unpaid checkout
    // --------------------------------------------------------

    if (session.status !== "complete" || session.payment_status !== "unpaid") {
      return {
        status: "not_applicable",

        orderId,

        sessionId: session.id,
      };
    }

    // --------------------------------------------------------
    // F. Extract associated PaymentIntent
    // --------------------------------------------------------

    const paymentIntentId = extractPaymentIntentId(session);

    // --------------------------------------------------------
    // G. Retrieve authoritative PaymentIntent
    // --------------------------------------------------------

    const paymentIntent = await retrievePaymentIntent({
      stripe,

      paymentIntentId,
    });

    // --------------------------------------------------------
    // H. Verify PaymentIntent amount and currency
    // --------------------------------------------------------

    assertMatchingPaymentIntent({
      paymentIntent,

      amount,

      currency,
    });

    // --------------------------------------------------------
    // I. Protect successful or partially received payments
    // --------------------------------------------------------

    if (paymentIntent.status === "succeeded") {
      return {
        status: "payment_succeeded",

        orderId,

        sessionId: session.id,

        paymentIntentId,
      };
    }

    if (paymentIntent.amount_received !== 0) {
      return {
        status: "payment_unresolved",

        orderId,

        sessionId: session.id,

        paymentIntentId,
      };
    }

    // --------------------------------------------------------
    // J. Protect payments still processing
    // --------------------------------------------------------

    if (
      paymentIntent.status === "processing" ||
      paymentIntent.status === "requires_capture"
    ) {
      return {
        status: "processing",

        orderId,

        sessionId: session.id,

        paymentIntentId,
      };
    }

    // --------------------------------------------------------
    // K. Require terminal canceled PaymentIntent
    // --------------------------------------------------------
    //
    // requires_payment_method is not sufficient.
    // requires_action is not sufficient.
    // requires_confirmation is not sufficient.
    //
    // Never authorize replacement while the original
    // PaymentIntent could still complete successfully.
    //
    // --------------------------------------------------------

    if (paymentIntent.status !== "canceled") {
      return {
        status: "failure_not_confirmed",

        orderId,

        sessionId: session.id,

        paymentIntentId,
      };
    }

    // --------------------------------------------------------
    // L. Revalidate Checkout Session after intent retrieval
    // --------------------------------------------------------

    const currentSession = await retrieveVerifiedStripeSession({
      stripe,

      storedSession,

      orderId,

      amount,

      currency,
    });

    if (currentSession.payment_status === "paid") {
      return {
        status: "payment_succeeded",

        orderId,

        sessionId: currentSession.id,

        paymentIntentId,
      };
    }

    if (
      currentSession.status !== "complete" ||
      currentSession.payment_status !== "unpaid" ||
      extractPaymentIntentId(currentSession) !== paymentIntentId
    ) {
      return {
        status: "payment_unresolved",

        orderId,

        sessionId: currentSession.id,

        paymentIntentId,
      };
    }

    // --------------------------------------------------------
    // M. Persist verified terminal failure
    // --------------------------------------------------------

    const verification = await recordVerifiedFailure({
      paymentDb,

      orderId,

      session: currentSession,

      paymentIntent,
    });

    // --------------------------------------------------------
    // N. Return verified failure
    // --------------------------------------------------------

    if (
      verification.status === "verified" ||
      verification.status === "already_verified"
    ) {
      return {
        status: "verified_failure",

        orderId,

        sessionId: currentSession.id,

        paymentIntentId,

        reused: verification.status === "already_verified",
      };
    }

    // --------------------------------------------------------
    // O. Protect concurrent order state changes
    // --------------------------------------------------------

    if (
      verification.status === "order_not_recoverable" ||
      verification.status === "session_not_recoverable" ||
      verification.status === "failure_not_confirmed"
    ) {
      return {
        status: "payment_unresolved",

        orderId,

        sessionId: currentSession.id,

        paymentIntentId,
      };
    }

    // --------------------------------------------------------
    // P. Reject inconsistent database state
    // --------------------------------------------------------

    throw new StripeFailureVerificationError(
      "Database rejected Stripe failure verification",
      "FAILURE_VERIFICATION_REJECTED",
    );
  }

  return {
    verifyPaymentFailure,
  };
}
