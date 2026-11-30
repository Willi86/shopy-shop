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

  previousAttemptId?: string;
  previousOrderId?: string;
};

export type CheckoutAttemptReplacement = {
  originalAttemptId: string;
  originalOrderId: string;
  replacementAttemptId: string;
};

type CheckoutAttemptErrorCode =
  | "STORAGE_UNAVAILABLE"
  | "INVALID_STORED_ATTEMPT"
  | "ATTEMPT_CONFLICT"
  | "ORDER_CONFLICT"
  | "INVALID_REPLACEMENT"
  | "REPLACEMENT_CONFLICT";

export class CheckoutAttemptError extends Error {
  readonly code: CheckoutAttemptErrorCode;

  constructor(code: CheckoutAttemptErrorCode) {
    super(
      code === "ATTEMPT_CONFLICT" ||
        code === "ORDER_CONFLICT" ||
        code === "REPLACEMENT_CONFLICT"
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

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    UUID_PATTERN.test(value)
  );
}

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

  if (
    !("attemptId" in value) ||
    !isUuid(value.attemptId) ||
    !("requestHash" in value) ||
    typeof value.requestHash !== "string" ||
    !HASH_PATTERN.test(value.requestHash) ||
    !("createdAt" in value) ||
    typeof value.createdAt !== "number" ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt <= 0
  ) {
    return false;
  }

  if (
    "orderId" in value &&
    !isUuid(value.orderId)
  ) {
    return false;
  }

  const hasPreviousAttempt = "previousAttemptId" in value;

  const hasPreviousOrder = "previousOrderId" in value;

  if (hasPreviousAttempt !== hasPreviousOrder) {
    return false;
  }

  if (hasPreviousAttempt && hasPreviousOrder) {
    if (
      !isUuid(value.previousAttemptId) ||
      !isUuid(value.previousOrderId) ||
      value.previousAttemptId.toLowerCase() ===
        value.attemptId.toLowerCase()
    ) {
      return false;
    }

    if (
      "orderId" in value &&
      isUuid(value.orderId) &&
      value.orderId.toLowerCase() ===
        value.previousOrderId.toLowerCase()
    ) {
      return false;
    }
  }

  return true;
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
  if (!isCheckoutAttempt(attempt)) {
    throw new CheckoutAttemptError(
      "INVALID_STORED_ATTEMPT",
    );
  }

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
    !isUuid(attemptId) ||
    !isUuid(orderId)
  ) {
    throw new CheckoutAttemptError(
      "ORDER_CONFLICT",
    );
  }

  const normalizedAttemptId = attemptId.toLowerCase();

  const normalizedOrderId = orderId.toLowerCase();

  const existingAttempt = getCheckoutAttempt();

  if (
    !existingAttempt ||
    existingAttempt.attemptId.toLowerCase() !==
      normalizedAttemptId
  ) {
    throw new CheckoutAttemptError(
      "ATTEMPT_CONFLICT",
    );
  }

  if (
    existingAttempt.orderId &&
    existingAttempt.orderId.toLowerCase() !==
      normalizedOrderId
  ) {
    throw new CheckoutAttemptError(
      "ORDER_CONFLICT",
    );
  }

  if (
    existingAttempt.previousOrderId?.toLowerCase() ===
      normalizedOrderId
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
// 9. APPLY SERVER-REGISTERED REPLACEMENT
// ============================================================

export function replaceCheckoutAttempt(
  replacement: CheckoutAttemptReplacement,
): CheckoutAttempt {
  // ----------------------------------------------------------
  // A. Validate server-provided identifiers
  // ----------------------------------------------------------

  if (
    !replacement ||
    !isUuid(replacement.originalAttemptId) ||
    !isUuid(replacement.originalOrderId) ||
    !isUuid(replacement.replacementAttemptId)
  ) {
    throw new CheckoutAttemptError(
      "INVALID_REPLACEMENT",
    );
  }

  const originalAttemptId = replacement.originalAttemptId.toLowerCase();

  const originalOrderId = replacement.originalOrderId.toLowerCase();

  const replacementAttemptId = replacement.replacementAttemptId.toLowerCase();

  if (originalAttemptId === replacementAttemptId) {
    throw new CheckoutAttemptError(
      "INVALID_REPLACEMENT",
    );
  }

  // ----------------------------------------------------------
  // B. Retrieve current checkout attempt
  // ----------------------------------------------------------

  const existingAttempt = getCheckoutAttempt();

  if (!existingAttempt) {
    throw new CheckoutAttemptError(
      "REPLACEMENT_CONFLICT",
    );
  }

  // ----------------------------------------------------------
  // C. Handle repeated recovery responses safely
  // ----------------------------------------------------------

  if (
    existingAttempt.attemptId.toLowerCase() ===
      replacementAttemptId
  ) {
    if (
      existingAttempt.previousAttemptId?.toLowerCase() !==
        originalAttemptId ||
      existingAttempt.previousOrderId?.toLowerCase() !==
        originalOrderId
    ) {
      throw new CheckoutAttemptError(
        "REPLACEMENT_CONFLICT",
      );
    }

    return existingAttempt;
  }

  // ----------------------------------------------------------
  // D. Verify original attempt identity
  // ----------------------------------------------------------

  if (
    existingAttempt.attemptId.toLowerCase() !==
      originalAttemptId
  ) {
    throw new CheckoutAttemptError(
      "REPLACEMENT_CONFLICT",
    );
  }

  // ----------------------------------------------------------
  // E. Verify original order identity
  // ----------------------------------------------------------

  if (
    existingAttempt.orderId?.toLowerCase() !==
      originalOrderId
  ) {
    throw new CheckoutAttemptError(
      "REPLACEMENT_CONFLICT",
    );
  }

  // ----------------------------------------------------------
  // F. Construct replacement attempt
  // ----------------------------------------------------------

  const nextAttempt: CheckoutAttempt = {
    attemptId: replacementAttemptId,

    requestHash: existingAttempt.requestHash,

    createdAt: Date.now(),

    previousAttemptId: originalAttemptId,

    previousOrderId: originalOrderId,
  };

  // ----------------------------------------------------------
  // G. Persist replacement before creating another order
  // ----------------------------------------------------------

  saveCheckoutAttempt(nextAttempt);

  return nextAttempt;
}

// ============================================================
// 10. COMPLETE MATCHING CHECKOUT ATTEMPT
// ============================================================

export function completeCheckoutAttempt(
  orderId: string,
): boolean {
  if (!isUuid(orderId)) {
    return false;
  }

  const existingAttempt = getCheckoutAttempt();

  if (
    !existingAttempt ||
    existingAttempt.orderId?.toLowerCase() !==
      orderId.toLowerCase()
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
