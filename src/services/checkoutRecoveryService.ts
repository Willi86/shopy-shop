import { supabase } from "../lib/supabase";

import { ensureCartSession } from "./cartPersistenceService";

import type { CheckoutAttemptReplacement } from "./checkoutAttemptService";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const API_URL = (
  import.meta.env.VITE_API_URL ||
  "http://localhost:3001"
).replace(/\/+$/, "");

const REQUEST_TIMEOUT_MS = 60_000;

const MAX_ATTEMPTS = 3;

const MAX_RETRY_DELAY_MS = 15_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SESSION_PATTERN = /^cs_test_[a-zA-Z0-9_]+$/;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

// ============================================================
// 2. PUBLIC RECOVERY CONTRACTS
// ============================================================

export type CheckoutRetiredResult = {
  status: "retired";

  originalAttemptId: string;

  replacementAttemptId: string;
};

export type CheckoutRecoveredResult = CheckoutAttemptReplacement & {
  status: "recovered";
};

export type CheckoutPaidResult = {
  status: "paid";

  originalOrderId: string;

  originalAttemptId: string;

  sessionId: string;

  checkoutToken: string;
};

export type CheckoutRefundedResult = {
  status: "refunded" | "partially_refunded";

  originalOrderId: string;

  originalAttemptId: string;
};

export type CheckoutStaleReplacedResult = {
  status: "stale_replaced";

  originalAttemptId: string;

  replacementAttemptId: string;
};

export type CheckoutGuestReplacedResult = {
  status: "guest_replaced";

  originalAttemptId: string;

  replacementAttemptId: string;
};

export type CheckoutRecoveryResult =
  | CheckoutRetiredResult
  | CheckoutStaleReplacedResult
  | CheckoutGuestReplacedResult
  | CheckoutRecoveredResult
  | CheckoutPaidResult
  | CheckoutRefundedResult;

// ============================================================
// 3. ERROR HANDLING
// ============================================================

const NON_RETRYABLE_CODES = new Set([
  "CHECKOUT_SESSION_UNRESOLVED",
  "CHECKOUT_PAYMENT_FAILED",
  "CHECKOUT_NOT_RECOVERABLE",
  "RECOVERY_UNAUTHORIZED",
  "RECOVERY_ATTEMPT_MISMATCH",
  "CHECKOUT_ATTEMPT_CONFLICT",
  "CHECKOUT_AUTHORIZATION_CONFLICT",
  "INVALID_RECOVERY_REQUEST",
]);

function getErrorMessage(code: string): string {
  switch (code) {
    case "CART_AUTH_REQUIRED":
    case "CART_AUTH_INVALID":
      return "Tu sesión ha caducado. Actualiza la página.";

    case "CART_AUTH_UNAVAILABLE":
      return "No hemos podido acceder a tu carrito.";

    case "RECOVERY_CONNECTION_FAILED":
      return "Comprueba tu conexión e inténtalo de nuevo.";

    case "RECOVERY_TIMEOUT":
    case "CHECKOUT_RECOVERY_PENDING":
      return "Estamos comprobando tu pedido. Inténtalo en unos instantes.";

    case "CHECKOUT_SESSION_UNRESOLVED":
      return "Tu pedido anterior sigue pendiente de comprobación.";

    case "CHECKOUT_PAYMENT_FAILED":
      return "No se ha podido completar el pago.";

    case "RECOVERY_UNAUTHORIZED":
      return "No hemos podido verificar tu pedido.";

    case "INVALID_RECOVERY_REQUEST":
    case "INVALID_RECOVERY_RESPONSE":
    case "RECOVERY_ATTEMPT_MISMATCH":
      return "No hemos podido verificar tu compra de forma segura.";

    case "CHECKOUT_ATTEMPT_CONFLICT":
    case "CHECKOUT_AUTHORIZATION_CONFLICT":
    case "CHECKOUT_NOT_RECOVERABLE":
      return "Necesitamos comprobar tu pedido anterior.";

    default:
      return "No hemos podido actualizar tu compra. Inténtalo de nuevo.";
  }
}

export class CheckoutRecoveryError extends Error {
  readonly code: string;

  readonly statusCode: number;

  readonly retryable: boolean;

  readonly retryAfterMs?: number;

  constructor(
    code: string,
    statusCode: number,
    retryable = false,
    retryAfterMs?: number,
  ) {
    super(getErrorMessage(code));

    this.name = "CheckoutRecoveryError";

    this.code = code;

    this.statusCode = statusCode;

    this.retryable = retryable;

    this.retryAfterMs = retryAfterMs;
  }
}

// ============================================================
// 4. VALIDATION HELPERS
// ============================================================

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    UUID_PATTERN.test(value)
  );
}

function isSessionId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    SESSION_PATTERN.test(value)
  );
}

function isCheckoutToken(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    TOKEN_PATTERN.test(value)
  );
}

function isTransientStatus(
  statusCode: number,
): boolean {
  return (
    statusCode === 408 ||
    statusCode === 429 ||
    statusCode >= 500
  );
}

function getErrorCode(value: unknown): string {
  if (
    isRecord(value) &&
    typeof value.code === "string" &&
    value.code.length > 0
  ) {
    return value.code;
  }

  return "CHECKOUT_RECOVERY_FAILED";
}

// ============================================================
// 5. RETRY-AFTER SUPPORT
// ============================================================

function parseRetryAfter(
  value: string | null,
): number | undefined {
  if (!value) {
    return undefined;
  }

  const normalized = value.trim();

  if (/^\d+$/.test(normalized)) {
    const seconds = Number(normalized);

    if (Number.isFinite(seconds)) {
      return seconds * 1_000;
    }

    return undefined;
  }

  const retryTime = Date.parse(normalized);

  if (!Number.isFinite(retryTime)) {
    return undefined;
  }

  return Math.max(
    0,
    retryTime - Date.now(),
  );
}

// ============================================================
// 6. PARSE SUCCESSFUL RECOVERY RESPONSE
// ============================================================

function parseRecoveryResponse(
  payload: unknown,
  attemptId: string,
  statusCode: number,
): CheckoutRecoveryResult {
  const invalidResponse = () =>
    new CheckoutRecoveryError(
      "INVALID_RECOVERY_RESPONSE",
      statusCode,
    );

  if (
    !isRecord(payload) ||
    !isUuid(payload.originalAttemptId)
  ) {
    throw invalidResponse();
  }

  const originalAttemptId = payload.originalAttemptId.toLowerCase();

  if (originalAttemptId !== attemptId) {
    throw new CheckoutRecoveryError(
      "RECOVERY_ATTEMPT_MISMATCH",
      statusCode,
    );
  }

  // ----------------------------------------------------------
  // A. Attempt retired before order creation
  // ----------------------------------------------------------

  if (payload.status === "retired") {
    if (
      !isUuid(payload.replacementAttemptId) ||
      payload.replacementAttemptId.toLowerCase() ===
        originalAttemptId ||
      "originalOrderId" in payload
    ) {
      throw invalidResponse();
    }

    return {
      status: "retired",

      originalAttemptId,

      replacementAttemptId: payload.replacementAttemptId.toLowerCase(),
    };
  }

  // ----------------------------------------------------------
  // A.1 Safely replaced stale checkout
  // ----------------------------------------------------------
  //
  // Migration 025_23 permits replacement without granting
  // access to the original order or payment authorization.
  //
  // Only the two attempt identifiers may be returned.
  //
  // ----------------------------------------------------------

  if (
    payload.status === "stale_replaced" ||
    payload.status === "guest_replaced"
  ) {
    const allowedKeys = new Set([
      "status",
      "originalAttemptId",
      "replacementAttemptId",
    ]);

    if (
      Object.keys(payload).some(
        (key) => !allowedKeys.has(key),
      ) ||
      !isUuid(payload.replacementAttemptId) ||
      payload.replacementAttemptId.toLowerCase() ===
        originalAttemptId
    ) {
      throw invalidResponse();
    }

    return {
      status: payload.status,

      originalAttemptId,

      replacementAttemptId:
        payload.replacementAttemptId.toLowerCase(),
    };
  }

  // ----------------------------------------------------------
  // B. All other outcomes require an original order
  // ----------------------------------------------------------

  if (!isUuid(payload.originalOrderId)) {
    throw invalidResponse();
  }

  const originalOrderId = payload.originalOrderId.toLowerCase();

  // ----------------------------------------------------------
  // C. Safely recovered order
  // ----------------------------------------------------------

  if (payload.status === "recovered") {
    if (
      !isUuid(payload.replacementAttemptId) ||
      payload.replacementAttemptId.toLowerCase() ===
        originalAttemptId
    ) {
      throw invalidResponse();
    }

    return {
      status: "recovered",

      originalAttemptId,

      originalOrderId,

      replacementAttemptId: payload.replacementAttemptId.toLowerCase(),
    };
  }

  // ----------------------------------------------------------
  // D. Previously successful payment
  // ----------------------------------------------------------

  if (payload.status === "paid") {
    if (
      !isSessionId(payload.sessionId) ||
      !isCheckoutToken(payload.checkoutToken)
    ) {
      throw invalidResponse();
    }

    return {
      status: "paid",

      originalAttemptId,

      originalOrderId,

      sessionId: payload.sessionId,

      checkoutToken: payload.checkoutToken,
    };
  }

  // ----------------------------------------------------------
  // E. Previously refunded payment
  // ----------------------------------------------------------

  if (
    payload.status === "refunded" ||
    payload.status === "partially_refunded"
  ) {
    return {
      status: payload.status,

      originalAttemptId,

      originalOrderId,
    };
  }

  // ----------------------------------------------------------
  // F. Reject unknown successful responses
  // ----------------------------------------------------------

  throw invalidResponse();
}

// ============================================================
// 7. AUTHENTICATED CART SESSION
// ============================================================

async function getCartAccessToken(): Promise<string> {
  try {
    await ensureCartSession();

    const { data, error } = await supabase.auth.getSession();

    const accessToken = data.session?.access_token;

    if (
      error ||
      typeof accessToken !== "string" ||
      accessToken.trim().length === 0
    ) {
      throw new CheckoutRecoveryError(
        "CART_AUTH_REQUIRED",
        401,
      );
    }

    return accessToken;
  } catch (error) {
    if (error instanceof CheckoutRecoveryError) {
      throw error;
    }

    throw new CheckoutRecoveryError(
      "CART_AUTH_UNAVAILABLE",
      503,
      true,
    );
  }
}

// ============================================================
// 8. ABORTABLE RETRY DELAY
// ============================================================

function wait(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();

    function cleanup() {
      signal?.removeEventListener(
        "abort",
        handleAbort,
      );
    }

    function handleAbort() {
      clearTimeout(timer);

      cleanup();

      reject(signal?.reason);
    }

    const timer = setTimeout(() => {
      cleanup();

      resolve();
    }, milliseconds);

    signal?.addEventListener(
      "abort",
      handleAbort,
      { once: true },
    );
  });
}

// ============================================================
// 9. RECOVERY REQUEST
// ============================================================

async function requestRecovery(
  attemptId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<CheckoutRecoveryResult> {
  const timeoutSignal = AbortSignal.timeout(
    REQUEST_TIMEOUT_MS,
  );

  const requestSignal = signal
    ? AbortSignal.any([
      signal,
      timeoutSignal,
    ])
    : timeoutSignal;

  let response: Response;

  // ----------------------------------------------------------
  // A. Send authenticated request
  // ----------------------------------------------------------

  try {
    response = await fetch(
      `${API_URL}/api/checkout/recover`,
      {
        method: "POST",

        credentials: "include",

        cache: "no-store",

        headers: {
          "Content-Type": "application/json",

          Accept: "application/json",

          Authorization: `Bearer ${accessToken}`,
        },

        body: JSON.stringify({
          attemptId,
        }),

        signal: requestSignal,
      },
    );
  } catch {
    signal?.throwIfAborted();

    if (timeoutSignal.aborted) {
      throw new CheckoutRecoveryError(
        "RECOVERY_TIMEOUT",
        408,
        true,
      );
    }

    throw new CheckoutRecoveryError(
      "RECOVERY_CONNECTION_FAILED",
      0,
      true,
    );
  }

  // ----------------------------------------------------------
  // B. Read retry instructions
  // ----------------------------------------------------------

  const retryAfterMs = parseRetryAfter(
    response.headers.get("Retry-After"),
  );

  // ----------------------------------------------------------
  // C. Validate response content type
  // ----------------------------------------------------------

  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();

  if (!contentType.includes("application/json")) {
    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_RESPONSE",
      response.status,
      isTransientStatus(response.status),
      retryAfterMs,
    );
  }

  // ----------------------------------------------------------
  // D. Parse response body
  // ----------------------------------------------------------

  let payload: unknown;

  try {
    payload = await response.json();
  } catch {
    signal?.throwIfAborted();

    if (timeoutSignal.aborted) {
      throw new CheckoutRecoveryError(
        "RECOVERY_TIMEOUT",
        408,
        true,
      );
    }

    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_RESPONSE",
      response.status,
      isTransientStatus(response.status),
      retryAfterMs,
    );
  }

  signal?.throwIfAborted();

  // ----------------------------------------------------------
  // E. Handle backend errors
  // ----------------------------------------------------------

  if (!response.ok) {
    const code = getErrorCode(payload);

    const retryable = isTransientStatus(response.status) &&
      !NON_RETRYABLE_CODES.has(code);

    throw new CheckoutRecoveryError(
      code,
      response.status,
      retryable,
      retryAfterMs,
    );
  }

  // ----------------------------------------------------------
  // F. Validate successful response
  // ----------------------------------------------------------

  return parseRecoveryResponse(
    payload,
    attemptId,
    response.status,
  );
}

// ============================================================
// 10. PUBLIC CHECKOUT RECOVERY SERVICE
// ============================================================

export async function recoverCheckoutAttempt(
  attemptId: string,
  signal?: AbortSignal,
): Promise<CheckoutRecoveryResult> {
  if (!isUuid(attemptId)) {
    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_REQUEST",
      400,
    );
  }

  const normalizedAttemptId = attemptId.toLowerCase();

  signal?.throwIfAborted();

  // ----------------------------------------------------------
  // Bounded automatic retries
  // ----------------------------------------------------------

  for (
    let attempt = 1;
    attempt <= MAX_ATTEMPTS;
    attempt++
  ) {
    signal?.throwIfAborted();

    try {
      // Refresh authentication before each request.

      const accessToken = await getCartAccessToken();

      signal?.throwIfAborted();

      return await requestRecovery(
        normalizedAttemptId,
        accessToken,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();

      if (
        !(error instanceof CheckoutRecoveryError) ||
        !error.retryable ||
        attempt === MAX_ATTEMPTS
      ) {
        throw error;
      }

      // Respect the backend's retry instructions.

      const retryDelay = error.retryAfterMs ??
        attempt * 3_000;

      // Avoid unexpectedly long automatic waiting.
      // Let the customer retry manually instead.

      if (retryDelay > MAX_RETRY_DELAY_MS) {
        throw error;
      }

      // Always retry the original attempt.
      // Never generate replacement IDs here.

      await wait(
        retryDelay,
        signal,
      );
    }
  }

  throw new CheckoutRecoveryError(
    "CHECKOUT_RECOVERY_FAILED",
    500,
  );
}
