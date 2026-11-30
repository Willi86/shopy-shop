const API_URL = (
  import.meta.env.VITE_API_URL || "http://localhost:3001"
).replace(/\/+$/, "");

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export type OrderPaymentStatus =
  | "paid"
  | "partially_refunded"
  | "refunded";

export type OrderStatus =
  | "active"
  | "completed"
  | "cancelled";

export type OrderFulfillmentStatus =
  | "unfulfilled"
  | "processing"
  | "packed"
  | "shipped"
  | "out_for_delivery"
  | "delivered";

export interface OrderConfirmation {
  orderId: string;
  amount: number;
  currency: "sek";
  paymentStatus: OrderPaymentStatus;
  orderStatus: OrderStatus;
  fulfillmentStatus: OrderFulfillmentStatus;
  paidAt: string;
}

export interface OrderAccessResponse {
  orderId: string;
  accessGranted: true;
}

export class OrderConfirmationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);

    this.name = "OrderConfirmationError";
    this.statusCode = statusCode;
  }
}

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
): value is OrderPaymentStatus {
  return (
    value === "paid" ||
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

function isFulfillmentStatus(
  value: unknown,
): value is OrderFulfillmentStatus {
  return (
    value === "unfulfilled" ||
    value === "processing" ||
    value === "packed" ||
    value === "shipped" ||
    value === "out_for_delivery" ||
    value === "delivered"
  );
}

function validateOrderId(orderId: string): void {
  if (!UUID_PATTERN.test(orderId)) {
    throw new OrderConfirmationError(
      "Invalid order ID",
      400,
    );
  }
}

async function postJson(
  path: string,
  body: Record<string, unknown>,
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

    signal: signal
      ? AbortSignal.any([
        signal,
        AbortSignal.timeout(30_000),
      ])
      : AbortSignal.timeout(30_000),
  });

  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    throw new OrderConfirmationError(
      "Invalid server response",
      response.status,
    );
  }

  const result: unknown = await response.json();

  if (!response.ok) {
    const message = isRecord(result) &&
        typeof result.error === "string"
      ? result.error
      : "Order confirmation request failed";

    throw new OrderConfirmationError(
      message,
      response.status,
    );
  }

  if (!isRecord(result)) {
    throw new OrderConfirmationError(
      "Invalid order confirmation response",
      502,
    );
  }

  return result;
}

// ============================================================
// EXCHANGE TEMPORARY CHECKOUT AUTHORIZATION
// ============================================================

export async function createOrderAccess(
  orderId: string,
  checkoutToken: string,
  signal?: AbortSignal,
): Promise<OrderAccessResponse> {
  validateOrderId(orderId);

  if (!TOKEN_PATTERN.test(checkoutToken)) {
    throw new OrderConfirmationError(
      "Invalid checkout authorization",
      400,
    );
  }

  const result = await postJson(
    "/api/orders/access",
    {
      orderId,
      checkoutToken,
    },
    signal,
  );

  if (
    result.orderId !== orderId ||
    result.accessGranted !== true
  ) {
    throw new OrderConfirmationError(
      "Invalid order access response",
      502,
    );
  }

  return {
    orderId,
    accessGranted: true,
  };
}

// ============================================================
// RETRIEVE PERSISTENT ORDER CONFIRMATION
// ============================================================

export async function getOrderConfirmation(
  orderId: string,
  signal?: AbortSignal,
): Promise<OrderConfirmation> {
  validateOrderId(orderId);

  const result = await postJson(
    "/api/orders/confirmation",
    {
      orderId,
    },
    signal,
  );

  if (
    result.orderId !== orderId ||
    typeof result.amount !== "number" ||
    !Number.isFinite(result.amount) ||
    result.amount < 0 ||
    result.currency !== "sek" ||
    !isPaymentStatus(result.paymentStatus) ||
    !isOrderStatus(result.orderStatus) ||
    !isFulfillmentStatus(result.fulfillmentStatus) ||
    typeof result.paidAt !== "string" ||
    !Number.isFinite(Date.parse(result.paidAt))
  ) {
    throw new OrderConfirmationError(
      "Invalid order confirmation data",
      502,
    );
  }

  return {
    orderId,
    amount: result.amount,
    currency: result.currency,
    paymentStatus: result.paymentStatus,
    orderStatus: result.orderStatus,
    fulfillmentStatus: result.fulfillmentStatus,
    paidAt: result.paidAt,
  };
}
