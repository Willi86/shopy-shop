import { isMoney, isStripeCurrency } from "../lib/commerce";

import type { StripeCurrency } from "../lib/commerce";
import type { CreateOrderResult } from "./orderService";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const API_URL = (
  import.meta.env.VITE_API_URL ||
  "http://localhost:3001"
).replace(/\/+$/, "");

const STORAGE_PREFIX = "sururhome:checkout:v1:";

const AUTHORIZATION_LIFETIME_MS = 24 * 60 * 60 * 1000;

const REQUEST_TIMEOUT_MS = 30_000;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

const SESSION_PATTERN = /^cs_test_[a-zA-Z0-9]+$/;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================
// 2. TYPES
// ============================================================

export type CheckoutCredentials = Pick<
  CreateOrderResult,
  "orderId" | "checkoutToken"
>;

export type StripeCheckoutResponse = {
  sessionId: string;
  url: string;
};

export type CheckoutAuthorization = CheckoutCredentials & {
  sessionId: string;
  storedAt: number;
};

export type StripePaymentStatus =
  | "pending"
  | "processing"
  | "paid"
  | "expired"
  | "failed"
  | "cancelled"
  | "refunded"
  | "partially_refunded";

export type StripeCheckoutStatusResponse = {
  orderId: string;
  amount: number;
  currency: StripeCurrency;
  status: StripePaymentStatus;
  paidAt: string | null;
};

export class StripeCheckoutError extends Error {
  readonly statusCode: number;

  constructor(
    message: string,
    statusCode: number,
  ) {
    super(message);

    this.name = "StripeCheckoutError";

    this.statusCode = statusCode;
  }
}

// ============================================================
// 3. VALIDATION HELPERS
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

function isValidOrderId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    UUID_PATTERN.test(value)
  );
}

function isValidCheckoutToken(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    TOKEN_PATTERN.test(value)
  );
}

function isValidSessionId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    SESSION_PATTERN.test(value)
  );
}

function isPaymentStatus(
  value: unknown,
): value is StripePaymentStatus {
  switch (value) {
    case "pending":
    case "processing":
    case "paid":
    case "expired":
    case "failed":
    case "cancelled":
    case "refunded":
    case "partially_refunded":
      return true;

    default:
      return false;
  }
}

function isValidPaidAt(
  value: unknown,
): value is string | null {
  return (
    value === null ||
    (
      typeof value === "string" &&
      Number.isFinite(Date.parse(value))
    )
  );
}

function isCheckoutAuthorization(
  value: unknown,
): value is CheckoutAuthorization {
  if (!isRecord(value)) {
    return false;
  }

  return (
    isValidOrderId(value.orderId) &&
    isValidCheckoutToken(value.checkoutToken) &&
    isValidSessionId(value.sessionId) &&
    typeof value.storedAt === "number" &&
    Number.isSafeInteger(value.storedAt) &&
    value.storedAt > 0
  );
}

// ============================================================
// 4. CUSTOMER-FRIENDLY API ERRORS
// ============================================================

function getApiErrorMessage(
  statusCode: number,
  fallbackError: string,
): string {
  switch (statusCode) {
    case 401:
    case 403:
      return "No hemos podido verificar tu sesión de compra. Vuelve a tu pedido para continuar.";

    case 404:
      return "No hemos podido encontrar tu sesión de pago.";

    case 409:
      return "El estado de tu pedido ha cambiado. Comprueba tu pedido antes de continuar.";

    case 408:
      return "Estamos tardando más de lo habitual. Inténtalo de nuevo en unos instantes.";

    case 429:
      return "Espera unos instantes antes de volver a intentarlo.";

    default:
      if (statusCode >= 500) {
        return "El servicio de pago no está disponible temporalmente. Inténtalo de nuevo en unos instantes.";
      }

      return fallbackError;
  }
}

// ============================================================
// 5. SHARED API REQUEST
// ============================================================

async function postJson(
  path: string,
  body: Record<string, unknown>,
  fallbackError: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();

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
      `${API_URL}${path}`,
      {
        method: "POST",

        credentials: "include",

        cache: "no-store",

        headers: {
          "Content-Type": "application/json",

          Accept: "application/json",
        },

        body: JSON.stringify(body),

        signal: requestSignal,
      },
    );
  } catch {
    signal?.throwIfAborted();

    if (timeoutSignal.aborted) {
      throw new StripeCheckoutError(
        "Estamos tardando más de lo habitual en conectar con el servicio de pago.",
        408,
      );
    }

    throw new StripeCheckoutError(
      "No hemos podido conectar con el servicio de pago. Comprueba tu conexión e inténtalo de nuevo.",
      0,
    );
  }

  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();

  if (!contentType.includes("application/json")) {
    throw new StripeCheckoutError(
      getApiErrorMessage(
        response.status,
        "No hemos podido verificar la respuesta del servicio de pago.",
      ),
      response.ok ? 502 : response.status,
    );
  }

  let result: unknown;

  try {
    result = await response.json();
  } catch {
    signal?.throwIfAborted();

    if (timeoutSignal.aborted) {
      throw new StripeCheckoutError(
        "Estamos tardando más de lo habitual en verificar tu pago.",
        408,
      );
    }

    throw new StripeCheckoutError(
      getApiErrorMessage(
        response.status,
        "No hemos podido verificar la respuesta del servicio de pago.",
      ),
      response.ok ? 502 : response.status,
    );
  }

  signal?.throwIfAborted();

  if (!response.ok) {
    throw new StripeCheckoutError(
      getApiErrorMessage(
        response.status,
        fallbackError,
      ),
      response.status,
    );
  }

  if (!isRecord(result)) {
    throw new StripeCheckoutError(
      "No hemos podido verificar la información de tu pago.",
      502,
    );
  }

  return result;
}

// ============================================================
// 6. TEMPORARY CHECKOUT AUTHORIZATION STORAGE
// ============================================================

function getStorageKey(
  sessionId: string,
): string {
  return `${STORAGE_PREFIX}${sessionId}`;
}

function isAuthorizationExpired(
  authorization: CheckoutAuthorization,
): boolean {
  const age = Date.now() - authorization.storedAt;

  return (
    age < 0 ||
    age >= AUTHORIZATION_LIFETIME_MS
  );
}

function removeExpiredAuthorizations(): void {
  const storage = window.sessionStorage;

  for (
    let index = storage.length - 1;
    index >= 0;
    index--
  ) {
    const key = storage.key(index);

    if (
      !key ||
      !key.startsWith(STORAGE_PREFIX)
    ) {
      continue;
    }

    const raw = storage.getItem(key);

    if (!raw) {
      storage.removeItem(key);

      continue;
    }

    try {
      const parsed: unknown = JSON.parse(raw);

      if (
        !isCheckoutAuthorization(parsed) ||
        isAuthorizationExpired(parsed) ||
        key !== getStorageKey(parsed.sessionId)
      ) {
        storage.removeItem(key);
      }
    } catch {
      storage.removeItem(key);
    }
  }
}

// ============================================================
// 7. SAVE CHECKOUT AUTHORIZATION
// ============================================================

export function saveCheckoutAuthorization({
  orderId,
  checkoutToken,
  sessionId,
}: CheckoutCredentials & {
  sessionId: string;
}): void {
  const authorization: CheckoutAuthorization = {
    orderId,

    checkoutToken,

    sessionId,

    storedAt: Date.now(),
  };

  if (!isCheckoutAuthorization(authorization)) {
    throw new StripeCheckoutError(
      "No hemos podido verificar la información de tu pago.",
      400,
    );
  }

  try {
    removeExpiredAuthorizations();

    window.sessionStorage.setItem(
      getStorageKey(sessionId),
      JSON.stringify(authorization),
    );
  } catch {
    throw new StripeCheckoutError(
      "No hemos podido guardar tu sesión de pago. Comprueba que tu navegador permite el almacenamiento de sesiones.",
      0,
    );
  }
}

// ============================================================
// 8. READ CHECKOUT AUTHORIZATION
// ============================================================

export function getCheckoutAuthorization(
  sessionId: string,
): CheckoutAuthorization | null {
  if (!isValidSessionId(sessionId)) {
    return null;
  }

  try {
    removeExpiredAuthorizations();

    const raw = window.sessionStorage.getItem(
      getStorageKey(sessionId),
    );

    if (!raw) {
      return null;
    }

    const parsed: unknown = JSON.parse(raw);

    if (
      !isCheckoutAuthorization(parsed) ||
      parsed.sessionId !== sessionId ||
      isAuthorizationExpired(parsed)
    ) {
      clearCheckoutAuthorization(sessionId);

      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

// ============================================================
// 9. CLEAR CHECKOUT AUTHORIZATION
// ============================================================

export function clearCheckoutAuthorization(
  sessionId: string,
): void {
  if (!isValidSessionId(sessionId)) {
    return;
  }

  try {
    window.sessionStorage.removeItem(
      getStorageKey(sessionId),
    );
  } catch {
    // Storage may be unavailable.
    // Do not interrupt a confirmed payment.
  }
}

// ============================================================
// 10. CREATE STRIPE CHECKOUT SESSION
// ============================================================

export async function createStripeCheckout({
  orderId,
  checkoutToken,
}: CheckoutCredentials): Promise<StripeCheckoutResponse> {
  if (
    !isValidOrderId(orderId) ||
    !isValidCheckoutToken(checkoutToken)
  ) {
    throw new StripeCheckoutError(
      "No hemos podido verificar la información de tu pedido.",
      400,
    );
  }

  const result = await postJson(
    "/api/stripe/checkout",
    {
      orderId: orderId.toLowerCase(),

      checkoutToken,
    },
    "No hemos podido iniciar el pago. Inténtalo de nuevo.",
  );

  const { sessionId, url } = result;

  if (
    !isValidSessionId(sessionId) ||
    typeof url !== "string"
  ) {
    throw new StripeCheckoutError(
      "No hemos podido verificar tu sesión de pago.",
      502,
    );
  }

  let checkoutUrl: URL;

  try {
    checkoutUrl = new URL(url);
  } catch {
    throw new StripeCheckoutError(
      "No hemos podido verificar la dirección segura de pago.",
      502,
    );
  }

  // Only allow the official Stripe Checkout host.
  //
  // Never redirect customers to an arbitrary URL
  // returned by an unexpected API response.

  if (
    checkoutUrl.protocol !== "https:" ||
    checkoutUrl.hostname !== "checkout.stripe.com" ||
    checkoutUrl.username ||
    checkoutUrl.password ||
    checkoutUrl.port
  ) {
    throw new StripeCheckoutError(
      "No hemos podido verificar la dirección segura de pago.",
      502,
    );
  }

  return {
    sessionId,

    url: checkoutUrl.href,
  };
}

// ============================================================
// 11. SECURE STRIPE PAYMENT STATUS
// ============================================================

export async function getStripeCheckoutStatus(
  sessionId: string,
  signal?: AbortSignal,
): Promise<StripeCheckoutStatusResponse> {
  signal?.throwIfAborted();

  if (!isValidSessionId(sessionId)) {
    throw new StripeCheckoutError(
      "La sesión de pago no es válida.",
      400,
    );
  }

  const authorization = getCheckoutAuthorization(sessionId);

  if (!authorization) {
    throw new StripeCheckoutError(
      "Tu sesión de pago ha caducado o no está disponible.",
      403,
    );
  }

  const result = await postJson(
    "/api/stripe/checkout/status",
    {
      orderId: authorization.orderId.toLowerCase(),

      checkoutToken: authorization.checkoutToken,

      sessionId: authorization.sessionId,
    },
    "No hemos podido verificar el estado de tu pago.",
    signal,
  );

  const {
    orderId,
    amount,
    currency,
    status,
    paidAt,
  } = result;

  // ----------------------------------------------------------
  // A. Verify order identity
  // ----------------------------------------------------------

  if (
    !isValidOrderId(orderId) ||
    orderId.toLowerCase() !==
      authorization.orderId.toLowerCase()
  ) {
    throw new StripeCheckoutError(
      "No hemos podido verificar la referencia de tu pedido.",
      502,
    );
  }

  // ----------------------------------------------------------
  // B. Verify authoritative monetary information
  // ----------------------------------------------------------

  if (
    !isMoney(amount) ||
    amount <= 0 ||
    !isStripeCurrency(currency)
  ) {
    throw new StripeCheckoutError(
      "No hemos podido verificar el importe de tu pedido.",
      502,
    );
  }

  // ----------------------------------------------------------
  // C. Verify payment status
  // ----------------------------------------------------------

  if (
    !isPaymentStatus(status) ||
    !isValidPaidAt(paidAt) ||
    (
      status === "paid" &&
      paidAt === null
    )
  ) {
    throw new StripeCheckoutError(
      "No hemos podido verificar el estado de tu pago.",
      502,
    );
  }

  // ----------------------------------------------------------
  // D. Return validated payment status
  // ----------------------------------------------------------

  return {
    orderId: orderId.toLowerCase(),

    amount,

    currency,

    status,

    paidAt,
  };
}
