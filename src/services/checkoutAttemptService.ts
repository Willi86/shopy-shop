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
  STORAGE_UNAVAILABLE:
    "No hemos podido guardar tu sesión de compra. Comprueba la configuración de tu navegador e inténtalo de nuevo.",

  INVALID_STORED_ATTEMPT:
    "No hemos podido verificar tu sesión de compra anterior. Contacta con nosotros si necesitas ayuda.",

  ATTEMPT_CONFLICT:
    "Los datos de tu pedido han cambiado. Necesitamos comprobar tu pedido anterior antes de continuar.",

  ORDER_CONFLICT:
    "No hemos podido verificar la referencia de tu pedido. Contacta con nosotros para que podamos ayudarte.",

  INVALID_REPLACEMENT:
    "No hemos podido recuperar tu pedido anterior de forma segura.",

  REPLACEMENT_CONFLICT:
    "No hemos podido verificar la recuperación de tu pedido. Contacta con nosotros si necesitas ayuda.",

  INVALID_CHECKOUT: "Comprueba tus datos antes de continuar con el pedido.",

  INVALID_CART: "Revisa los productos de tu carrito antes de continuar.",

  INVALID_CURRENCY:
    "No hemos podido verificar la moneda de tu pedido. Actualiza tu carrito.",

  INVALID_POSTAL_CODE: "Introduce un código postal español válido.",

  SHIPPING_UNAVAILABLE:
    "Actualmente solo realizamos envíos a domicilio en España peninsular.",

  CRYPTO_UNAVAILABLE:
    "No hemos podido iniciar una sesión de compra segura. Utiliza un navegador actualizado y una conexión segura.",
};

// ============================================================
// 4. STRUCTURED CHECKOUT ATTEMPT ERROR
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

  // Preserve the existing fingerprint structure.
  //
  // Version 1 remains compatible with existing
  // valid home-delivery checkout attempts.
  //
  // Prices are intentionally excluded.
  // The backend owns authoritative pricing.
  //
  // Product order is normalized so rearranging
  // cart items does not create another attempt.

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
// 11. CREATE OR RECOVER CHECKOUT ATTEMPT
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
      // Never silently replace an existing attempt.
      //
      // The previous request may already have
      // created an order or payment session.

      throw new CheckoutAttemptError(
        "ATTEMPT_CONFLICT",
      );
    }

    return existingAttempt;
  }

  const newAttempt: CheckoutAttempt = {
    attemptId: createAttemptId(),

    requestHash,

    createdAt: Date.now(),
  };

  saveCheckoutAttempt(newAttempt);

  return newAttempt;
}

// ============================================================
// 12. ASSOCIATE ATTEMPT WITH CREATED ORDER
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
// 13. APPLY SERVER-REGISTERED REPLACEMENT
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

  if (
    originalAttemptId === replacementAttemptId
  ) {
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
  // F. Prevent reuse of the immediately previous attempt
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
  // G. Construct replacement attempt
  // ----------------------------------------------------------

  const nextAttempt: CheckoutAttempt = {
    attemptId: replacementAttemptId,

    requestHash: existingAttempt.requestHash,

    createdAt: Date.now(),

    previousAttemptId: originalAttemptId,

    previousOrderId: originalOrderId,
  };

  // ----------------------------------------------------------
  // H. Persist replacement before creating another order
  // ----------------------------------------------------------

  saveCheckoutAttempt(nextAttempt);

  return nextAttempt;
}

// ============================================================
// 14. COMPLETE MATCHING CHECKOUT ATTEMPT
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
