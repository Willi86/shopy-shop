import { isDeepStrictEqual } from "node:util";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const IDEMPOTENCY_KEY_PREFIX = "sururhome-checkout-v1-";

const MAXIMUM_RETRY_WINDOW_MS = 60 * 60 * 1000;

const RESERVATION_FIELDS = [
  "order_id",
  "idempotency_key",
  "request_parameters",
  "created_at",
  "retry_until",
].join(",");

// ============================================================
// 2. ERROR HANDLING
// ============================================================

export class StripeReservationError extends Error {
  constructor(message, code) {
    super(message);

    this.name = "StripeReservationError";
    this.code = code;
  }
}

// ============================================================
// 3. INTERNAL HELPERS
// ============================================================

function createIdempotencyKey(orderId) {
  return `${IDEMPOTENCY_KEY_PREFIX}${orderId}`;
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRequestParameters(parameters) {
  if (!isRecord(parameters) || Object.keys(parameters).length === 0) {
    throw new StripeReservationError(
      "Invalid Stripe request parameters",
      "INVALID_REQUEST_PARAMETERS",
    );
  }

  return JSON.parse(JSON.stringify(parameters));
}

// ============================================================
// 4. DATABASE RESERVATION LOOKUP
// ============================================================

async function findReservation(paymentDb, orderId) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,
    select: RESERVATION_FIELDS,
    limit: "1",
  });

  const reservations = await paymentDb(
    `/rest/v1/stripe_checkout_attempts?${params}`,
  );

  if (!Array.isArray(reservations)) {
    throw new StripeReservationError(
      "Invalid reservation database response",
      "INVALID_RESERVATION_RESPONSE",
    );
  }

  return reservations[0] ?? null;
}

// ============================================================
// 5. STORED RESERVATION VALIDATION
// ============================================================

function validateStoredReservation({ reservation, orderId }) {
  // Verify reservation ownership and idempotency key.

  if (
    !reservation ||
    reservation.order_id !== orderId ||
    reservation.idempotency_key !== createIdempotencyKey(orderId)
  ) {
    throw new StripeReservationError(
      "Payment reservation verification failed",
      "INVALID_RESERVATION",
    );
  }

  // Verify the stored Stripe request parameters.

  if (
    !isRecord(reservation.request_parameters) ||
    Object.keys(reservation.request_parameters).length === 0
  ) {
    throw new StripeReservationError(
      "Stored payment parameters are invalid",
      "INVALID_STORED_PARAMETERS",
    );
  }

  // Verify the persistent retry window.

  const createdAt = Date.parse(reservation.created_at);
  const retryUntil = Date.parse(reservation.retry_until);

  if (
    !Number.isFinite(createdAt) ||
    !Number.isFinite(retryUntil) ||
    retryUntil <= createdAt ||
    retryUntil - createdAt > MAXIMUM_RETRY_WINDOW_MS
  ) {
    throw new StripeReservationError(
      "Invalid payment reservation retry window",
      "INVALID_RETRY_WINDOW",
    );
  }

  return {
    orderId: reservation.order_id,
    idempotencyKey: reservation.idempotency_key,
    requestParameters: normalizeRequestParameters(
      reservation.request_parameters,
    ),
    createdAt: reservation.created_at,
    retryUntil: reservation.retry_until,
  };
}

// ============================================================
// 6. RETRY WINDOW VALIDATION
// ============================================================

export function assertStripeReservationRetryAllowed(reservation) {
  const createdAt = Date.parse(reservation?.createdAt);
  const retryUntil = Date.parse(reservation?.retryUntil);

  if (
    !Number.isFinite(createdAt) ||
    !Number.isFinite(retryUntil) ||
    retryUntil <= createdAt ||
    retryUntil - createdAt > MAXIMUM_RETRY_WINDOW_MS
  ) {
    throw new StripeReservationError(
      "Invalid payment reservation retry window",
      "INVALID_RETRY_WINDOW",
    );
  }

  if (Date.now() >= retryUntil) {
    throw new StripeReservationError(
      "Payment reservation requires reconciliation",
      "RESERVATION_EXPIRED",
    );
  }
}

// ============================================================
// 7. NORMAL CHECKOUT RESERVATION VALIDATION
// ============================================================

function validateReservation({ reservation, orderId, requestParameters }) {
  const validatedReservation = validateStoredReservation({
    reservation,
    orderId,
  });

  // Prevent changing Stripe request parameters after
  // the original reservation has been created.

  if (
    !isDeepStrictEqual(
      validatedReservation.requestParameters,
      requestParameters,
    )
  ) {
    throw new StripeReservationError(
      "Payment parameters changed after reservation",
      "RESERVATION_PARAMETERS_CHANGED",
    );
  }

  assertStripeReservationRetryAllowed(validatedReservation);

  return validatedReservation;
}

// ============================================================
// 8. READ EXISTING RESERVATION FOR RECOVERY
// ============================================================

export async function getStripeCheckoutReservation({ paymentDb, orderId }) {
  const storedReservation = await findReservation(paymentDb, orderId);

  // No reservation exists.
  // This function must never create one.

  if (!storedReservation) {
    return null;
  }

  // Validate the stored reservation without requiring
  // the caller to reconstruct the original parameters.

  const reservation = validateStoredReservation({
    reservation: storedReservation,
    orderId,
  });

  // An expired reservation must remain discoverable.
  // Expiration does not prove that no Stripe session exists.

  return {
    ...reservation,

    retryAllowed: Date.now() < Date.parse(reservation.retryUntil),
  };
}

// ============================================================
// 9. CREATE OR REUSE CHECKOUT RESERVATION
// ============================================================

export async function reserveStripeCheckout({
  paymentDb,
  orderId,
  requestParameters,
}) {
  const normalizedParameters = normalizeRequestParameters(requestParameters);

  // 1. Reuse an existing reservation.

  const existingReservation = await findReservation(paymentDb, orderId);

  if (existingReservation) {
    return validateReservation({
      reservation: existingReservation,
      orderId,
      requestParameters: normalizedParameters,
    });
  }

  // 2. Create a persistent reservation.
  // Concurrent requests cannot overwrite the original record.
  //
  // Migration 025_16 protects the order against
  // reservations after cancellation or payment.

  const params = new URLSearchParams({
    on_conflict: "order_id",
  });

  await paymentDb(`/rest/v1/stripe_checkout_attempts?${params}`, {
    method: "POST",

    headers: {
      Prefer: "resolution=ignore-duplicates,return=minimal",
    },

    body: JSON.stringify({
      order_id: orderId,
      idempotency_key: createIdempotencyKey(orderId),
      request_parameters: normalizedParameters,
    }),
  });

  // 3. Retrieve the authoritative database reservation.

  const storedReservation = await findReservation(paymentDb, orderId);

  // 4. Validate before allowing any Stripe API request.

  return validateReservation({
    reservation: storedReservation,
    orderId,
    requestParameters: normalizedParameters,
  });
}
