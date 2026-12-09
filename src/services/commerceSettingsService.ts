import {
  isCurrency,
  isMoney,
  STORE_COUNTRY,
  STORE_LOCALE,
} from "../lib/commerce";

import type {
  CommerceSettings,
  CommerceShippingSettings,
  ShippingMethodSettings,
} from "../types/commerce";

// ============================================================
// SURURHOME
// Public commerce settings service
// ============================================================

// ============================================================
// 1. CONFIGURATION
// ============================================================

const API_BASE_URL = (
  import.meta.env.VITE_API_URL ||
  "http://localhost:3001"
).replace(/\/+$/, "");

const COMMERCE_SETTINGS_URL = `${API_BASE_URL}/api/commerce/settings`;

const REQUEST_TIMEOUT_MS = 15_000;

const MAX_REQUEST_ATTEMPTS = 3;

const RETRY_DELAYS_MS = [500, 1_000] as const;

const RETRYABLE_HTTP_STATUSES = new Set([
  408,
  500,
  502,
  503,
  504,
]);

// ============================================================
// 2. ERROR HANDLING
// ============================================================

export type CommerceSettingsErrorCode =
  | "FETCH_FAILED"
  | "COMMERCE_UNAVAILABLE"
  | "INVALID_RESPONSE"
  | "REQUEST_TIMEOUT"
  | "REQUEST_ABORTED";

export class CommerceSettingsError extends Error {
  readonly code: CommerceSettingsErrorCode;

  constructor(
    code: CommerceSettingsErrorCode,
    message: string,
  ) {
    super(message);

    this.name = "CommerceSettingsError";
    this.code = code;
  }
}

class RetryableCommerceSettingsError extends CommerceSettingsError {
  constructor(
    code: CommerceSettingsErrorCode,
    message: string,
  ) {
    super(code, message);
  }
}

function createAbortedError(): CommerceSettingsError {
  return new CommerceSettingsError(
    "REQUEST_ABORTED",
    "La solicitud ha sido cancelada.",
  );
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortedError();
  }
}

// ============================================================
// 3. ABORTABLE RETRY DELAY
// ============================================================

function waitForRetry(
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortedError());

      return;
    }

    function cleanup(): void {
      signal?.removeEventListener("abort", handleAbort);
    }

    function handleAbort(): void {
      globalThis.clearTimeout(timeout);

      cleanup();

      reject(createAbortedError());
    }

    const timeout = globalThis.setTimeout(() => {
      cleanup();

      resolve();
    }, delayMs);

    signal?.addEventListener(
      "abort",
      handleAbort,
      { once: true },
    );
  });
}

// ============================================================
// 4. RUNTIME VALIDATION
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

function isValidCarrier(
  value: unknown,
): value is string | null {
  return (
    value === null ||
    (
      typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= 100
    )
  );
}

function invalidResponse(): never {
  throw new CommerceSettingsError(
    "INVALID_RESPONSE",
    "La configuración de la tienda no es válida.",
  );
}

// ============================================================
// 5. SHIPPING METHOD VALIDATION
// ============================================================

function parseShippingMethod(
  value: unknown,
): ShippingMethodSettings {
  if (!isRecord(value)) {
    return invalidResponse();
  }

  const {
    enabled,
    price,
  } = value;

  if (
    typeof enabled !== "boolean" ||
    typeof price !== "number" ||
    !isMoney(price)
  ) {
    return invalidResponse();
  }

  return Object.freeze({
    enabled,
    price,
  });
}

// ============================================================
// 6. SHIPPING SETTINGS VALIDATION
// ============================================================

function parseShippingSettings(
  value: unknown,
): CommerceShippingSettings {
  if (!isRecord(value)) {
    return invalidResponse();
  }

  const {
    carrier,
    freeShippingThreshold,
    methods,
  } = value;

  if (
    !isValidCarrier(carrier) ||
    typeof freeShippingThreshold !== "number" ||
    !isMoney(freeShippingThreshold) ||
    freeShippingThreshold <= 0 ||
    !isRecord(methods)
  ) {
    return invalidResponse();
  }

  const home = parseShippingMethod(
    methods.home,
  );

  const pickup = parseShippingMethod(
    methods.pickup,
  );

  return Object.freeze({
    carrier,

    freeShippingThreshold,

    methods: Object.freeze({
      home,
      pickup,
    }),
  });
}

// ============================================================
// 7. COMMERCE SETTINGS VALIDATION
// ============================================================

function parseCommerceSettings(
  value: unknown,
): CommerceSettings {
  if (!isRecord(value)) {
    return invalidResponse();
  }

  const {
    currency,
    locale,
    marketCountry,
    shipping,
  } = value;

  if (
    !isCurrency(currency) ||
    locale !== STORE_LOCALE ||
    marketCountry !== STORE_COUNTRY
  ) {
    return invalidResponse();
  }

  return Object.freeze({
    currency,

    locale,

    marketCountry,

    shipping: parseShippingSettings(
      shipping,
    ),
  });
}

// ============================================================
// 8. SINGLE COMMERCE SETTINGS REQUEST
// ============================================================

async function requestCommerceSettings(
  signal?: AbortSignal,
): Promise<CommerceSettings> {
  assertNotAborted(signal);

  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  const requestSignal = signal
    ? AbortSignal.any([
      signal,
      timeoutSignal,
    ])
    : timeoutSignal;

  try {
    const response = await fetch(
      COMMERCE_SETTINGS_URL,
      {
        method: "GET",

        headers: {
          Accept: "application/json",
        },

        credentials: "omit",

        cache: "no-store",

        signal: requestSignal,
      },
    );

    assertNotAborted(signal);

    // --------------------------------------------------------
    // A. Temporary backend failures
    // --------------------------------------------------------

    if (response.status === 503) {
      throw new RetryableCommerceSettingsError(
        "COMMERCE_UNAVAILABLE",
        "La configuración de la tienda no está disponible en este momento.",
      );
    }

    if (
      RETRYABLE_HTTP_STATUSES.has(response.status)
    ) {
      throw new RetryableCommerceSettingsError(
        "FETCH_FAILED",
        "No hemos podido cargar la configuración de la tienda.",
      );
    }

    // --------------------------------------------------------
    // B. Non-retryable HTTP errors
    // --------------------------------------------------------

    if (!response.ok) {
      throw new CommerceSettingsError(
        "FETCH_FAILED",
        "No hemos podido cargar la configuración de la tienda.",
      );
    }

    // --------------------------------------------------------
    // C. Validate response content type
    // --------------------------------------------------------

    const contentType = response.headers.get("content-type");

    if (
      !contentType
        ?.toLowerCase()
        .includes("application/json")
    ) {
      return invalidResponse();
    }

    // --------------------------------------------------------
    // D. Parse response body
    // --------------------------------------------------------

    let payload: unknown;

    try {
      payload = await response.json();
    } catch (error) {
      if (requestSignal.aborted) {
        throw error;
      }

      if (error instanceof TypeError) {
        throw new RetryableCommerceSettingsError(
          "FETCH_FAILED",
          "No hemos podido recibir la configuración de la tienda.",
        );
      }

      return invalidResponse();
    }

    assertNotAborted(signal);

    // --------------------------------------------------------
    // E. Preserve strict runtime validation
    // --------------------------------------------------------

    return parseCommerceSettings(payload);
  } catch (error) {
    // Explicit cancellation must never trigger a retry.

    if (signal?.aborted) {
      throw createAbortedError();
    }

    // Each request receives its own timeout.

    if (timeoutSignal.aborted) {
      throw new RetryableCommerceSettingsError(
        "REQUEST_TIMEOUT",
        "La tienda está tardando demasiado en responder. Inténtalo de nuevo.",
      );
    }

    if (
      error instanceof CommerceSettingsError
    ) {
      throw error;
    }

    // Fetch network failures may be temporary.

    if (error instanceof TypeError) {
      throw new RetryableCommerceSettingsError(
        "FETCH_FAILED",
        "No hemos podido conectar con la tienda. Inténtalo de nuevo.",
      );
    }

    throw new CommerceSettingsError(
      "FETCH_FAILED",
      "No hemos podido conectar con la tienda. Inténtalo de nuevo.",
    );
  }
}

// ============================================================
// 9. PUBLIC COMMERCE SETTINGS SERVICE
// ============================================================

export async function getCommerceSettings(
  signal?: AbortSignal,
): Promise<CommerceSettings> {
  for (
    let attempt = 0;
    attempt < MAX_REQUEST_ATTEMPTS;
    attempt += 1
  ) {
    assertNotAborted(signal);

    try {
      return await requestCommerceSettings(signal);
    } catch (error) {
      assertNotAborted(signal);

      const isRetryable = error instanceof RetryableCommerceSettingsError;

      const hasRemainingAttempts = attempt + 1 < MAX_REQUEST_ATTEMPTS;

      if (
        !isRetryable ||
        !hasRemainingAttempts
      ) {
        throw error;
      }

      const retryDelay = RETRY_DELAYS_MS[attempt] ?? 1_000;

      await waitForRetry(
        retryDelay,
        signal,
      );
    }
  }

  throw new CommerceSettingsError(
    "FETCH_FAILED",
    "No hemos podido cargar la configuración de la tienda.",
  );
}
