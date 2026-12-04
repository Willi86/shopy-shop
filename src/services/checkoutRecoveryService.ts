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

const REQUEST_TIMEOUT_MS = 30_000;

const MAX_ATTEMPTS = 3;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================
// 2. ERROR HANDLING
// ============================================================

function getErrorMessage(code: string): string {
  switch (code) {
    case "CART_AUTH_REQUIRED":
    case "CART_AUTH_INVALID":
      return "Tu sesión de compra ha caducado. Actualiza la página para continuar.";

    case "CART_AUTH_UNAVAILABLE":
      return "No hemos podido acceder a tu carrito. Inténtalo de nuevo en unos instantes.";

    case "RECOVERY_CONNECTION_FAILED":
      return "No hemos podido conectar con el servicio de compra. Comprueba tu conexión e inténtalo de nuevo.";

    case "RECOVERY_TIMEOUT":
      return "Estamos tardando más de lo habitual en recuperar tu pedido. Inténtalo de nuevo en unos instantes.";

    case "INVALID_RECOVERY_REQUEST":
    case "INVALID_RECOVERY_RESPONSE":
    case "RECOVERY_ATTEMPT_MISMATCH":
      return "No hemos podido verificar tu pedido anterior de forma segura.";

    case "CHECKOUT_ATTEMPT_CONFLICT":
    case "CHECKOUT_AUTHORIZATION_CONFLICT":
      return "Necesitamos comprobar tu pedido anterior. Contacta con nosotros si necesitas ayuda.";

    default:
      return "No hemos podido recuperar tu pedido en este momento. Inténtalo de nuevo en unos instantes.";
  }
}

export class CheckoutRecoveryError extends Error {
  readonly code: string;

  readonly statusCode: number;

  readonly retryable: boolean;

  constructor(
    code: string,
    statusCode: number,
    retryable = false,
  ) {
    super(getErrorMessage(code));

    this.name = "CheckoutRecoveryError";

    this.code = code;

    this.statusCode = statusCode;

    this.retryable = retryable;
  }
}

// ============================================================
// 3. RESPONSE VALIDATION
// ============================================================

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    UUID_PATTERN.test(value)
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

function isRecoveryResponse(
  value: unknown,
): value is CheckoutAttemptReplacement & {
  status: "recovered";
} {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    return false;
  }

  return (
    "status" in value &&
    value.status === "recovered" &&
    "originalAttemptId" in value &&
    isUuid(value.originalAttemptId) &&
    "originalOrderId" in value &&
    isUuid(value.originalOrderId) &&
    "replacementAttemptId" in value &&
    isUuid(value.replacementAttemptId) &&
    value.originalAttemptId.toLowerCase() !==
      value.replacementAttemptId.toLowerCase()
  );
}

function getErrorCode(value: unknown): string {
  if (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string" &&
    value.code.length > 0
  ) {
    return value.code;
  }

  return "CHECKOUT_RECOVERY_FAILED";
}

// ============================================================
// 4. AUTHENTICATED CART SESSION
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
    );
  }
}

// ============================================================
// 5. ABORTABLE RETRY DELAY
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
// 6. RECOVERY REQUEST
// ============================================================

async function requestRecovery(
  attemptId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<CheckoutAttemptReplacement> {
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
  // A. Send authenticated recovery request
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
    if (signal?.aborted) {
      signal.throwIfAborted();
    }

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
  // B. Validate response content type
  // ----------------------------------------------------------

  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();

  if (!contentType.includes("application/json")) {
    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_RESPONSE",
      response.status,
      response.ok ||
        isTransientStatus(response.status),
    );
  }

  // ----------------------------------------------------------
  // C. Parse response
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
      response.ok ||
        isTransientStatus(response.status),
    );
  }

  signal?.throwIfAborted();

  // ----------------------------------------------------------
  // D. Handle backend errors
  // ----------------------------------------------------------

  if (!response.ok) {
    throw new CheckoutRecoveryError(
      getErrorCode(payload),
      response.status,
      isTransientStatus(response.status),
    );
  }

  // ----------------------------------------------------------
  // E. Validate successful recovery response
  // ----------------------------------------------------------

  if (!isRecoveryResponse(payload)) {
    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_RESPONSE",
      response.status,
      true,
    );
  }

  // ----------------------------------------------------------
  // F. Verify original checkout attempt identity
  // ----------------------------------------------------------

  if (
    payload.originalAttemptId.toLowerCase() !==
      attemptId
  ) {
    throw new CheckoutRecoveryError(
      "RECOVERY_ATTEMPT_MISMATCH",
      response.status,
    );
  }

  return {
    originalAttemptId: payload.originalAttemptId.toLowerCase(),

    originalOrderId: payload.originalOrderId.toLowerCase(),

    replacementAttemptId: payload.replacementAttemptId.toLowerCase(),
  };
}

// ============================================================
// 7. PUBLIC CHECKOUT RECOVERY SERVICE
// ============================================================

export async function recoverCheckoutAttempt(
  attemptId: string,
  signal?: AbortSignal,
): Promise<CheckoutAttemptReplacement> {
  if (!isUuid(attemptId)) {
    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_REQUEST",
      400,
    );
  }

  const normalizedAttemptId = attemptId.toLowerCase();

  signal?.throwIfAborted();

  const accessToken = await getCartAccessToken();

  // ==========================================================
  // BOUNDED AUTOMATIC RECOVERY
  // ==========================================================

  for (
    let attempt = 1;
    attempt <= MAX_ATTEMPTS;
    attempt++
  ) {
    signal?.throwIfAborted();

    try {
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

      // Always retry the original checkout attempt.
      //
      // The backend is responsible for registering
      // and returning the replacement attempt.
      //
      // Never generate replacement identifiers here.

      await wait(
        attempt * 2_000,
        signal,
      );
    }
  }

  throw new CheckoutRecoveryError(
    "CHECKOUT_RECOVERY_FAILED",
    500,
  );
}
