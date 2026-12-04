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

// ============================================================
// 3. RUNTIME VALIDATION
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
// 4. SHIPPING METHOD VALIDATION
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
// 5. SHIPPING SETTINGS VALIDATION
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
// 6. COMMERCE SETTINGS VALIDATION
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
// 7. FETCH PUBLIC COMMERCE SETTINGS
// ============================================================

export async function getCommerceSettings(
  signal?: AbortSignal,
): Promise<CommerceSettings> {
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

    if (response.status === 503) {
      throw new CommerceSettingsError(
        "COMMERCE_UNAVAILABLE",
        "La configuración de la tienda no está disponible en este momento.",
      );
    }

    if (!response.ok) {
      throw new CommerceSettingsError(
        "FETCH_FAILED",
        "No hemos podido cargar la configuración de la tienda.",
      );
    }

    const contentType = response.headers.get("content-type");

    if (
      !contentType
        ?.toLowerCase()
        .includes("application/json")
    ) {
      return invalidResponse();
    }

    let payload: unknown;

    try {
      payload = await response.json();
    } catch (error) {
      if (requestSignal.aborted) {
        throw error;
      }

      return invalidResponse();
    }

    return parseCommerceSettings(
      payload,
    );
  } catch (error) {
    if (signal?.aborted) {
      throw new CommerceSettingsError(
        "REQUEST_ABORTED",
        "La solicitud ha sido cancelada.",
      );
    }

    if (timeoutSignal.aborted) {
      throw new CommerceSettingsError(
        "REQUEST_TIMEOUT",
        "La tienda está tardando demasiado en responder. Inténtalo de nuevo.",
      );
    }

    if (
      error instanceof CommerceSettingsError
    ) {
      throw error;
    }

    throw new CommerceSettingsError(
      "FETCH_FAILED",
      "No hemos podido conectar con la tienda. Inténtalo de nuevo.",
    );
  }
}
