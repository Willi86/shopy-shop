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

export class CheckoutRecoveryError extends Error {
  readonly code: string;

  readonly statusCode: number;

  readonly retryable: boolean;

  constructor(
    code: string,
    statusCode: number,
    retryable = false,
  ) {
    super(
      "Kassan är tillfälligt otillgänglig. Försök igen om en liten stund.",
    );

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
    typeof value.code === "string"
  ) {
    return value.code;
  }

  return "CHECKOUT_RECOVERY_FAILED";
}

// ============================================================
// 4. AUTHENTICATED CART SESSION
// ============================================================

async function getCartAccessToken(): Promise<string> {
  await ensureCartSession();

  const { data, error } = await supabase.auth.getSession();

  if (
    error ||
    !data.session?.access_token
  ) {
    throw new CheckoutRecoveryError(
      "CART_AUTH_REQUIRED",
      401,
    );
  }

  return data.session.access_token;
}

// ============================================================
// 5. RETRY DELAY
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

  try {
    response = await fetch(
      `${API_URL}/api/checkout/recover`,
      {
        method: "POST",

        credentials: "include",

        cache: "no-store",

        headers: {
          "Content-Type": "application/json",

          Authorization: `Bearer ${accessToken}`,
        },

        body: JSON.stringify({
          attemptId,
        }),

        signal: requestSignal,
      },
    );
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }

    throw new CheckoutRecoveryError(
      "RECOVERY_CONNECTION_FAILED",
      0,
      true,
    );
  }

  let payload: unknown;

  try {
    payload = await response.json();
  } catch {
    if (signal?.aborted) {
      signal.throwIfAborted();
    }

    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_RESPONSE",
      response.status,
      response.status >= 500 ||
        timeoutSignal.aborted,
    );
  }

  // ----------------------------------------------------------
  // Handle backend errors
  // ----------------------------------------------------------

  if (!response.ok) {
    const code = getErrorCode(payload);

    const retryable = response.status === 408 ||
      response.status === 429 ||
      response.status >= 500;

    throw new CheckoutRecoveryError(
      code,
      response.status,
      retryable,
    );
  }

  // ----------------------------------------------------------
  // Validate successful recovery response
  // ----------------------------------------------------------

  if (!isRecoveryResponse(payload)) {
    throw new CheckoutRecoveryError(
      "INVALID_RECOVERY_RESPONSE",
      response.status,
    );
  }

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
      if (signal?.aborted) {
        throw error;
      }

      if (
        !(error instanceof CheckoutRecoveryError) ||
        !error.retryable ||
        attempt === MAX_ATTEMPTS
      ) {
        throw error;
      }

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
