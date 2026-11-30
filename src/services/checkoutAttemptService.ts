import type { CreateOrderInput } from "./orderService";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const STORAGE_KEY = "sururhome:checkout-attempt:v1";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HASH_PATTERN = /^[a-f0-9]{64}$/;

// ============================================================
// 2. TYPES
// ============================================================

export type CheckoutAttempt = {
  attemptId: string;
  requestHash: string;
  createdAt: number;
  orderId?: string;
};

type CheckoutAttemptErrorCode =
  | "STORAGE_UNAVAILABLE"
  | "INVALID_STORED_ATTEMPT"
  | "ATTEMPT_CONFLICT"
  | "ORDER_CONFLICT";

export class CheckoutAttemptError extends Error {
  readonly code: CheckoutAttemptErrorCode;

  constructor(code: CheckoutAttemptErrorCode) {
    super(
      code === "ATTEMPT_CONFLICT" ||
        code === "ORDER_CONFLICT"
        ? "Kontakta oss så hjälper vi dig att fortsätta med din beställning."
        : "Kassan är tillfälligt otillgänglig. Försök igen om en liten stund.",
    );

    this.name = "CheckoutAttemptError";
    this.code = code;
  }
}

// ============================================================
// 3. VALIDATION
// ============================================================

function isCheckoutAttempt(
  value: unknown,
): value is CheckoutAttempt {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    return false;
  }

  return (
    "attemptId" in value &&
    typeof value.attemptId === "string" &&
    UUID_PATTERN.test(value.attemptId) &&
    "requestHash" in value &&
    typeof value.requestHash === "string" &&
    HASH_PATTERN.test(value.requestHash) &&
    "createdAt" in value &&
    typeof value.createdAt === "number" &&
    Number.isSafeInteger(value.createdAt) &&
    value.createdAt > 0 &&
    (
      !("orderId" in value) ||
      (
        typeof value.orderId === "string" &&
        UUID_PATTERN.test(value.orderId)
      )
    )
  );
}

// ============================================================
// 4. REQUEST FINGERPRINT
// ============================================================

async function createRequestHash(
  order: CreateOrderInput,
): Promise<string> {
  const canonicalRequest = {
    version: 1,

    customerName: order.customerName.trim(),

    customerEmail: order.customerEmail.trim(),

    customerAddress: order.customerAddress.trim(),

    postalCode: order.postalCode.replace(/\s/g, ""),

    city: order.city.trim(),

    shippingMethod: order.shippingMethod,

    pickupPointId: order.shippingMethod === "pickup"
      ? order.pickupPointId ?? null
      : null,

    items: order.items
      .map((item) => ({
        productId: item.product.id.toLowerCase(),

        quantity: item.quantity,
      }))
      .sort((first, second) =>
        first.productId.localeCompare(
          second.productId,
        )
      ),
  };

  const encodedRequest = new TextEncoder().encode(
    JSON.stringify(canonicalRequest),
  );

  const digest = await crypto.subtle.digest(
    "SHA-256",
    encodedRequest,
  );

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// ============================================================
// 5. READ EXISTING ATTEMPT
// ============================================================

export function getCheckoutAttempt(): CheckoutAttempt | null {
  let storedValue: string | null;

  try {
    storedValue = sessionStorage.getItem(
      STORAGE_KEY,
    );
  } catch {
    throw new CheckoutAttemptError(
      "STORAGE_UNAVAILABLE",
    );
  }

  if (storedValue === null) {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(storedValue);
  } catch {
    throw new CheckoutAttemptError(
      "INVALID_STORED_ATTEMPT",
    );
  }

  if (!isCheckoutAttempt(parsed)) {
    throw new CheckoutAttemptError(
      "INVALID_STORED_ATTEMPT",
    );
  }

  return parsed;
}

// ============================================================
// 6. PERSIST CHECKOUT ATTEMPT
// ============================================================

function saveCheckoutAttempt(
  attempt: CheckoutAttempt,
): void {
  try {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(attempt),
    );
  } catch {
    throw new CheckoutAttemptError(
      "STORAGE_UNAVAILABLE",
    );
  }
}

// ============================================================
// 7. CREATE OR RECOVER CHECKOUT ATTEMPT
// ============================================================

export async function getOrCreateCheckoutAttempt(
  order: CreateOrderInput,
): Promise<CheckoutAttempt> {
  const requestHash = await createRequestHash(order);

  const existingAttempt = getCheckoutAttempt();

  if (existingAttempt) {
    if (
      existingAttempt.requestHash !== requestHash
    ) {
      throw new CheckoutAttemptError(
        "ATTEMPT_CONFLICT",
      );
    }

    return existingAttempt;
  }

  const newAttempt: CheckoutAttempt = {
    attemptId: crypto.randomUUID(),

    requestHash,

    createdAt: Date.now(),
  };

  saveCheckoutAttempt(newAttempt);

  return newAttempt;
}

// ============================================================
// 8. ASSOCIATE ATTEMPT WITH CREATED ORDER
// ============================================================

export function bindCheckoutAttemptToOrder(
  attemptId: string,
  orderId: string,
): void {
  if (
    !UUID_PATTERN.test(attemptId) ||
    !UUID_PATTERN.test(orderId)
  ) {
    throw new CheckoutAttemptError(
      "ORDER_CONFLICT",
    );
  }

  const existingAttempt = getCheckoutAttempt();

  if (
    !existingAttempt ||
    existingAttempt.attemptId !== attemptId
  ) {
    throw new CheckoutAttemptError(
      "ATTEMPT_CONFLICT",
    );
  }

  const normalizedOrderId = orderId.toLowerCase();

  if (
    existingAttempt.orderId &&
    existingAttempt.orderId !== normalizedOrderId
  ) {
    throw new CheckoutAttemptError(
      "ORDER_CONFLICT",
    );
  }

  saveCheckoutAttempt({
    ...existingAttempt,

    orderId: normalizedOrderId,
  });
}

// ============================================================
// 9. COMPLETE MATCHING CHECKOUT ATTEMPT
// ============================================================

export function completeCheckoutAttempt(
  orderId: string,
): boolean {
  if (!UUID_PATTERN.test(orderId)) {
    return false;
  }

  const existingAttempt = getCheckoutAttempt();

  if (
    !existingAttempt ||
    existingAttempt.orderId !== orderId.toLowerCase()
  ) {
    return false;
  }

  try {
    sessionStorage.removeItem(STORAGE_KEY);

    return true;
  } catch {
    throw new CheckoutAttemptError(
      "STORAGE_UNAVAILABLE",
    );
  }
}
