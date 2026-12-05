import { supabase } from "../lib/supabase";

import { isCurrency, isMoney } from "../lib/commerce";

import { ensureCartSession } from "./cartPersistenceService";

import type { CartItem } from "../types/cart";

// ============================================================
// 1. TYPES
// ============================================================

// Preserve compatibility with existing checkout attempt services.
// Only home delivery is currently accepted when creating orders.

export type ShippingMethod = "home" | "pickup";

export type PaymentStatus =
  | "pending"
  | "paid"
  | "failed"
  | "partially_refunded"
  | "refunded";

export type OrderStatus =
  | "active"
  | "completed"
  | "cancelled";

export type CreateOrderInput = {
  customerName: string;
  customerEmail: string;
  customerAddress: string;
  postalCode: string;
  city: string;
  shippingMethod: ShippingMethod;
  pickupPointId?: string;
  items: CartItem[];
};

export type CreateOrderResult = {
  orderId: string;
  checkoutToken: string;
  paymentStatus: PaymentStatus;
  orderStatus: OrderStatus;
  recovered: boolean;
};

type CartAuthorization = {
  cartId: string;
  accessToken: string;
};

type NormalizedCustomerInformation = {
  customerName: string;
  customerEmail: string;
  customerAddress: string;
  postalCode: string;
  city: string;
};

type OrderErrorCode =
  | "INVALID_CART"
  | "INVALID_CHECKOUT"
  | "CART_AUTH_REQUIRED"
  | "CART_AUTH_INVALID"
  | "CART_AUTH_UNAVAILABLE"
  | "CART_CHANGED"
  | "NETWORK_ERROR"
  | "REQUEST_TIMEOUT"
  | "INVALID_RESPONSE"
  | "SERVER_UNAVAILABLE"
  | "ORDER_CREATION_FAILED"
  | "CHECKOUT_ATTEMPT_CONFLICT"
  | "CHECKOUT_ATTEMPT_EXPIRED"
  | "CHECKOUT_ATTEMPT_RETIRED"
  | "CHECKOUT_AUTHORIZATION_CONFLICT"
  | "SHIPPING_UNAVAILABLE"
  | "INVALID_PICKUP_POINT"
  | "INVALID_POSTAL_CODE"
  | "INVALID_CURRENCY"
  | "COMMERCE_UNAVAILABLE";

// ============================================================
// 2. CONFIGURATION
// ============================================================

const API_URL = (
  import.meta.env.VITE_API_URL ||
  "http://localhost:3001"
).replace(/\/+$/, "");

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CHECKOUT_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

const SPANISH_POSTAL_CODE_PATTERN = /^(?:0[1-9]|[1-4]\d|5[0-2])\d{3}$/;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EXCLUDED_DELIVERY_PROVINCES = new Set([
  "07",
  "35",
  "38",
  "51",
  "52",
]);

const REQUEST_TIMEOUT_MS = 30_000;

const MAX_REQUEST_ATTEMPTS = 3;

const RETRY_DELAY_MS = 1500;

const MAX_CART_ITEMS = 100;

const MAX_ITEM_QUANTITY = 100;

// ============================================================
// 3. CUSTOMER-FRIENDLY ERROR MESSAGES
// ============================================================

const ERROR_MESSAGES: Record<OrderErrorCode, string> = {
  INVALID_CART: "Revisa los productos de tu carrito antes de continuar.",

  INVALID_CHECKOUT: "Comprueba tus datos antes de continuar con el pedido.",

  CART_AUTH_REQUIRED: "Actualiza la página para continuar con tu pedido.",

  CART_AUTH_INVALID:
    "Tu sesión ha caducado. Actualiza la página para continuar.",

  CART_AUTH_UNAVAILABLE:
    "No hemos podido acceder a tu carrito. Inténtalo de nuevo en unos instantes.",

  CART_CHANGED:
    "Tu carrito ha cambiado. Revisa los productos antes de continuar.",

  NETWORK_ERROR:
    "Se ha interrumpido la conexión. Comprueba tu conexión e inténtalo de nuevo.",

  REQUEST_TIMEOUT:
    "Estamos tardando más de lo habitual. Inténtalo de nuevo en unos instantes.",

  INVALID_RESPONSE: "No hemos podido verificar tu pedido. Inténtalo de nuevo.",

  SERVER_UNAVAILABLE:
    "El servicio de compra no está disponible temporalmente. Inténtalo de nuevo en unos instantes.",

  ORDER_CREATION_FAILED:
    "No hemos podido preparar tu pedido. Inténtalo de nuevo.",

  CHECKOUT_ATTEMPT_CONFLICT:
    "Los datos de tu pedido han cambiado. Si necesitas ayuda para continuar, contacta con nosotros.",

  CHECKOUT_ATTEMPT_EXPIRED:
    "Necesitamos comprobar el estado de tu pedido anterior. Contacta con nosotros si no puedes continuar.",

  CHECKOUT_ATTEMPT_RETIRED:
    "Tu sesión de compra ha cambiado.",

  CHECKOUT_AUTHORIZATION_CONFLICT:
    "No hemos podido acceder a tu pedido anterior. Contacta con nosotros para que podamos ayudarte.",

  SHIPPING_UNAVAILABLE:
    "El envío no está disponible para esta dirección en este momento.",

  INVALID_PICKUP_POINT: "Actualmente solo ofrecemos entrega a domicilio.",

  INVALID_POSTAL_CODE:
    "Introduce un código postal válido de España peninsular.",

  INVALID_CURRENCY:
    "No hemos podido verificar la moneda de tu pedido. Actualiza el carrito antes de continuar.",

  COMMERCE_UNAVAILABLE:
    "No hemos podido cargar las condiciones de compra. Inténtalo de nuevo en unos instantes.",
};

// ============================================================
// 4. STRUCTURED ORDER ERROR
// ============================================================

export class OrderServiceError extends Error {
  readonly code: OrderErrorCode;

  readonly statusCode: number;

  readonly retryable: boolean;

  constructor(
    code: OrderErrorCode,
    statusCode = 0,
    retryable = false,
  ) {
    super(ERROR_MESSAGES[code]);

    this.name = "OrderServiceError";
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
  }
}

// ============================================================
// 5. GENERAL VALIDATION HELPERS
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

function isPaymentStatus(
  value: unknown,
): value is PaymentStatus {
  return (
    value === "pending" ||
    value === "paid" ||
    value === "failed" ||
    value === "partially_refunded" ||
    value === "refunded"
  );
}

function isOrderStatus(
  value: unknown,
): value is OrderStatus {
  return (
    value === "active" ||
    value === "completed" ||
    value === "cancelled"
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

function containsControlCharacters(
  value: string,
): boolean {
  for (let index = 0; index < value.length; index++) {
    const characterCode = value.charCodeAt(index);

    if (
      characterCode <= 31 ||
      characterCode === 127
    ) {
      return true;
    }
  }

  return false;
}

function isValidText(
  value: string,
  maximumLength: number,
): boolean {
  return (
    value.length > 0 &&
    value.length <= maximumLength &&
    !containsControlCharacters(value)
  );
}

// ============================================================
// 6. SPANISH DELIVERY VALIDATION
// ============================================================

function normalizePostalCode(
  postalCode: string,
): string {
  return postalCode.trim();
}

function validatePostalCode(
  postalCode: string,
): void {
  if (
    !SPANISH_POSTAL_CODE_PATTERN.test(postalCode)
  ) {
    throw new OrderServiceError(
      "INVALID_POSTAL_CODE",
      400,
    );
  }

  const province = postalCode.slice(0, 2);

  if (
    EXCLUDED_DELIVERY_PROVINCES.has(province)
  ) {
    throw new OrderServiceError(
      "SHIPPING_UNAVAILABLE",
      400,
    );
  }
}

function validateShippingMethod(
  order: CreateOrderInput,
): void {
  if (order.shippingMethod !== "home") {
    throw new OrderServiceError(
      "SHIPPING_UNAVAILABLE",
      400,
    );
  }

  // A home delivery order must never contain
  // a pickup point identifier.

  if (order.pickupPointId !== undefined) {
    throw new OrderServiceError(
      "INVALID_PICKUP_POINT",
      400,
    );
  }
}

// ============================================================
// 7. CUSTOMER INFORMATION VALIDATION
// ============================================================

function normalizeCustomerInformation(
  order: CreateOrderInput,
): NormalizedCustomerInformation {
  const customerName = order.customerName.trim();

  const customerEmail = order.customerEmail.trim();

  const customerAddress = order.customerAddress.trim();

  const postalCode = normalizePostalCode(
    order.postalCode,
  );

  const city = order.city.trim();

  if (
    !isValidText(customerName, 200) ||
    !isValidText(customerEmail, 254) ||
    !EMAIL_PATTERN.test(customerEmail) ||
    !isValidText(customerAddress, 500) ||
    !isValidText(city, 150)
  ) {
    throw new OrderServiceError(
      "INVALID_CHECKOUT",
      400,
    );
  }

  validatePostalCode(postalCode);

  return {
    customerName,
    customerEmail,
    customerAddress,
    postalCode,
    city,
  };
}

// ============================================================
// 8. CART ITEM VALIDATION
// ============================================================

function validateOrderItems(
  items: CartItem[],
): void {
  if (
    !Array.isArray(items) ||
    items.length === 0 ||
    items.length > MAX_CART_ITEMS
  ) {
    throw new OrderServiceError(
      "INVALID_CART",
      400,
    );
  }

  const productIds = new Set<string>();

  for (const item of items) {
    const productId = item.product.id.toLowerCase();

    // --------------------------------------------------------
    // A. Product identity and quantity
    // --------------------------------------------------------

    if (
      !UUID_PATTERN.test(productId) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_ITEM_QUANTITY ||
      productIds.has(productId)
    ) {
      throw new OrderServiceError(
        "INVALID_CART",
        400,
      );
    }

    // --------------------------------------------------------
    // B. Store currency
    // --------------------------------------------------------

    if (!isCurrency(item.product.currency)) {
      throw new OrderServiceError(
        "INVALID_CURRENCY",
        400,
      );
    }

    // --------------------------------------------------------
    // C. Product price
    // --------------------------------------------------------

    if (
      !isMoney(item.product.price) ||
      item.product.price <= 0
    ) {
      throw new OrderServiceError(
        "INVALID_CART",
        400,
      );
    }

    // --------------------------------------------------------
    // D. Available stock
    // --------------------------------------------------------

    if (
      !Number.isSafeInteger(item.product.stock) ||
      item.product.stock < 0 ||
      item.quantity > item.product.stock
    ) {
      throw new OrderServiceError(
        "CART_CHANGED",
        409,
      );
    }

    productIds.add(productId);
  }
}

// ============================================================
// 9. RETRY DELAY
// ============================================================

function wait(duration: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, duration);
  });
}

// ============================================================
// 10. CART AUTHORIZATION
// ============================================================

async function getCartAuthorization(): Promise<CartAuthorization> {
  try {
    const cartId = await ensureCartSession();

    if (!UUID_PATTERN.test(cartId)) {
      throw new OrderServiceError(
        "INVALID_CART",
        400,
      );
    }

    const {
      data: { session },
      error,
    } = await supabase.auth.getSession();

    if (error || !session) {
      throw new OrderServiceError(
        "CART_AUTH_INVALID",
        401,
      );
    }

    const accessToken = session.access_token;

    if (
      typeof accessToken !== "string" ||
      accessToken.trim().length === 0
    ) {
      throw new OrderServiceError(
        "CART_AUTH_REQUIRED",
        401,
      );
    }

    return {
      cartId: cartId.toLowerCase(),
      accessToken,
    };
  } catch (error) {
    if (error instanceof OrderServiceError) {
      throw error;
    }

    throw new OrderServiceError(
      "CART_AUTH_UNAVAILABLE",
      503,
      true,
    );
  }
}

// ============================================================
// 11. MAP SERVER ERRORS
// ============================================================

function createResponseError(
  statusCode: number,
  result: Record<string, unknown>,
): OrderServiceError {
  switch (result.code) {
    case "INVALID_CART":
      return new OrderServiceError(
        "INVALID_CART",
        statusCode,
      );

    case "INVALID_CHECKOUT":
      return new OrderServiceError(
        "INVALID_CHECKOUT",
        statusCode,
      );

    case "CART_AUTH_REQUIRED":
      return new OrderServiceError(
        "CART_AUTH_REQUIRED",
        statusCode,
      );

    case "CART_AUTH_INVALID":
      return new OrderServiceError(
        "CART_AUTH_INVALID",
        statusCode,
      );

    case "CART_AUTH_UNAVAILABLE":
      return new OrderServiceError(
        "CART_AUTH_UNAVAILABLE",
        statusCode,
        true,
      );

    case "CART_CHANGED":
      return new OrderServiceError(
        "CART_CHANGED",
        statusCode,
      );

    case "CHECKOUT_ATTEMPT_CONFLICT":
      return new OrderServiceError(
        "CHECKOUT_ATTEMPT_CONFLICT",
        statusCode,
      );

    case "CHECKOUT_ATTEMPT_EXPIRED":
      return new OrderServiceError(
        "CHECKOUT_ATTEMPT_EXPIRED",
        statusCode,
      );

    case "CHECKOUT_ATTEMPT_RETIRED":
      return new OrderServiceError(
        "CHECKOUT_ATTEMPT_RETIRED",
        statusCode,
        false,
      );

    case "CHECKOUT_AUTHORIZATION_CONFLICT":
      return new OrderServiceError(
        "CHECKOUT_AUTHORIZATION_CONFLICT",
        statusCode,
      );

    case "SHIPPING_UNAVAILABLE":
      return new OrderServiceError(
        "SHIPPING_UNAVAILABLE",
        statusCode,
        isTransientStatus(statusCode),
      );

    case "PICKUP_POINT_REQUIRED":
    case "INVALID_PICKUP_POINT":
      return new OrderServiceError(
        "INVALID_PICKUP_POINT",
        statusCode,
      );

    case "INVALID_POSTAL_CODE":
      return new OrderServiceError(
        "INVALID_POSTAL_CODE",
        statusCode,
      );

    case "INVALID_CURRENCY":
      return new OrderServiceError(
        "INVALID_CURRENCY",
        statusCode,
      );

    case "COMMERCE_UNAVAILABLE":
      return new OrderServiceError(
        "COMMERCE_UNAVAILABLE",
        statusCode,
        isTransientStatus(statusCode),
      );
  }

  if (isTransientStatus(statusCode)) {
    return new OrderServiceError(
      "SERVER_UNAVAILABLE",
      statusCode,
      true,
    );
  }

  if (statusCode === 401) {
    return new OrderServiceError(
      "CART_AUTH_INVALID",
      statusCode,
    );
  }

  return new OrderServiceError(
    "ORDER_CREATION_FAILED",
    statusCode,
  );
}

// ============================================================
// 12. VALIDATE SERVER RESPONSE
// ============================================================

async function parseOrderResponse(
  response: Response,
): Promise<CreateOrderResult> {
  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();

  if (!contentType.includes("application/json")) {
    if (isTransientStatus(response.status)) {
      throw new OrderServiceError(
        "SERVER_UNAVAILABLE",
        response.status,
        true,
      );
    }

    throw new OrderServiceError(
      "INVALID_RESPONSE",
      response.status,
      response.ok,
    );
  }

  let result: unknown;

  try {
    result = await response.json();
  } catch (error) {
    if (
      error instanceof DOMException &&
      (
        error.name === "TimeoutError" ||
        error.name === "AbortError"
      )
    ) {
      throw new OrderServiceError(
        "REQUEST_TIMEOUT",
        408,
        true,
      );
    }

    throw new OrderServiceError(
      "INVALID_RESPONSE",
      response.status,
      response.ok ||
        isTransientStatus(response.status),
    );
  }

  if (!isRecord(result)) {
    throw new OrderServiceError(
      "INVALID_RESPONSE",
      response.status,
      response.ok ||
        isTransientStatus(response.status),
    );
  }

  if (!response.ok) {
    throw createResponseError(
      response.status,
      result,
    );
  }

  const {
    orderId,
    checkoutToken,
    paymentStatus,
    orderStatus,
    recovered,
  } = result;

  if (
    typeof orderId !== "string" ||
    !UUID_PATTERN.test(orderId) ||
    typeof checkoutToken !== "string" ||
    !CHECKOUT_TOKEN_PATTERN.test(checkoutToken) ||
    !isPaymentStatus(paymentStatus) ||
    !isOrderStatus(orderStatus) ||
    typeof recovered !== "boolean"
  ) {
    throw new OrderServiceError(
      "INVALID_RESPONSE",
      response.status,
      true,
    );
  }

  return {
    orderId: orderId.toLowerCase(),
    checkoutToken,
    paymentStatus,
    orderStatus,
    recovered,
  };
}

// ============================================================
// 13. NORMALIZE REQUEST ERRORS
// ============================================================

function normalizeRequestError(
  error: unknown,
): OrderServiceError {
  if (error instanceof OrderServiceError) {
    return error;
  }

  if (
    error instanceof DOMException &&
    (
      error.name === "TimeoutError" ||
      error.name === "AbortError"
    )
  ) {
    return new OrderServiceError(
      "REQUEST_TIMEOUT",
      408,
      true,
    );
  }

  if (error instanceof TypeError) {
    return new OrderServiceError(
      "NETWORK_ERROR",
      0,
      true,
    );
  }

  return new OrderServiceError(
    "ORDER_CREATION_FAILED",
  );
}

// ============================================================
// 14. CREATE OR RECOVER CHECKOUT ORDER
// ============================================================

export async function createOrder(
  order: CreateOrderInput,
  attemptId: string,
): Promise<CreateOrderResult> {
  // ==========================================================
  // 14.1. VALIDATE CHECKOUT INPUT
  // ==========================================================

  validateOrderItems(order.items);

  validateShippingMethod(order);

  const customer = normalizeCustomerInformation(order);

  if (
    typeof attemptId !== "string" ||
    !UUID_PATTERN.test(attemptId)
  ) {
    throw new OrderServiceError(
      "INVALID_CHECKOUT",
      400,
    );
  }

  // ==========================================================
  // 14.2. AUTHORIZE PERSISTENT CART
  // ==========================================================

  const { cartId, accessToken } = await getCartAuthorization();

  // ==========================================================
  // 14.3. BUILD IMMUTABLE CHECKOUT REQUEST
  // ==========================================================

  // Build the request exactly once.
  //
  // Every automatic retry uses the same:
  //
  // - Checkout attempt ID
  // - Cart identity
  // - Customer information
  // - Delivery method
  // - Product identifiers
  // - Product quantities
  //
  // Prices, shipping charges, discounts and order totals
  // must be calculated by the authoritative backend.

  const requestBody = JSON.stringify({
    attemptId: attemptId.toLowerCase(),

    cartId,

    customerName: customer.customerName,

    customerEmail: customer.customerEmail,

    customerAddress: customer.customerAddress,

    postalCode: customer.postalCode,

    city: customer.city,

    shippingMethod: "home",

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
  });

  // ==========================================================
  // 15. BOUNDED AUTOMATIC RECOVERY
  // ==========================================================

  for (
    let attempt = 0;
    attempt < MAX_REQUEST_ATTEMPTS;
    attempt++
  ) {
    try {
      const response = await fetch(
        `${API_URL}/api/checkout`,
        {
          method: "POST",

          credentials: "include",

          cache: "no-store",

          headers: {
            "Content-Type": "application/json",

            Accept: "application/json",

            Authorization: `Bearer ${accessToken}`,
          },

          body: requestBody,

          signal: AbortSignal.timeout(
            REQUEST_TIMEOUT_MS,
          ),
        },
      );

      return await parseOrderResponse(response);
    } catch (error) {
      const requestError = normalizeRequestError(error);

      const hasRemainingAttempts = attempt < MAX_REQUEST_ATTEMPTS - 1;

      if (
        !requestError.retryable ||
        !hasRemainingAttempts
      ) {
        throw requestError;
      }

      // Never generate a new checkout attempt here.
      //
      // The original request may already have created
      // an order before the connection was interrupted.
      //
      // Retrying the same attempt allows the backend
      // to recover that order safely.

      const retryDelay = RETRY_DELAY_MS * 2 ** attempt;

      await wait(retryDelay);
    }
  }

  throw new OrderServiceError(
    "ORDER_CREATION_FAILED",
  );
}
