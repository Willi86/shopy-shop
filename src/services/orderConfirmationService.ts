import { isMoney, isStripeCurrency } from "../lib/commerce";

import type { StripeCurrency } from "../lib/commerce";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const API_URL = (
  import.meta.env.VITE_API_URL ||
  "http://localhost:3001"
).replace(/\/+$/, "");

const REQUEST_TIMEOUT_MS = 30_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

// ============================================================
// 2. TYPES
// ============================================================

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

  currency: StripeCurrency;

  paymentStatus: OrderPaymentStatus;

  orderStatus: OrderStatus;

  fulfillmentStatus: OrderFulfillmentStatus;

  paidAt: string;
}

export interface OrderAccessResponse {
  orderId: string;

  accessGranted: true;
}

// ============================================================
// 3. STRUCTURED ERROR HANDLING
// ============================================================

export class OrderConfirmationError extends Error {
  readonly statusCode: number;

  constructor(
    message: string,
    statusCode: number,
  ) {
    super(message);

    this.name = "OrderConfirmationError";

    this.statusCode = statusCode;
  }
}

function getApiErrorMessage(
  statusCode: number,
): string {
  switch (statusCode) {
    case 400:
      return "No hemos podido verificar los datos de tu pedido.";

    case 401:
    case 403:
      return "No hemos podido verificar tu acceso a este pedido.";

    case 404:
      return "No hemos podido encontrar la confirmación de tu pedido.";

    case 408:
      return "Estamos tardando más de lo habitual en consultar tu pedido.";

    case 409:
      return "La confirmación de tu pedido todavía no está disponible. Inténtalo de nuevo en unos instantes.";

    case 429:
      return "Espera unos instantes antes de volver a consultar tu pedido.";

    default:
      if (statusCode >= 500) {
        return "El servicio de confirmación de pedidos no está disponible temporalmente.";
      }

      return "No hemos podido consultar tu pedido. Inténtalo de nuevo.";
  }
}

// ============================================================
// 4. VALIDATION HELPERS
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

function isUuid(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    UUID_PATTERN.test(value)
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

function isValidPaidAt(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value))
  );
}

function normalizeOrderId(
  orderId: string,
): string {
  if (!isUuid(orderId)) {
    throw new OrderConfirmationError(
      "La referencia de tu pedido no es válida.",
      400,
    );
  }

  return orderId.toLowerCase();
}

function isMatchingOrderId(
  value: unknown,
  expectedOrderId: string,
): boolean {
  return (
    isUuid(value) &&
    value.toLowerCase() === expectedOrderId
  );
}

// ============================================================
// 5. SHARED AUTHENTICATED API REQUEST
// ============================================================

async function postJson(
  path: string,
  body: Record<string, unknown>,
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

  // ----------------------------------------------------------
  // A. Send request
  // ----------------------------------------------------------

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
      throw new OrderConfirmationError(
        getApiErrorMessage(408),
        408,
      );
    }

    throw new OrderConfirmationError(
      "No hemos podido conectar con el servicio de pedidos. Comprueba tu conexión e inténtalo de nuevo.",
      0,
    );
  }

  // ----------------------------------------------------------
  // B. Validate response content type
  // ----------------------------------------------------------

  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();

  if (!contentType.includes("application/json")) {
    throw new OrderConfirmationError(
      response.ok
        ? "No hemos podido verificar la respuesta del servicio de pedidos."
        : getApiErrorMessage(response.status),
      response.ok ? 502 : response.status,
    );
  }

  // ----------------------------------------------------------
  // C. Parse response
  // ----------------------------------------------------------

  let result: unknown;

  try {
    result = await response.json();
  } catch {
    signal?.throwIfAborted();

    if (timeoutSignal.aborted) {
      throw new OrderConfirmationError(
        getApiErrorMessage(408),
        408,
      );
    }

    throw new OrderConfirmationError(
      response.ok
        ? "No hemos podido verificar la información de tu pedido."
        : getApiErrorMessage(response.status),
      response.ok ? 502 : response.status,
    );
  }

  signal?.throwIfAborted();

  // ----------------------------------------------------------
  // D. Handle backend errors
  // ----------------------------------------------------------

  if (!response.ok) {
    throw new OrderConfirmationError(
      getApiErrorMessage(response.status),
      response.status,
    );
  }

  // ----------------------------------------------------------
  // E. Validate successful response
  // ----------------------------------------------------------

  if (!isRecord(result)) {
    throw new OrderConfirmationError(
      "No hemos podido verificar la información de tu pedido.",
      502,
    );
  }

  return result;
}

// ============================================================
// 6. EXCHANGE TEMPORARY CHECKOUT AUTHORIZATION
// ============================================================

export async function createOrderAccess(
  orderId: string,
  checkoutToken: string,
  signal?: AbortSignal,
): Promise<OrderAccessResponse> {
  const normalizedOrderId = normalizeOrderId(orderId);

  if (
    typeof checkoutToken !== "string" ||
    !TOKEN_PATTERN.test(checkoutToken)
  ) {
    throw new OrderConfirmationError(
      "No hemos podido verificar la autorización de tu pedido.",
      400,
    );
  }

  signal?.throwIfAborted();

  // Exchange the temporary checkout token for
  // persistent order confirmation access.
  //
  // The backend is responsible for issuing
  // and validating the HttpOnly access cookie.
  //
  // The frontend must never create or modify
  // the persistent authorization cookie.

  const result = await postJson(
    "/api/orders/access",
    {
      orderId: normalizedOrderId,

      checkoutToken,
    },
    signal,
  );

  if (
    !isMatchingOrderId(
      result.orderId,
      normalizedOrderId,
    ) ||
    result.accessGranted !== true
  ) {
    throw new OrderConfirmationError(
      "No hemos podido verificar el acceso a tu pedido.",
      502,
    );
  }

  return {
    orderId: normalizedOrderId,

    accessGranted: true,
  };
}

// ============================================================
// 7. RETRIEVE PERSISTENT ORDER CONFIRMATION
// ============================================================

export async function getOrderConfirmation(
  orderId: string,
  signal?: AbortSignal,
): Promise<OrderConfirmation> {
  const normalizedOrderId = normalizeOrderId(orderId);

  signal?.throwIfAborted();

  // Only the order identifier is submitted.
  //
  // Persistent authorization is provided by
  // the backend-issued HttpOnly cookie.
  //
  // An order identifier alone must never
  // authorize access to an order.

  const result = await postJson(
    "/api/orders/confirmation",
    {
      orderId: normalizedOrderId,
    },
    signal,
  );

  const {
    amount,
    currency,
    paymentStatus,
    orderStatus,
    fulfillmentStatus,
    paidAt,
  } = result;

  // ----------------------------------------------------------
  // A. Verify order identity
  // ----------------------------------------------------------

  if (
    !isMatchingOrderId(
      result.orderId,
      normalizedOrderId,
    )
  ) {
    throw new OrderConfirmationError(
      "No hemos podido verificar la referencia de tu pedido.",
      502,
    );
  }

  // ----------------------------------------------------------
  // B. Verify monetary information
  // ----------------------------------------------------------

  if (
    !isMoney(amount) ||
    !isStripeCurrency(currency)
  ) {
    throw new OrderConfirmationError(
      "No hemos podido verificar el importe de tu pedido.",
      502,
    );
  }

  // ----------------------------------------------------------
  // C. Verify payment and order statuses
  // ----------------------------------------------------------

  if (
    !isPaymentStatus(paymentStatus) ||
    !isOrderStatus(orderStatus) ||
    !isFulfillmentStatus(fulfillmentStatus) ||
    !isValidPaidAt(paidAt)
  ) {
    throw new OrderConfirmationError(
      "No hemos podido verificar el estado de tu pedido.",
      502,
    );
  }

  // ----------------------------------------------------------
  // D. Return validated order confirmation
  // ----------------------------------------------------------

  return {
    orderId: normalizedOrderId,

    amount,

    currency,

    paymentStatus,

    orderStatus,

    fulfillmentStatus,

    paidAt,
  };
}
