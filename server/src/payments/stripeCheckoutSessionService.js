import {
  assertStripeReservationRetryAllowed,
  getStripeCheckoutReservation,
  StripeReservationError,
} from "./stripeCheckoutReservation.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const MINIMUM_RETRY_TIME_MS = 30_000;

const SESSION_FIELDS = ["session_id", "order_id", "status"].join(",");

// ============================================================
// 2. ERROR HANDLING
// ============================================================

export class StripeCheckoutSessionError extends Error {
  constructor(message, code) {
    super(message);

    this.name = "StripeCheckoutSessionError";
    this.code = code;
  }
}

// ============================================================
// 3. STRIPE SESSION VERIFICATION
// ============================================================

export function isMatchingStripeSession(session, orderId, amount, currency) {
  return (
    typeof session?.id === "string" &&
    session.id.startsWith("cs_test_") &&
    session.mode === "payment" &&
    session.livemode === false &&
    session.client_reference_id === orderId &&
    session.metadata?.orderId === orderId &&
    session.currency === currency &&
    session.amount_total === amount
  );
}

export function isPayableStripeSession(session) {
  return (
    session?.status === "open" &&
    session.payment_status === "unpaid" &&
    typeof session.url === "string" &&
    session.url.startsWith("https://checkout.stripe.com/") &&
    Number.isFinite(session.expires_at) &&
    session.expires_at * 1000 > Date.now()
  );
}

function assertMatchingStripeSession({
  session,
  orderId,
  amount,
  currency,
  expectedSessionId,
}) {
  if (
    !isMatchingStripeSession(session, orderId, amount, currency) ||
    (expectedSessionId !== undefined && session.id !== expectedSessionId)
  ) {
    throw new StripeCheckoutSessionError(
      "Stripe session verification failed",
      "SESSION_VERIFICATION_FAILED",
    );
  }
}

// ============================================================
// 4. STORED SESSION LOOKUP
// ============================================================

export async function findStoredStripeSession(paymentDb, orderId) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,
    select: SESSION_FIELDS,
    limit: "1",
  });

  const sessions = await paymentDb(
    `/rest/v1/stripe_checkout_sessions?${params}`,
  );

  if (!Array.isArray(sessions) || sessions.length > 1) {
    throw new StripeCheckoutSessionError(
      "Invalid Stripe session database response",
      "INVALID_SESSION_RESPONSE",
    );
  }

  const storedSession = sessions[0] ?? null;

  if (storedSession === null) {
    return null;
  }

  if (
    storedSession.order_id !== orderId ||
    typeof storedSession.session_id !== "string" ||
    !storedSession.session_id.startsWith("cs_test_") ||
    !["open", "complete", "expired", "failed"].includes(storedSession.status)
  ) {
    throw new StripeCheckoutSessionError(
      "Stored Stripe session verification failed",
      "INVALID_STORED_SESSION",
    );
  }

  return storedSession;
}

// ============================================================
// 5. PERSIST STRIPE SESSION
// ============================================================

export async function storeStripeSession(paymentDb, orderId, sessionId) {
  if (typeof sessionId !== "string" || !sessionId.startsWith("cs_test_")) {
    throw new StripeCheckoutSessionError(
      "Invalid Stripe test session identifier",
      "INVALID_SESSION_ID",
    );
  }

  const params = new URLSearchParams({
    on_conflict: "order_id",
  });

  await paymentDb(`/rest/v1/stripe_checkout_sessions?${params}`, {
    method: "POST",

    headers: {
      Prefer: "resolution=ignore-duplicates,return=minimal",
    },

    body: JSON.stringify({
      session_id: sessionId,
      order_id: orderId,
      status: "open",
    }),
  });

  const storedSession = await findStoredStripeSession(paymentDb, orderId);

  if (!storedSession || storedSession.session_id !== sessionId) {
    throw new StripeCheckoutSessionError(
      "Stripe session persistence conflict",
      "SESSION_PERSISTENCE_CONFLICT",
    );
  }

  return storedSession;
}

// ============================================================
// 6. RETRIEVE AUTHORITATIVE STRIPE SESSION
// ============================================================

export async function retrieveVerifiedStripeSession({
  stripe,
  storedSession,
  orderId,
  amount,
  currency,
}) {
  if (
    !storedSession ||
    storedSession.order_id !== orderId ||
    typeof storedSession.session_id !== "string" ||
    !storedSession.session_id.startsWith("cs_test_")
  ) {
    throw new StripeCheckoutSessionError(
      "Invalid stored Stripe session",
      "INVALID_STORED_SESSION",
    );
  }

  const session = await stripe.checkout.sessions.retrieve(
    storedSession.session_id,
    {},
    {
      timeout: STRIPE_REQUEST_TIMEOUT_MS,
      maxNetworkRetries: 0,
    },
  );

  assertMatchingStripeSession({
    session,
    orderId,
    amount,
    currency,
    expectedSessionId: storedSession.session_id,
  });

  return session;
}

// ============================================================
// 7. VERIFY ORIGINAL RESERVED REQUEST
// ============================================================

function assertMatchingReservedRequest({
  reservation,
  orderId,
  amount,
  currency,
}) {
  const parameters = reservation.requestParameters;

  const lineItems = parameters?.line_items;

  const lineItem = lineItems?.[0];

  if (
    reservation.orderId !== orderId ||
    parameters?.mode !== "payment" ||
    parameters.client_reference_id !== orderId ||
    parameters.metadata?.orderId !== orderId ||
    parameters.adaptive_pricing?.enabled !== false ||
    !Array.isArray(lineItems) ||
    lineItems.length !== 1 ||
    lineItem?.quantity !== 1 ||
    lineItem.price_data?.currency !== currency ||
    lineItem.price_data?.unit_amount !== amount
  ) {
    throw new StripeCheckoutSessionError(
      "Reserved Stripe request does not match order",
      "RESERVATION_ORDER_MISMATCH",
    );
  }
}

// ============================================================
// 8. VERIFY REMAINING RETRY TIME
// ============================================================

function assertSufficientRetryTime(reservation) {
  assertStripeReservationRetryAllowed(reservation);

  const remainingRetryTime = Date.parse(reservation.retryUntil) - Date.now();

  if (
    !Number.isFinite(remainingRetryTime) ||
    remainingRetryTime < MINIMUM_RETRY_TIME_MS
  ) {
    throw new StripeReservationError(
      "Payment reservation requires reconciliation",
      "RESERVATION_EXPIRED",
    );
  }
}

// ============================================================
// 9. RECOVER MISSING STRIPE SESSION
// ============================================================
//
// This function never creates a new database reservation.
//
// It may replay a Stripe creation request only using an
// existing reservation, its original parameters and its
// original idempotency key.
//
// The caller must authorize the customer and provide the
// authoritative order amount and currency.
//
// ============================================================

export async function recoverMissingStripeSession({
  stripe,
  paymentDb,
  orderId,
  amount,
  currency,
  assertOrderAvailable,
}) {
  if (typeof assertOrderAvailable !== "function") {
    throw new TypeError("Order availability verification is required");
  }

  if (!Number.isSafeInteger(amount) || amount <= 0 || currency !== "eur") {
    throw new StripeCheckoutSessionError(
      "Invalid order amount or currency",
      "INVALID_ORDER_AMOUNT",
    );
  }

  // ----------------------------------------------------------
  // A. Check whether a session is already registered
  // ----------------------------------------------------------

  const existingSession = await findStoredStripeSession(paymentDb, orderId);

  if (existingSession) {
    const session = await retrieveVerifiedStripeSession({
      stripe,
      storedSession: existingSession,
      orderId,
      amount,
      currency,
    });

    return {
      status: "session_found",
      storedSession: existingSession,
      session,
    };
  }

  // ----------------------------------------------------------
  // B. Retrieve the original reservation
  // ----------------------------------------------------------

  const reservation = await getStripeCheckoutReservation({
    paymentDb,
    orderId,
  });

  if (!reservation) {
    return {
      status: "no_reservation",
    };
  }

  // ----------------------------------------------------------
  // C. Verify original request against the order
  // ----------------------------------------------------------

  assertMatchingReservedRequest({
    reservation,
    orderId,
    amount,
    currency,
  });

  // ----------------------------------------------------------
  // D. Check concurrent session registration
  // ----------------------------------------------------------

  const concurrentSession = await findStoredStripeSession(paymentDb, orderId);

  if (concurrentSession) {
    const session = await retrieveVerifiedStripeSession({
      stripe,
      storedSession: concurrentSession,
      orderId,
      amount,
      currency,
    });

    return {
      status: "session_found",
      storedSession: concurrentSession,
      session,
    };
  }

  // ----------------------------------------------------------
  // E. Never replay expired reservations
  // ----------------------------------------------------------

  if (!reservation.retryAllowed) {
    return {
      status: "reservation_expired",
    };
  }

  // ----------------------------------------------------------
  // F. Revalidate authorization and order availability
  // ----------------------------------------------------------

  await assertOrderAvailable();

  // ----------------------------------------------------------
  // G. Verify retry deadline immediately before replay
  // ----------------------------------------------------------

  assertSufficientRetryTime(reservation);

  // ----------------------------------------------------------
  // H. Replay the original Stripe request
  // ----------------------------------------------------------
  //
  // Never generate another idempotency key.
  // Never reconstruct the original request parameters.
  // Never automatically retry network failures.
  //
  // ----------------------------------------------------------

  const recoveredSession = await stripe.checkout.sessions.create(
    reservation.requestParameters,
    {
      idempotencyKey: reservation.idempotencyKey,

      timeout: STRIPE_REQUEST_TIMEOUT_MS,

      maxNetworkRetries: 0,
    },
  );

  // ----------------------------------------------------------
  // I. Verify recovered session
  // ----------------------------------------------------------

  assertMatchingStripeSession({
    session: recoveredSession,
    orderId,
    amount,
    currency,
  });

  // ----------------------------------------------------------
  // J. Persist recovered session without overwriting
  // ----------------------------------------------------------

  const storedSession = await storeStripeSession(
    paymentDb,
    orderId,
    recoveredSession.id,
  );

  // ----------------------------------------------------------
  // K. Retrieve current authoritative session state
  // ----------------------------------------------------------
  //
  // An idempotent Stripe response may represent an earlier
  // session state. Always retrieve the current state.
  //
  // ----------------------------------------------------------

  const session = await retrieveVerifiedStripeSession({
    stripe,
    storedSession,
    orderId,
    amount,
    currency,
  });

  // ----------------------------------------------------------
  // L. Return recovered session for reconciliation
  // ----------------------------------------------------------

  return {
    status: "session_recovered",
    storedSession,
    session,
  };
}
