import { z } from "zod";

import {
  currencySchema,
  moneySchema,
  STORE_CURRENCY,
  toStripeCurrency,
  toMinorUnits,
} from "../commerce/commerceService.js";

import {
  createStripeExpirationService,
  StripeExpirationError,
} from "./stripeExpirationService.js";

import {
  createStripeFailureVerificationService,
  StripeFailureVerificationError,
} from "./stripeFailureVerificationService.js";

import { StripeCheckoutSessionError } from "./stripeCheckoutSessionService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const SUCCESSFUL_PAYMENT_STATUSES = new Set([
  "paid",
  "already_paid",
  "duplicate_event",
]);

const SUCCESSFUL_CART_STATUSES = new Set([
  "completed",
  "already_completed",
  "no_snapshot",
]);

const REFUNDED_STATUSES = new Set(["refunded", "partially_refunded"]);

const PAYMENT_EVENT_TYPES = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);

// ============================================================
// 2. VALIDATION
// ============================================================

const orderIdSchema = z.uuid();

const sessionIdSchema = z
  .string()
  .max(255)
  .regex(/^cs_test_[a-zA-Z0-9]+$/);

const eventIdSchema = z
  .string()
  .max(255)
  .regex(/^evt_[a-zA-Z0-9]+$/);

const orderSchema = z.object({
  id: orderIdSchema,

  currency: currencySchema,

  total_price: moneySchema.refine((value) => value > 0),

  payment_status: z.enum([
    "pending",
    "paid",
    "failed",
    "refunded",
    "partially_refunded",
  ]),

  order_status: z.enum(["active", "completed", "cancelled"]),

  stock_deducted: z.boolean(),

  paid_at: z.string().nullable(),
});

const storedSessionSchema = z.object({
  order_id: orderIdSchema,

  session_id: sessionIdSchema,

  status: z.enum(["open", "complete", "expired", "failed"]),
});

const stripeCurrency = toStripeCurrency(STORE_CURRENCY);

// ============================================================
// 3. SERVICE ERRORS
// ============================================================

export class PaymentReconciliationError extends Error {
  constructor(code, message, retryable = false) {
    super(message);

    this.name = "PaymentReconciliationError";

    this.code = code;

    this.retryable = retryable;
  }
}

function reconciliationError(code, message, retryable = false) {
  return new PaymentReconciliationError(code, message, retryable);
}

// ============================================================
// 4. DATABASE LOOKUPS
// ============================================================

async function findOrder(paymentDb, orderId) {
  const params = new URLSearchParams({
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

  const response = await paymentDb(`/rest/v1/orders?${params}`);

  const orders = z.array(orderSchema).max(1).parse(response);

  const order = orders[0];

  if (!order || order.id !== orderId) {
    throw reconciliationError("ORDER_NOT_FOUND", "Payment order was not found");
  }

  return order;
}

async function findStoredSession(paymentDb, orderId) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,

    select: "order_id,session_id,status",

    limit: "1",
  });

  const response = await paymentDb(
    `/rest/v1/stripe_checkout_sessions?${params}`,
  );

  const sessions = z.array(storedSessionSchema).max(1).parse(response);

  const session = sessions[0];

  if (!session || session.order_id !== orderId) {
    throw reconciliationError(
      "SESSION_NOT_FOUND",
      "Stored payment session was not found",
    );
  }

  return session;
}

async function loadPaymentState(paymentDb, orderId) {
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
// 5. AUTHORITATIVE STRIPE VERIFICATION
// ============================================================

function validateStripeSession({ session, order, storedSession }) {
  if (
    !session ||
    session.object !== "checkout.session" ||
    session.id !== storedSession.session_id ||
    session.mode !== "payment" ||
    session.livemode !== false
  ) {
    throw reconciliationError(
      "INVALID_STRIPE_SESSION",
      "Stripe session verification failed",
    );
  }

  if (
    session.client_reference_id !== order.id ||
    session.metadata?.orderId !== order.id
  ) {
    throw reconciliationError(
      "ORDER_REFERENCE_MISMATCH",
      "Stripe order reference does not match",
    );
  }

  const expectedCurrency = toStripeCurrency(order.currency);

  const expectedAmount = toMinorUnits(order.total_price);

  if (
    session.currency !== stripeCurrency ||
    session.currency !== expectedCurrency
  ) {
    throw reconciliationError(
      "CURRENCY_MISMATCH",
      "Stripe payment currency does not match",
    );
  }

  if (
    !Number.isSafeInteger(session.amount_total) ||
    session.amount_total <= 0 ||
    session.amount_total !== expectedAmount
  ) {
    throw reconciliationError(
      "AMOUNT_MISMATCH",
      "Stripe payment amount does not match",
    );
  }

  if (
    !["open", "complete", "expired"].includes(session.status) ||
    !["paid", "unpaid", "no_payment_required"].includes(session.payment_status)
  ) {
    throw reconciliationError(
      "INVALID_STRIPE_SESSION",
      "Unexpected Stripe payment state",
    );
  }
}

async function retrieveStripeSession(stripe, sessionId) {
  try {
    return await stripe.checkout.sessions.retrieve(
      sessionId,

      {},

      {
        timeout: STRIPE_REQUEST_TIMEOUT_MS,

        maxNetworkRetries: 0,
      },
    );
  } catch {
    throw reconciliationError(
      "STRIPE_UNAVAILABLE",
      "Stripe payment verification is unavailable",
      true,
    );
  }
}

// ============================================================
// 6. GENUINE WEBHOOK EVENT VALIDATION
// ============================================================

function validatePaymentEvent({ event, orderId, sessionId }) {
  if (event === undefined) {
    return;
  }

  const eventSession = event?.data?.object;

  if (
    !event ||
    !eventIdSchema.safeParse(event.id).success ||
    !PAYMENT_EVENT_TYPES.has(event.type) ||
    event.livemode !== false ||
    eventSession?.object !== "checkout.session" ||
    eventSession.id !== sessionId ||
    eventSession.livemode !== false ||
    eventSession.mode !== "payment" ||
    eventSession.client_reference_id !== orderId ||
    eventSession.metadata?.orderId !== orderId
  ) {
    throw reconciliationError(
      "INVALID_PAYMENT_EVENT",
      "Invalid payment processing event",
    );
  }
}

// ============================================================
// 7. PAYMENT RESULT VALIDATION
// ============================================================

function validatePaymentResult(result, orderId) {
  if (!result || result.orderId !== orderId) {
    throw reconciliationError(
      "PAYMENT_FINALIZATION_FAILED",
      "Unexpected payment processing response",
      true,
    );
  }

  if (result.status === "requires_reconciliation") {
    throw reconciliationError(
      "PAYMENT_REQUIRES_RECONCILIATION",
      "Payment requires further reconciliation",
    );
  }

  if (
    !SUCCESSFUL_PAYMENT_STATUSES.has(result.status) &&
    !REFUNDED_STATUSES.has(result.status)
  ) {
    throw reconciliationError(
      "PAYMENT_FINALIZATION_FAILED",
      "Unexpected payment finalization result",
      true,
    );
  }

  return result;
}

function validateCartResult(result, orderId) {
  if (
    !result ||
    result.orderId !== orderId ||
    !SUCCESSFUL_CART_STATUSES.has(result.status)
  ) {
    throw reconciliationError(
      "CART_COMPLETION_FAILED",
      "Checkout cart completion failed",
      true,
    );
  }

  return result;
}

// ============================================================
// 8. GENUINE WEBHOOK PROCESSING
// ============================================================

async function processWebhookPayment({ paymentDb, order, session, event }) {
  const result = await paymentDb(
    "/rest/v1/rpc/process_stripe_payment_event",

    {
      method: "POST",

      body: JSON.stringify({
        p_event_id: event.id,

        p_event_type: event.type,

        p_order_id: order.id,

        p_session_id: session.id,

        p_livemode: event.livemode,

        p_amount_total: session.amount_total,

        p_currency: session.currency,
      }),
    },
  );

  return validatePaymentResult(result, order.id);
}

// ============================================================
// 9. AUTOMATIC ATOMIC PAYMENT RECONCILIATION
// ============================================================

async function reconcileVerifiedPayment({ paymentDb, order, session }) {
  const result = await paymentDb(
    "/rest/v1/rpc/reconcile_stripe_payment",

    {
      method: "POST",

      body: JSON.stringify({
        p_order_id: order.id,

        p_session_id: session.id,

        p_livemode: session.livemode,

        p_amount_total: session.amount_total,

        p_currency: session.currency,
      }),
    },
  );

  const paymentResult = validatePaymentResult(result, order.id);

  if (REFUNDED_STATUSES.has(paymentResult.status)) {
    return {
      paymentResult,

      cartResult: null,
    };
  }

  if (
    paymentResult.sessionId !== session.id ||
    paymentResult.source !== "automatic_reconciliation"
  ) {
    throw reconciliationError(
      "PAYMENT_FINALIZATION_FAILED",
      "Unexpected reconciliation identity",
      true,
    );
  }

  const cartResult = validateCartResult(
    paymentResult.cartCompletion,

    order.id,
  );

  return {
    paymentResult,

    cartResult,
  };
}

// ============================================================
// 10. PAYMENT STATUS HELPERS
// ============================================================

function createStatusResponse({ order, sessionId, status }) {
  return {
    orderId: order.id,

    sessionId,

    status,

    amount: order.total_price,

    currency: order.currency,

    paidAt: order.paid_at,
  };
}

function isPaidStripeSession(session) {
  return session.status === "complete" && session.payment_status === "paid";
}

function isProtectedPayment(order) {
  return (
    order.payment_status === "paid" ||
    REFUNDED_STATUSES.has(order.payment_status) ||
    order.stock_deducted === true ||
    order.paid_at !== null
  );
}

function isPotentiallySafeExpiration(session) {
  return (
    session.status === "expired" &&
    session.payment_status === "unpaid" &&
    session.payment_intent === null &&
    session.url === null
  );
}

function isPotentialAsyncFailure({ order, session }) {
  return (
    session.status === "complete" &&
    session.payment_status === "unpaid" &&
    order.payment_status === "pending" &&
    order.stock_deducted === false &&
    order.paid_at === null &&
    ["active", "cancelled"].includes(order.order_status)
  );
}

function resolveUnpaidStatus({ order, storedSession, session }) {
  // Never downgrade a previously registered payment.

  if (isProtectedPayment(order) || session.payment_status === "paid") {
    return "processing";
  }

  // An open Stripe session can still accept payment.

  if (session.status === "open") {
    if (
      order.order_status !== "active" ||
      order.payment_status !== "pending" ||
      storedSession.status !== "open"
    ) {
      return "processing";
    }

    return "pending";
  }

  // Expired sessions must pass the dedicated
  // expiration reconciliation procedure.
  //
  // Completed unpaid sessions must pass the
  // terminal payment failure verification procedure.
  //
  // Never infer terminal failure from local status alone.

  return "processing";
}

// ============================================================
// 11. AUTOMATIC EXPIRATION RECONCILIATION
// ============================================================

async function reconcileExpiredPayment({
  expirationService,
  paymentDb,
  order,
  session,
}) {
  let expiration;

  try {
    expiration = await expirationService.reconcileExpiration({
      orderId: order.id,

      sessionId: session.id,

      // Status checks and background processing
      // must never expire an open checkout.

      expireOpenSession: false,
    });
  } catch (error) {
    if (error instanceof StripeExpirationError) {
      throw reconciliationError(
        error.code,

        "Payment expiration could not be verified",

        error.retryable,
      );
    }

    throw error;
  }

  if (expiration.orderId !== order.id || expiration.sessionId !== session.id) {
    throw reconciliationError(
      "EXPIRATION_VERIFICATION_FAILED",
      "Unexpected expiration response identity",
      true,
    );
  }

  // Reload the database after expiration processing.

  const {
    order: currentOrder,

    storedSession: currentSession,
  } = await loadPaymentState(
    paymentDb,

    order.id,
  );

  validateStripeSession({
    session,

    order: currentOrder,

    storedSession: currentSession,
  });

  // Preserve concurrent refunds.

  if (REFUNDED_STATUSES.has(currentOrder.payment_status)) {
    return createStatusResponse({
      order: currentOrder,

      sessionId: session.id,

      status: currentOrder.payment_status,
    });
  }

  // A successful payment must never be reported
  // as expired or cancelled.

  if (isProtectedPayment(currentOrder) || expiration.status === "paid") {
    return createStatusResponse({
      order: currentOrder,

      sessionId: session.id,

      status: "processing",
    });
  }

  if (expiration.status !== "expired") {
    return createStatusResponse({
      order: currentOrder,

      sessionId: session.id,

      status: "processing",
    });
  }

  // Confirm that the expiration transaction
  // actually cancelled the original unpaid order.

  if (
    currentOrder.payment_status !== "pending" ||
    currentOrder.order_status !== "cancelled" ||
    currentOrder.stock_deducted !== false ||
    currentOrder.paid_at !== null ||
    currentSession.status !== "expired"
  ) {
    throw reconciliationError(
      "EXPIRATION_STATE_INCOMPLETE",
      "Payment expiration is incomplete",
      true,
    );
  }

  return createStatusResponse({
    order: currentOrder,

    sessionId: session.id,

    status: "expired",
  });
}

// ============================================================
// 12. TERMINAL PAYMENT FAILURE RECONCILIATION
// ============================================================
//
// This operation verifies and persists terminal failure.
//
// It must not:
// - Cancel Stripe PaymentIntents.
// - Cancel the original order.
// - Register replacement checkout attempts.
// - Modify stock.
// - Complete the original cart.
// - Send payment confirmation emails.
//
// Order cancellation and replacement require the
// dedicated authorized checkout recovery procedure.
//
// ============================================================

async function reconcileFailedPayment({
  failureVerificationService,
  paymentDb,
  order,
  session,
}) {
  let verification;

  // ----------------------------------------------------------
  // A. Verify authoritative Stripe payment failure
  // ----------------------------------------------------------

  try {
    verification = await failureVerificationService.verifyPaymentFailure({
      orderId: order.id,

      sessionId: session.id,

      amount: toMinorUnits(order.total_price),

      currency: toStripeCurrency(order.currency),
    });
  } catch (error) {
    if (error instanceof StripeFailureVerificationError) {
      throw reconciliationError(
        error.code,

        "Payment failure could not be verified",

        error.retryable === true,
      );
    }

    if (error instanceof StripeCheckoutSessionError) {
      throw reconciliationError(
        error.code,

        "Payment session could not be verified",
      );
    }

    if (
      [
        "StripeConnectionError",
        "StripeAPIError",
        "StripeRateLimitError",
      ].includes(error?.type)
    ) {
      throw reconciliationError(
        "STRIPE_UNAVAILABLE",

        "Stripe failure verification is unavailable",

        true,
      );
    }

    throw error;
  }

  // ----------------------------------------------------------
  // B. Verify service response identity
  // ----------------------------------------------------------

  if (
    !verification ||
    verification.orderId !== order.id ||
    verification.sessionId !== session.id
  ) {
    throw reconciliationError(
      "FAILURE_VERIFICATION_FAILED",
      "Unexpected failure verification identity",
      true,
    );
  }

  // ----------------------------------------------------------
  // C. Reload authoritative database state
  // ----------------------------------------------------------

  const {
    order: currentOrder,

    storedSession: currentSession,
  } = await loadPaymentState(
    paymentDb,

    order.id,
  );

  validateStripeSession({
    session,

    order: currentOrder,

    storedSession: currentSession,
  });

  // ----------------------------------------------------------
  // D. Preserve concurrent refunds
  // ----------------------------------------------------------

  if (REFUNDED_STATUSES.has(currentOrder.payment_status)) {
    return createStatusResponse({
      order: currentOrder,

      sessionId: session.id,

      status: currentOrder.payment_status,
    });
  }

  // ----------------------------------------------------------
  // E. Protect successful or concurrently completed payments
  // ----------------------------------------------------------

  if (
    isProtectedPayment(currentOrder) ||
    verification.status === "payment_succeeded"
  ) {
    // The original Checkout Session snapshot may
    // have become stale during failure verification.
    //
    // A subsequent reconciliation must retrieve
    // fresh Stripe data before finalizing payment.

    return createStatusResponse({
      order: currentOrder,

      sessionId: session.id,

      status: "processing",
    });
  }

  // ----------------------------------------------------------
  // F. Preserve unresolved payment states
  // ----------------------------------------------------------

  if (
    [
      "processing",
      "payment_unresolved",
      "failure_not_confirmed",
      "not_applicable",
    ].includes(verification.status)
  ) {
    return createStatusResponse({
      order: currentOrder,

      sessionId: session.id,

      status: "processing",
    });
  }

  // ----------------------------------------------------------
  // G. Reject unexpected verification responses
  // ----------------------------------------------------------

  if (verification.status !== "verified_failure") {
    throw reconciliationError(
      "FAILURE_VERIFICATION_FAILED",
      "Unexpected terminal failure verification result",
      true,
    );
  }

  // ----------------------------------------------------------
  // H. Confirm persistent local failure state
  // ----------------------------------------------------------

  if (
    currentOrder.payment_status !== "pending" ||
    !["active", "cancelled"].includes(currentOrder.order_status) ||
    currentOrder.stock_deducted !== false ||
    currentOrder.paid_at !== null ||
    currentSession.status !== "failed"
  ) {
    throw reconciliationError(
      "FAILURE_STATE_INCOMPLETE",
      "Verified payment failure state is incomplete",
      true,
    );
  }

  // ----------------------------------------------------------
  // I. Confirm persistent database failure evidence
  // ----------------------------------------------------------

  const failureConfirmed = await paymentDb(
    "/rest/v1/rpc/is_checkout_failure_confirmed",

    {
      method: "POST",

      body: JSON.stringify({
        p_order_id: currentOrder.id,

        p_session_id: currentSession.session_id,
      }),
    },
  );

  if (failureConfirmed !== true) {
    return createStatusResponse({
      order: currentOrder,

      sessionId: session.id,

      status: "processing",
    });
  }

  // ----------------------------------------------------------
  // J. Return verified terminal failure
  // ----------------------------------------------------------
  //
  // The original order remains unpaid.
  //
  // The authorized recovery route must separately
  // invoke cancel_failed_checkout_order before
  // registering a replacement attempt.
  //
  // ----------------------------------------------------------

  return createStatusResponse({
    order: currentOrder,

    sessionId: session.id,

    status: "failed",
  });
}

// ============================================================
// 13. PUBLIC SERVICE FACTORY
// ============================================================

async function processServerlessOrderConfirmation({
  paymentDb,
  orderId,
}) {
  if (!process.env.VERCEL) {
    return;
  }

  try {
    const { processOrderConfirmation } = await import(
      "../emails/orderConfirmationWorker.js"
    );

    await processOrderConfirmation({
      paymentDb,
      orderId,
    });
  } catch (error) {
    console.error("[ORDER CONFIRMATION] Processing failed", {
      orderId,
      errorName:
        error instanceof Error ? error.name : "UnknownError",
    });
  }
}

export function createPaymentReconciliationService({ stripe, paymentDb }) {
  if (
    typeof stripe?.checkout?.sessions?.retrieve !== "function" ||
    typeof paymentDb !== "function"
  ) {
    throw new Error("Invalid payment reconciliation configuration");
  }

  // Initialize specialized services lazily.
  //
  // Paid-session processing does not require
  // expiration or failure verification services.

  let expirationService = null;

  let failureVerificationService = null;

  function getExpirationService() {
    if (!expirationService) {
      expirationService = createStripeExpirationService({
        stripe,

        paymentDb,
      });
    }

    return expirationService;
  }

  function getFailureVerificationService() {
    if (!failureVerificationService) {
      failureVerificationService = createStripeFailureVerificationService({
        stripe,

        paymentDb,
      });
    }

    return failureVerificationService;
  }

  // ==========================================================
  // 14. RECONCILE PAYMENT
  // ==========================================================

  async function reconcilePayment({ orderId, sessionId, event }) {
    // --------------------------------------------------------
    // A. Validate references
    // --------------------------------------------------------

    if (
      !orderIdSchema.safeParse(orderId).success ||
      !sessionIdSchema.safeParse(sessionId).success
    ) {
      throw reconciliationError(
        "INVALID_PAYMENT_REFERENCE",
        "Invalid payment reconciliation reference",
      );
    }

    validatePaymentEvent({
      event,

      orderId,

      sessionId,
    });

    // --------------------------------------------------------
    // B. Verify local session ownership
    // --------------------------------------------------------

    const {
      order,

      storedSession,
    } = await loadPaymentState(
      paymentDb,

      orderId,
    );

    if (storedSession.session_id !== sessionId) {
      throw reconciliationError(
        "SESSION_OWNERSHIP_MISMATCH",
        "Payment session does not belong to the order",
      );
    }

    // --------------------------------------------------------
    // C. Retrieve authoritative Stripe data
    // --------------------------------------------------------

    const session = await retrieveStripeSession(
      stripe,

      sessionId,
    );

    validateStripeSession({
      session,

      order,

      storedSession,
    });

    // --------------------------------------------------------
    // D. Preserve refunded payments
    // --------------------------------------------------------

    if (REFUNDED_STATUSES.has(order.payment_status)) {
      return createStatusResponse({
        order,

        sessionId,

        status: order.payment_status,
      });
    }

    // --------------------------------------------------------
    // E. Automatically finalize expired unpaid sessions
    // --------------------------------------------------------

    if (
      isPotentiallySafeExpiration(session) &&
      order.payment_status === "pending" &&
      order.stock_deducted === false &&
      order.paid_at === null
    ) {
      return reconcileExpiredPayment({
        expirationService: getExpirationService(),

        paymentDb,

        order,

        session,
      });
    }

    // --------------------------------------------------------
    // F. Verify potential asynchronous payment failure
    // --------------------------------------------------------
    //
    // A completed unpaid Checkout Session may still
    // have an asynchronous payment in progress.
    //
    // Only verified terminal PaymentIntent failure
    // can produce the public failed status.
    //
    // --------------------------------------------------------

    if (
      isPotentialAsyncFailure({
        order,

        session,
      })
    ) {
      return reconcileFailedPayment({
        failureVerificationService: getFailureVerificationService(),

        paymentDb,

        order,

        session,
      });
    }

    // --------------------------------------------------------
    // G. Never finalize incomplete or unpaid payments
    // --------------------------------------------------------

    if (!isPaidStripeSession(session)) {
      return createStatusResponse({
        order,

        sessionId,

        status: resolveUnpaidStatus({
          order,

          storedSession,

          session,
        }),
      });
    }

    // --------------------------------------------------------
    // H. Process genuine webhook events
    // --------------------------------------------------------

    let webhookResult = null;

    if (event !== undefined) {
      try {
        webhookResult = await processWebhookPayment({
          paymentDb,

          order,

          session,

          event,
        });
      } catch (error) {
        // A refund may have been registered while
        // the webhook was being processed.

        const currentState = await loadPaymentState(
          paymentDb,

          orderId,
        );

        validateStripeSession({
          session,

          order: currentState.order,

          storedSession: currentState.storedSession,
        });

        if (REFUNDED_STATUSES.has(currentState.order.payment_status)) {
          return createStatusResponse({
            order: currentState.order,

            sessionId,

            status: currentState.order.payment_status,
          });
        }

        throw error;
      }
    }

    // --------------------------------------------------------
    // I. Finalize payment, email and cart snapshot
    // --------------------------------------------------------

    const {
      paymentResult,

      cartResult,
    } = await reconcileVerifiedPayment({
      paymentDb,

      order,

      session,
    });

    // --------------------------------------------------------
    // J. Refresh authoritative database state
    // --------------------------------------------------------

    const {
      order: currentOrder,

      storedSession: currentSession,
    } = await loadPaymentState(
      paymentDb,

      orderId,
    );

    validateStripeSession({
      session,

      order: currentOrder,

      storedSession: currentSession,
    });

    // --------------------------------------------------------
    // K. Protect concurrent refunds
    // --------------------------------------------------------

    if (REFUNDED_STATUSES.has(currentOrder.payment_status)) {
      return createStatusResponse({
        order: currentOrder,

        sessionId,

        status: currentOrder.payment_status,
      });
    }

    // --------------------------------------------------------
    // L. Verify all payment completion conditions
    // --------------------------------------------------------

    if (
      currentOrder.payment_status !== "paid" ||
      currentOrder.stock_deducted !== true ||
      !currentOrder.paid_at ||
      currentSession.status !== "complete" ||
      !cartResult
    ) {
      throw reconciliationError(
        "PAYMENT_STATE_INCOMPLETE",
        "Payment finalization is incomplete",
        true,
      );
    }

    // --------------------------------------------------------
    // M. Process confirmation email on Vercel
    // --------------------------------------------------------

    await processServerlessOrderConfirmation({
      paymentDb,
      orderId: currentOrder.id,
    });

    // --------------------------------------------------------
    // N. Return confirmed payment information
    // --------------------------------------------------------

    return {
      ...createStatusResponse({
        order: currentOrder,

        sessionId,

        status: "paid",
      }),

      paymentResult: webhookResult ?? paymentResult,

      cartResult,
    };
  }

  return Object.freeze({
    reconcilePayment,
  });
}
