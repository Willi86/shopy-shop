import type { CreateOrderResult } from "./orderService";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const API_URL = (
  import.meta.env.VITE_API_URL || "http://localhost:3001"
).replace(/\/+$/, "");

const STORAGE_PREFIX = "sururhome:checkout:v1:";

const AUTHORIZATION_LIFETIME_MS = 24 * 60 * 60 * 1000;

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
  currency: "sek";
  status: StripePaymentStatus;
  paidAt: string | null;
};

export class StripeCheckoutError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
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
    Number.isFinite(value.storedAt) &&
    value.storedAt > 0
  );
}

// ============================================================
// 4. SHARED API REQUEST
// ============================================================

async function postJson(
  path: string,
  body: Record<string, unknown>,
  fallbackError: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${API_URL}${path}`, {
    method: "POST",

    credentials: "include",

    cache: "no-store",

    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },

    body: JSON.stringify(body),

    signal,
  });

  const contentType =
    response.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    throw new StripeCheckoutError(
      "Servern skickade ett oväntat svar. Kontrollera API-servern.",
      response.status,
    );
  }

  const result: unknown = await response.json();

  if (!isRecord(result)) {
    throw new StripeCheckoutError(
      "Servern returnerade ett ogiltigt betalningssvar.",
      response.status,
    );
  }

  if (!response.ok) {
    throw new StripeCheckoutError(
      typeof result.error === "string" && result.error
        ? result.error
        : fallbackError,
      response.status,
    );
  }

  return result;
}

// ============================================================
// 5. TEMPORARY CHECKOUT AUTHORIZATION STORAGE
// ============================================================

function getStorageKey(sessionId: string): string {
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

    if (!key || !key.startsWith(STORAGE_PREFIX)) {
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
// 6. SAVE CHECKOUT AUTHORIZATION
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
    throw new Error(
      "Ogiltig betalningsinformation.",
    );
  }

  try {
    removeExpiredAuthorizations();

    window.sessionStorage.setItem(
      getStorageKey(sessionId),
      JSON.stringify(authorization),
    );
  } catch {
    throw new Error(
      "Kunde inte spara betalningsinformationen. " +
        "Kontrollera att webbläsaren tillåter sessionslagring.",
    );
  }
}

// ============================================================
// 7. READ CHECKOUT AUTHORIZATION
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
// 8. CLEAR CHECKOUT AUTHORIZATION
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
// 9. CREATE STRIPE CHECKOUT SESSION
// ============================================================

export async function createStripeCheckout({
  orderId,
  checkoutToken,
}: CheckoutCredentials): Promise<StripeCheckoutResponse> {
  if (
    !isValidOrderId(orderId) ||
    !isValidCheckoutToken(checkoutToken)
  ) {
    throw new Error(
      "Ogiltig betalningsinformation.",
    );
  }

  const result = await postJson(
    "/api/stripe/checkout",
    {
      orderId,
      checkoutToken,
    },
    "Kunde inte starta Stripe-betalningen.",
  );

  const { sessionId, url } = result;

  if (
    !isValidSessionId(sessionId) ||
    typeof url !== "string"
  ) {
    throw new Error(
      "Stripe Checkout-svaret saknar sessionsinformation.",
    );
  }

  let checkoutUrl: URL;

  try {
    checkoutUrl = new URL(url);
  } catch {
    throw new Error(
      "Servern returnerade en ogiltig Stripe Checkout-adress.",
    );
  }

  if (
    checkoutUrl.protocol !== "https:" ||
    checkoutUrl.hostname !== "checkout.stripe.com" ||
    checkoutUrl.username ||
    checkoutUrl.password ||
    checkoutUrl.port
  ) {
    throw new Error(
      "Servern returnerade en ogiltig Stripe Checkout-adress.",
    );
  }

  return {
    sessionId,
    url: checkoutUrl.href,
  };
}

// ============================================================
// 10. SECURE STRIPE PAYMENT STATUS
// ============================================================

export async function getStripeCheckoutStatus(
  sessionId: string,
  signal?: AbortSignal,
): Promise<StripeCheckoutStatusResponse> {
  if (!isValidSessionId(sessionId)) {
    throw new StripeCheckoutError(
      "Ogiltig betalningssession.",
      400,
    );
  }

  const authorization =
    getCheckoutAuthorization(sessionId);

  if (!authorization) {
    throw new StripeCheckoutError(
      "Betalningsinformationen saknas eller har gått ut.",
      403,
    );
  }

  const result = await postJson(
    "/api/stripe/checkout/status",
    {
      orderId: authorization.orderId,
      checkoutToken: authorization.checkoutToken,
      sessionId: authorization.sessionId,
    },
    "Kunde inte verifiera betalningen.",
    signal,
  );

  const {
    orderId,
    amount,
    currency,
    status,
    paidAt,
  } = result;

  if (
    !isValidOrderId(orderId) ||
    orderId !== authorization.orderId ||
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount < 1 ||
    currency !== "sek" ||
    !isPaymentStatus(status) ||
    !isValidPaidAt(paidAt) ||
    (status === "paid" && paidAt === null)
  ) {
    throw new StripeCheckoutError(
      "Servern returnerade en ogiltig betalningsstatus.",
      502,
    );
  }

  return {
    orderId,
    amount,
    currency,
    status,
    paidAt,
  };
}