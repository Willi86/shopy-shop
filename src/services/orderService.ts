import { supabase } from "../lib/supabase";
import { ensureCartSession } from "./cartPersistenceService";

import type { CartItem } from "../types/cart";

// ============================================================
// 1. TYPES
// ============================================================

export type ShippingMethod = "pickup" | "home";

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
  paymentStatus: string;
  orderStatus: string;
  recovered: boolean;
};

type CartAuthorization = {
  cartId: string;
  accessToken: string;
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
  | "CHECKOUT_AUTHORIZATION_CONFLICT"
  | "SHIPPING_UNAVAILABLE"
  | "INVALID_PICKUP_POINT"
  | "INVALID_POSTAL_CODE";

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

const REQUEST_TIMEOUT_MS = 30_000;

const MAX_REQUEST_ATTEMPTS = 3;

const RETRY_DELAY_MS = 1500;

const PAYMENT_STATUSES = new Set([
  "pending",
  "paid",
  "failed",
  "partially_refunded",
  "refunded",
]);

const ORDER_STATUSES = new Set([
  "active",
  "completed",
  "cancelled",
]);

// ============================================================
// 3. CUSTOMER-FRIENDLY ERROR MESSAGES
// ============================================================

const ERROR_MESSAGES: Record<OrderErrorCode, string> = {
  INVALID_CART: "Kontrollera din varukorg innan du fortsätter.",

  INVALID_CHECKOUT: "Kontrollera dina uppgifter innan du fortsätter.",

  CART_AUTH_REQUIRED: "Ladda om sidan för att fortsätta med din beställning.",

  CART_AUTH_INVALID: "Ladda om sidan för att fortsätta med din beställning.",

  CART_AUTH_UNAVAILABLE:
    "Vi kunde inte öppna din varukorg just nu. Försök igen om en liten stund.",

  CART_CHANGED:
    "Din varukorg har uppdaterats. Kontrollera dina produkter innan du fortsätter.",

  NETWORK_ERROR:
    "Anslutningen avbröts tillfälligt. Försök igen om en liten stund.",

  REQUEST_TIMEOUT:
    "Det tar lite längre tid än vanligt. Försök igen om en liten stund.",

  INVALID_RESPONSE: "Vi kunde inte fortsätta med din beställning just nu.",

  SERVER_UNAVAILABLE:
    "Kassan är tillfälligt otillgänglig. Försök igen om en liten stund.",

  ORDER_CREATION_FAILED:
    "Vi kunde inte förbereda din beställning just nu. Försök igen om en liten stund.",

  CHECKOUT_ATTEMPT_CONFLICT:
    "Dina beställningsuppgifter har ändrats. Kontakta oss om du behöver hjälp att fortsätta.",

  CHECKOUT_ATTEMPT_EXPIRED:
    "Din tidigare beställning behöver kontrolleras. Kontakta oss så hjälper vi dig vidare.",

  CHECKOUT_AUTHORIZATION_CONFLICT:
    "Vi kunde inte öppna din tidigare beställning. Kontakta oss så hjälper vi dig.",

  SHIPPING_UNAVAILABLE: "Leveransalternativen är tillfälligt otillgängliga.",

  INVALID_PICKUP_POINT: "Välj ett tillgängligt utlämningsställe.",

  INVALID_POSTAL_CODE: "Kontrollera ditt postnummer.",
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
// 5. VALIDATION HELPERS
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

function validateOrderItems(
  items: CartItem[],
): void {
  if (
    items.length === 0 ||
    items.length > 100
  ) {
    throw new OrderServiceError(
      "INVALID_CART",
      400,
    );
  }

  const productIds = new Set<string>();

  for (const item of items) {
    const productId = item.product.id.toLowerCase();

    if (
      !UUID_PATTERN.test(productId) ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 100 ||
      productIds.has(productId)
    ) {
      throw new OrderServiceError(
        "INVALID_CART",
        400,
      );
    }

    productIds.add(productId);
  }
}

// ============================================================
// 6. RETRY DELAY
// ============================================================

function wait(duration: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, duration);
  });
}

// ============================================================
// 7. CART AUTHORIZATION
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
      accessToken.length === 0
    ) {
      throw new OrderServiceError(
        "CART_AUTH_REQUIRED",
        401,
      );
    }

    return {
      cartId,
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
// 8. MAP SERVER ERRORS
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

    case "CHECKOUT_AUTHORIZATION_CONFLICT":
      return new OrderServiceError(
        "CHECKOUT_AUTHORIZATION_CONFLICT",
        statusCode,
      );

    case "SHIPPING_UNAVAILABLE":
      return new OrderServiceError(
        "SHIPPING_UNAVAILABLE",
        statusCode,
        true,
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
  }

  if (
    statusCode === 408 ||
    statusCode === 429 ||
    statusCode >= 500
  ) {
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
// 9. VALIDATE SERVER RESPONSE
// ============================================================

async function parseOrderResponse(
  response: Response,
): Promise<CreateOrderResult> {
  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    if (
      response.status === 408 ||
      response.status === 429 ||
      response.status >= 500
    ) {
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
  } catch {
    throw new OrderServiceError(
      "INVALID_RESPONSE",
      response.status,
      response.ok || response.status >= 500,
    );
  }

  if (!isRecord(result)) {
    throw new OrderServiceError(
      "INVALID_RESPONSE",
      response.status,
      response.ok,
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
    typeof paymentStatus !== "string" ||
    !PAYMENT_STATUSES.has(paymentStatus) ||
    typeof orderStatus !== "string" ||
    !ORDER_STATUSES.has(orderStatus) ||
    typeof recovered !== "boolean"
  ) {
    throw new OrderServiceError(
      "INVALID_RESPONSE",
      response.status,
      true,
    );
  }

  return {
    orderId,
    checkoutToken,
    paymentStatus,
    orderStatus,
    recovered,
  };
}

// ============================================================
// 10. NORMALIZE REQUEST ERRORS
// ============================================================

function normalizeRequestError(
  error: unknown,
): OrderServiceError {
  if (error instanceof OrderServiceError) {
    return error;
  }

  if (
    error instanceof DOMException &&
    error.name === "TimeoutError"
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
// 11. CREATE OR RECOVER CHECKOUT ORDER
// ============================================================

export async function createOrder(
  order: CreateOrderInput,
  attemptId: string,
): Promise<CreateOrderResult> {
  validateOrderItems(order.items);

  if (
    typeof attemptId !== "string" ||
    !UUID_PATTERN.test(attemptId)
  ) {
    throw new OrderServiceError(
      "INVALID_CHECKOUT",
      400,
    );
  }

  const { cartId, accessToken } = await getCartAuthorization();

  // Build the request exactly once.
  //
  // Every automatic retry uses the same attempt ID,
  // cart identity and checkout information.

  const requestBody = JSON.stringify({
    attemptId: attemptId.toLowerCase(),

    cartId: cartId.toLowerCase(),

    customerName: order.customerName.trim(),

    customerEmail: order.customerEmail.trim(),

    customerAddress: order.customerAddress.trim(),

    postalCode: order.postalCode.replace(
      /\s/g,
      "",
    ),

    city: order.city.trim(),

    shippingMethod: order.shippingMethod,

    pickupPointId: order.shippingMethod === "pickup"
      ? order.pickupPointId
      : undefined,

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
  // 12. BOUNDED AUTOMATIC RECOVERY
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

      // Retry the same checkout attempt.
      // Never generate a new attempt ID here.

      const retryDelay = RETRY_DELAY_MS * 2 ** attempt;

      await wait(retryDelay);
    }
  }

  throw new OrderServiceError(
    "ORDER_CREATION_FAILED",
  );
}
