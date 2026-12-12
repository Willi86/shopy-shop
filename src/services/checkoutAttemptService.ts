import { isCurrency, isMoney } from "../lib/commerce";

import type { CreateOrderInput } from "./orderService";

// ============================================================
// SURURHOME
// Persistent checkout attempt management
// ============================================================

// ============================================================
// 1. CONFIGURATION
// ============================================================

const STORAGE_KEY = "sururhome:checkout-attempt:v1";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HASH_PATTERN = /^[a-f0-9]{64}$/;

const SPANISH_POSTAL_CODE_PATTERN = /^(?:0[1-9]|[1-4]\d|5[0-2])\d{3}$/;

const EXCLUDED_DELIVERY_PROVINCES = new Set([
  "07",
  "35",
  "38",
  "51",
  "52",
]);

const MAX_CART_ITEMS = 100;

const MAX_ITEM_QUANTITY = 100;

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

export type CheckoutAttemptRetirement = {
  originalAttemptId: string;

  replacementAttemptId: string;
};

export type CheckoutAttemptPreparation = {
  status: "ready" | "recovery_required";

  attempt: CheckoutAttempt;
};

export type CheckoutAttemptStaleReplacement = {
  originalAttemptId: string;

  replacementAttemptId: string;
};

export type CheckoutAttemptTransition =
  | (CheckoutAttemptReplacement & {
    status: "recovered";
  })
  | (CheckoutAttemptRetirement & {
    status: "retired";
  })
  | (CheckoutAttemptStaleReplacement & {
    status: "stale_replaced";
  })
  | (CheckoutAttemptStaleReplacement & {
    status: "guest_replaced";
  });

type CheckoutAttemptErrorCode =
  | "STORAGE_UNAVAILABLE"
  | "INVALID_STORED_ATTEMPT"
  | "ATTEMPT_CONFLICT"
  | "ORDER_CONFLICT"
  | "INVALID_REPLACEMENT"
  | "REPLACEMENT_CONFLICT"
  | "INVALID_CHECKOUT"
  | "INVALID_CART"
  | "INVALID_CURRENCY"
  | "INVALID_POSTAL_CODE"
  | "SHIPPING_UNAVAILABLE"
  | "CRYPTO_UNAVAILABLE";

// ============================================================
// 3. CUSTOMER-FRIENDLY ERROR MESSAGES
// ============================================================

const ERROR_MESSAGES: Record<
  CheckoutAttemptErrorCode,
  string
> = {
  STORAGE_UNAVAILABLE: "No hemos podido guardar tu sesión de compra.",

  INVALID_STORED_ATTEMPT: "No hemos podido verificar tu compra anterior.",

  ATTEMPT_CONFLICT: "Necesitamos actualizar tu sesión de compra.",

  ORDER_CONFLICT: "No hemos podido verificar tu pedido.",

  INVALID_REPLACEMENT: "No hemos podido recuperar tu compra.",

  REPLACEMENT_CONFLICT:
    "No hemos podido verificar la recuperación de tu pedido.",

  INVALID_CHECKOUT: "Comprueba tus datos antes de continuar.",

  INVALID_CART: "Revisa los productos de tu carrito.",

  INVALID_CURRENCY: "Actualiza tu carrito para continuar.",

  INVALID_POSTAL_CODE: "Introduce un código postal español válido.",

  SHIPPING_UNAVAILABLE:
    "Solo realizamos envíos a domicilio en España peninsular.",

  CRYPTO_UNAVAILABLE: "Utiliza un navegador actualizado y una conexión segura.",
};

// ============================================================
// 4. STRUCTURED ERROR
// ============================================================

export class CheckoutAttemptError extends Error {
  readonly code: CheckoutAttemptErrorCode;

  constructor(code: CheckoutAttemptErrorCode) {
    super(ERROR_MESSAGES[code]);

    this.name = "CheckoutAttemptError";

    this.code = code;
  }
}

// ============================================================
// 5. VALIDATION HELPERS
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

  // A retired attempt has a previous attempt ID
  // but does not have a previous order ID.

  if ("previousAttemptId" in value) {
    if (
      !isUuid(value.previousAttemptId) ||
      value.previousAttemptId.toLowerCase() ===
        value.attemptId.toLowerCase()
    ) {
      return false;
    }
  }

  if ("previousOrderId" in value) {
    if (
      !("previousAttemptId" in value) ||
      !isUuid(value.previousAttemptId) ||
      !isUuid(value.previousOrderId)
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
// 6. VALIDATE CHECKOUT REQUEST
// ============================================================

function validateCheckoutRequest(
  order: CreateOrderInput,
): void {
  // ----------------------------------------------------------
  // A. Customer information
  // ----------------------------------------------------------

  if (
    !order.customerName.trim() ||
    !order.customerEmail.trim() ||
    !order.customerAddress.trim() ||
    !order.city.trim()
  ) {
    throw new CheckoutAttemptError(
      "INVALID_CHECKOUT",
    );
  }

  // ----------------------------------------------------------
  // B. Delivery method
  // ----------------------------------------------------------

  if (
    order.shippingMethod !== "home" ||
    order.pickupPointId !== undefined
  ) {
    throw new CheckoutAttemptError(
      "SHIPPING_UNAVAILABLE",
    );
  }

  // ----------------------------------------------------------
  // C. Spanish postal code
  // ----------------------------------------------------------

  const postalCode = order.postalCode.trim();

  if (
    !SPANISH_POSTAL_CODE_PATTERN.test(postalCode)
  ) {
    throw new CheckoutAttemptError(
      "INVALID_POSTAL_CODE",
    );
  }

  const province = postalCode.slice(0, 2);

  if (
    EXCLUDED_DELIVERY_PROVINCES.has(province)
  ) {
    throw new CheckoutAttemptError(
      "SHIPPING_UNAVAILABLE",
    );
  }

  // ----------------------------------------------------------
  // D. Cart contents
  // ----------------------------------------------------------

  if (
    !Array.isArray(order.items) ||
    order.items.length === 0 ||
    order.items.length > MAX_CART_ITEMS
  ) {
    throw new CheckoutAttemptError(
      "INVALID_CART",
    );
  }

  const productIds = new Set<string>();

  for (const item of order.items) {
    if (!isUuid(item.product.id)) {
      throw new CheckoutAttemptError(
        "INVALID_CART",
      );
    }

    const productId = item.product.id.toLowerCase();

    if (
      productIds.has(productId) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_ITEM_QUANTITY
    ) {
      throw new CheckoutAttemptError(
        "INVALID_CART",
      );
    }

    if (!isCurrency(item.product.currency)) {
      throw new CheckoutAttemptError(
        "INVALID_CURRENCY",
      );
    }

    if (
      !isMoney(item.product.price) ||
      item.product.price <= 0 ||
      !Number.isSafeInteger(item.product.stock) ||
      item.product.stock < item.quantity
    ) {
      throw new CheckoutAttemptError(
        "INVALID_CART",
      );
    }

    productIds.add(productId);
  }
}

// ============================================================
// 7. SECURE BROWSER CRYPTOGRAPHY
// ============================================================

function getSecureCrypto(): Crypto {
  const secureCrypto = globalThis.crypto;

  if (
    !secureCrypto ||
    !secureCrypto.subtle ||
    typeof secureCrypto.subtle.digest !== "function" ||
    typeof secureCrypto.randomUUID !== "function"
  ) {
    throw new CheckoutAttemptError(
      "CRYPTO_UNAVAILABLE",
    );
  }

  return secureCrypto;
}

function createAttemptId(): string {
  try {
    return getSecureCrypto().randomUUID();
  } catch {
    throw new CheckoutAttemptError(
      "CRYPTO_UNAVAILABLE",
    );
  }
}

// ============================================================
// 8. REQUEST FINGERPRINT
// ============================================================

async function createRequestHash(
  order: CreateOrderInput,
): Promise<string> {
  validateCheckoutRequest(order);

  // Preserve the existing version 1 fingerprint.
  //
  // Prices remain excluded because the backend
  // owns authoritative pricing.
  //
  // Product order remains normalized.

  const canonicalRequest = {
    version: 1,

    customerName: order.customerName.trim(),

    customerEmail: order.customerEmail.trim(),

    customerAddress: order.customerAddress.trim(),

    postalCode: order.postalCode.trim(),

    city: order.city.trim(),

    shippingMethod: "home",

    pickupPointId: null,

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

  try {
    const secureCrypto = getSecureCrypto();

    const digest = await secureCrypto.subtle.digest(
      "SHA-256",
      encodedRequest,
    );

    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    throw new CheckoutAttemptError(
      "CRYPTO_UNAVAILABLE",
    );
  }
}

// ============================================================
// 9. READ EXISTING ATTEMPT
// ============================================================

export function getCheckoutAttempt(): CheckoutAttempt | null {
  let storedValue: string | null;

  try {
    storedValue = sessionStorage.getItem(STORAGE_KEY);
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
// 10. PERSIST CHECKOUT ATTEMPT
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
// 11. PREPARE CHECKOUT ATTEMPT
// ============================================================
//
// Changed checkout details are now a normal
// recovery state instead of a terminal error.
//
// The existing attempt remains untouched until
// the backend confirms a safe replacement.
//
// ============================================================

export async function prepareCheckoutAttempt(
  order: CreateOrderInput,
): Promise<CheckoutAttemptPreparation> {
  const requestHash = await createRequestHash(order);

  const existingAttempt = getCheckoutAttempt();

  if (existingAttempt) {
    return {
      status: existingAttempt.requestHash === requestHash
        ? "ready"
        : "recovery_required",

      attempt: existingAttempt,
    };
  }

  const newAttempt: CheckoutAttempt = {
    attemptId: createAttemptId(),

    requestHash,

    createdAt: Date.now(),
  };

  saveCheckoutAttempt(newAttempt);

  return {
    status: "ready",

    attempt: newAttempt,
  };
}

// ============================================================
// 12. LEGACY COMPATIBILITY
// ============================================================
//
// Existing consumers remain protected until they
// migrate to prepareCheckoutAttempt.
//
// ============================================================

export async function getOrCreateCheckoutAttempt(
  order: CreateOrderInput,
): Promise<CheckoutAttempt> {
  const preparation = await prepareCheckoutAttempt(order);

  if (
    preparation.status === "recovery_required"
  ) {
    throw new CheckoutAttemptError(
      "ATTEMPT_CONFLICT",
    );
  }

  return preparation.attempt;
}

// ============================================================
// 13. ASSOCIATE ATTEMPT WITH CREATED ORDER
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
// 14. VALIDATE SERVER-REGISTERED TRANSITION
// ============================================================

function validateTransition(
  transition: CheckoutAttemptTransition,
): void {
  if (
    !transition ||
    !isUuid(transition.originalAttemptId) ||
    !isUuid(transition.replacementAttemptId) ||
    transition.originalAttemptId.toLowerCase() ===
      transition.replacementAttemptId.toLowerCase()
  ) {
    throw new CheckoutAttemptError(
      "INVALID_REPLACEMENT",
    );
  }

  switch (transition.status) {
    case "recovered":
      if (!isUuid(transition.originalOrderId)) {
        throw new CheckoutAttemptError(
          "INVALID_REPLACEMENT",
        );
      }

      break;

    case "retired":
    case "stale_replaced":
    case "guest_replaced":
      if ("originalOrderId" in transition) {
        throw new CheckoutAttemptError(
          "INVALID_REPLACEMENT",
        );
      }

      break;

    default:
      throw new CheckoutAttemptError(
        "INVALID_REPLACEMENT",
      );
  }
}

// ============================================================
// 15. APPLY VERIFIED TRANSITION
// ============================================================
//
// Only call this function with a validated response
// from the authenticated checkout recovery API.
//
// Never generate replacement identifiers locally.
//
// ============================================================

function applyCheckoutTransition(
  transition: CheckoutAttemptTransition,
  requestHash: string,
): CheckoutAttempt {
  validateTransition(transition);

  if (!HASH_PATTERN.test(requestHash)) {
    throw new CheckoutAttemptError(
      "INVALID_REPLACEMENT",
    );
  }

  const originalAttemptId = transition.originalAttemptId.toLowerCase();

  const replacementAttemptId = transition.replacementAttemptId.toLowerCase();

  const existingAttempt = getCheckoutAttempt();

  if (!existingAttempt) {
    throw new CheckoutAttemptError(
      "REPLACEMENT_CONFLICT",
    );
  }

  // A stale replacement does not disclose the original
  // order ID. Preserve only the identity already known
  // to this browser.
  //
  // Repeated responses must use the previous order ID,
  // not the replacement's newly associated order ID.

  const alreadyAdopted =
    existingAttempt.attemptId.toLowerCase() ===
      replacementAttemptId;

  const originalOrderId =
    transition.status === "recovered"
      ? transition.originalOrderId.toLowerCase()
      : (
          transition.status === "stale_replaced" ||
          transition.status === "guest_replaced"
        )
        ? (
          alreadyAdopted
            ? existingAttempt.previousOrderId
            : existingAttempt.orderId
        )?.toLowerCase()
        : undefined;

  // ----------------------------------------------------------
  // A. Handle repeated recovery responses
  // ----------------------------------------------------------

  if (
    existingAttempt.attemptId.toLowerCase() ===
      replacementAttemptId
  ) {
    if (
      existingAttempt.previousAttemptId?.toLowerCase() !==
        originalAttemptId ||
      existingAttempt.previousOrderId?.toLowerCase() !==
        originalOrderId ||
      existingAttempt.requestHash !== requestHash
    ) {
      throw new CheckoutAttemptError(
        "REPLACEMENT_CONFLICT",
      );
    }

    // Never modify an already adopted replacement.
    //
    // Its order creation request may already have
    // reached the backend.

    return existingAttempt;
  }

  // ----------------------------------------------------------
  // B. Verify original attempt identity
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
  // C. Prevent immediate replacement cycles
  // ----------------------------------------------------------

  if (
    existingAttempt.previousAttemptId?.toLowerCase() ===
      replacementAttemptId
  ) {
    throw new CheckoutAttemptError(
      "REPLACEMENT_CONFLICT",
    );
  }

  // ----------------------------------------------------------
  // D. Verify previous order identity
  // ----------------------------------------------------------

  if (transition.status === "retired") {
    // An attempt associated with a known order
    // cannot be retired as an uncreated attempt.

    if (existingAttempt.orderId) {
      throw new CheckoutAttemptError(
        "ORDER_CONFLICT",
      );
    }
  } else if (transition.status === "recovered") {
    // The browser may have lost the original
    // order creation response.
    //
    // An unbound local attempt can therefore
    // recover a server-confirmed original order.
    //
    // A conflicting known order is never accepted.

    if (
      existingAttempt.orderId &&
      existingAttempt.orderId.toLowerCase() !==
        originalOrderId
    ) {
      throw new CheckoutAttemptError(
        "ORDER_CONFLICT",
      );
    }

    if (
      existingAttempt.previousOrderId?.toLowerCase() ===
        originalOrderId
    ) {
      throw new CheckoutAttemptError(
        "ORDER_CONFLICT",
      );
    }
  }

  // ----------------------------------------------------------
  // D.1 Validate stale replacement history
  // ----------------------------------------------------------

  if (
    (
      transition.status === "stale_replaced" ||
      transition.status === "guest_replaced"
    ) &&
    originalOrderId &&
    existingAttempt.previousOrderId?.toLowerCase() ===
      originalOrderId
  ) {
    throw new CheckoutAttemptError(
      "ORDER_CONFLICT",
    );
  }

  // ----------------------------------------------------------
  // E. Construct the new checkout attempt
  // ----------------------------------------------------------

  const nextAttempt: CheckoutAttempt = {
    attemptId: replacementAttemptId,

    requestHash,

    createdAt: Date.now(),

    previousAttemptId: originalAttemptId,

    ...(originalOrderId
      ? {
        previousOrderId: originalOrderId,
      }
      : {}),
  };

  // ----------------------------------------------------------
  // F. Persist before sending another order request
  // ----------------------------------------------------------

  saveCheckoutAttempt(nextAttempt);

  return nextAttempt;
}

// ============================================================
// 16. ADOPT RECOVERY WITH CURRENT CHECKOUT DETAILS
// ============================================================
//
// The new fingerprint is calculated from the
// customer's current verified checkout input.
//
// The original attempt is never rewritten.
//
// ============================================================

export async function adoptCheckoutRecovery(
  transition: CheckoutAttemptTransition,
  order: CreateOrderInput,
): Promise<CheckoutAttempt> {
  validateTransition(transition);

  const requestHash = await createRequestHash(order);

  // applyCheckoutTransition reads the current
  // stored attempt again after asynchronous hashing.

  return applyCheckoutTransition(
    transition,
    requestHash,
  );
}

// ============================================================
// 17. LEGACY REPLACEMENT COMPATIBILITY
// ============================================================
//
// Existing callers can still adopt a replacement
// without changing the original request fingerprint.
//
// New checkout consumers should use
// adoptCheckoutRecovery instead.
//
// ============================================================

export function replaceCheckoutAttempt(
  replacement: CheckoutAttemptReplacement,
): CheckoutAttempt {
  const existingAttempt = getCheckoutAttempt();

  if (!existingAttempt) {
    throw new CheckoutAttemptError(
      "REPLACEMENT_CONFLICT",
    );
  }

  return applyCheckoutTransition(
    {
      ...replacement,

      status: "recovered",
    },
    existingAttempt.requestHash,
  );
}

// ============================================================
// 18. COMPLETE MATCHING CHECKOUT ATTEMPT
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
