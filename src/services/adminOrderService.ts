import { type Currency, isCurrency, isMoney } from "../lib/commerce";

// ============================================================
// CONFIGURATION
// ============================================================

const API_BASE_URL = import.meta.env.DEV
  ? (
    import.meta.env.VITE_API_URL ??
      "http://localhost:3001"
  ).replace(/\/+$/, "")
  : "";

const REQUEST_TIMEOUT_MS = 30_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================
// STATUS TYPES
// ============================================================

export type OrderStatus =
  | "active"
  | "completed"
  | "cancelled";

export type PaymentStatus =
  | "pending"
  | "paid"
  | "failed"
  | "partially_refunded"
  | "refunded";

export type FulfillmentStatus =
  | "unfulfilled"
  | "processing"
  | "packed"
  | "shipped"
  | "out_for_delivery"
  | "delivered";

export type ReturnStatus =
  | "none"
  | "requested"
  | "approved"
  | "rejected"
  | "in_transit"
  | "received"
  | "damaged"
  | "refunded"
  | "replacement_requested"
  | "replacement_sent";

// ============================================================
// ORDER TYPES
// ============================================================

export type AdminOrderItem = {
  id: string;
  productName: string;
  price: number;
  quantity: number;
};

export type AdminOrder = {
  id: string;

  customerName: string;
  customerEmail: string;
  customerAddress: string;

  postalCode: string;
  city: string;

  currency: Currency;
  totalPrice: number;

  shippingPrice: number | null;
  shippingMethod: string | null;
  estimatedDeliveryDate: string | null;

  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  returnStatus: ReturnStatus;

  carrier: string | null;
  trackingNumber: string | null;

  paidAt: string | null;
  packedAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  returnRequestedAt: string | null;
  returnedAt: string | null;

  refundAmount: number | null;
  adminNote: string | null;

  createdAt: string;
  updatedAt: string;

  items: AdminOrderItem[];
};

// ============================================================
// VALIDATION HELPERS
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

export function isOrderId(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    UUID_PATTERN.test(value)
  );
}

function invalidResponse(): Error {
  return new Error(
    "El servidor ha devuelto información de pedidos no válida.",
  );
}

function readString(value: unknown): string {
  if (typeof value !== "string") {
    throw invalidResponse();
  }

  return value;
}

function readNullableString(
  value: unknown,
): string | null {
  if (value === null) {
    return null;
  }

  return readString(value);
}

function readDate(value: unknown): string {
  const date = readString(value);

  if (!Number.isFinite(Date.parse(date))) {
    throw invalidResponse();
  }

  return date;
}

function readNullableDate(
  value: unknown,
): string | null {
  return value === null ? null : readDate(value);
}

function readMoney(value: unknown): number {
  if (!isMoney(value)) {
    throw invalidResponse();
  }

  return value;
}

function readNullableMoney(
  value: unknown,
): number | null {
  return value === null ? null : readMoney(value);
}

function readStatus<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T {
  const status = allowed.find(
    (item) => item === value,
  );

  if (status === undefined) {
    throw invalidResponse();
  }

  return status;
}

// ============================================================
// STATUS VALIDATION
// ============================================================

const ORDER_STATUSES: readonly OrderStatus[] = [
  "active",
  "completed",
  "cancelled",
];

const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  "pending",
  "paid",
  "failed",
  "partially_refunded",
  "refunded",
];

const FULFILLMENT_STATUSES: readonly FulfillmentStatus[] = [
  "unfulfilled",
  "processing",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
];

const RETURN_STATUSES: readonly ReturnStatus[] = [
  "none",
  "requested",
  "approved",
  "rejected",
  "in_transit",
  "received",
  "damaged",
  "refunded",
  "replacement_requested",
  "replacement_sent",
];

// ============================================================
// ORDER ITEM MAPPING
// ============================================================

function mapOrderItem(
  value: unknown,
): AdminOrderItem {
  if (
    !isRecord(value) ||
    !isOrderId(value.id) ||
    typeof value.quantity !== "number" ||
    !Number.isSafeInteger(value.quantity) ||
    value.quantity <= 0
  ) {
    throw invalidResponse();
  }

  return {
    id: value.id,

    productName: readString(
      value.product_name,
    ),

    price: readMoney(value.price),

    quantity: value.quantity,
  };
}

// ============================================================
// ORDER MAPPING
// ============================================================

function mapOrder(value: unknown): AdminOrder {
  if (
    !isRecord(value) ||
    !isOrderId(value.id) ||
    !isCurrency(value.currency) ||
    !Array.isArray(value.order_items)
  ) {
    throw invalidResponse();
  }

  const totalPrice = readMoney(
    value.total_price,
  );

  const refundAmount = readNullableMoney(
    value.refund_amount,
  );

  return {
    id: value.id,

    customerName: readString(
      value.customer_name,
    ),

    customerEmail: readString(
      value.customer_email,
    ),

    customerAddress: readString(
      value.customer_address,
    ),

    postalCode: readString(
      value.postal_code,
    ),

    city: readString(value.city),

    currency: value.currency,

    totalPrice,

    shippingPrice: readNullableMoney(
      value.shipping_price,
    ),

    shippingMethod: readNullableString(
      value.shipping_method,
    ),

    estimatedDeliveryDate: readNullableDate(
      value.estimated_delivery_date,
    ),

    orderStatus: readStatus(
      value.order_status,
      ORDER_STATUSES,
    ),

    paymentStatus: readStatus(
      value.payment_status,
      PAYMENT_STATUSES,
    ),

    fulfillmentStatus: readStatus(
      value.fulfillment_status,
      FULFILLMENT_STATUSES,
    ),

    returnStatus: readStatus(
      value.return_status,
      RETURN_STATUSES,
    ),

    carrier: readNullableString(
      value.carrier,
    ),

    trackingNumber: readNullableString(
      value.tracking_number,
    ),

    paidAt: readNullableDate(
      value.paid_at,
    ),

    packedAt: readNullableDate(
      value.packed_at,
    ),

    shippedAt: readNullableDate(
      value.shipped_at,
    ),

    deliveredAt: readNullableDate(
      value.delivered_at,
    ),

    cancelledAt: readNullableDate(
      value.cancelled_at,
    ),

    returnRequestedAt: readNullableDate(
      value.return_requested_at,
    ),

    returnedAt: readNullableDate(
      value.returned_at,
    ),

    refundAmount,

    adminNote: readNullableString(
      value.admin_note,
    ),

    createdAt: readDate(
      value.created_at,
    ),

    updatedAt: readDate(
      value.updated_at,
    ),

    items: value.order_items.map(
      mapOrderItem,
    ),
  };
}

// ============================================================
// SHARED ADMIN ORDER API CLIENT
// ============================================================

export async function adminOrderRequest(
  path: string,
  options: RequestInit = {},
): Promise<unknown> {
  options.signal?.throwIfAborted();

  const timeoutSignal = AbortSignal.timeout(
    REQUEST_TIMEOUT_MS,
  );

  const signal = options.signal
    ? AbortSignal.any([
      options.signal,
      timeoutSignal,
    ])
    : timeoutSignal;

  const headers = new Headers(
    options.headers,
  );

  headers.set(
    "Accept",
    "application/json",
  );

  let response: Response;

  try {
    response = await fetch(
      `${API_BASE_URL}${path}`,
      {
        ...options,
        headers,
        signal,

        credentials: "include",

        cache: "no-store",
      },
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }

    if (timeoutSignal.aborted) {
      throw new Error(
        "La solicitud está tardando demasiado. Comprueba el estado del pedido antes de volver a intentarlo.",
      );
    }

    throw new Error(
      "No se ha podido conectar con el servidor.",
    );
  }

  if (response.status === 401) {
    throw new Error(
      "Tu sesión de administrador ha caducado. Inicia sesión con GitHub.",
    );
  }

  if (response.status === 403) {
    throw new Error(
      "No tienes permiso para realizar esta operación.",
    );
  }

  let data: unknown;

  try {
    data = await response.json();
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }

    if (timeoutSignal.aborted) {
      throw new Error(
        "La respuesta del servidor está tardando demasiado.",
      );
    }

    throw new Error(
      "No se ha podido verificar la respuesta del servidor.",
    );
  }

  options.signal?.throwIfAborted();

  if (!response.ok) {
    const message = isRecord(data) &&
        typeof data.error === "string"
      ? data.error
      : "No se ha podido completar la operación.";

    throw new Error(message);
  }

  return data;
}

// ============================================================
// GET ADMIN ORDERS
// ============================================================

export async function getAdminOrders(
  signal?: AbortSignal,
): Promise<AdminOrder[]> {
  const data = await adminOrderRequest(
    "/api/admin/orders",
    {
      method: "GET",
      signal,
    },
  );

  if (
    !isRecord(data) ||
    !Array.isArray(data.orders)
  ) {
    throw invalidResponse();
  }

  const orders = data.orders.map(
    mapOrder,
  );

  const seenIds = new Set<string>();

  for (const order of orders) {
    if (seenIds.has(order.id)) {
      throw invalidResponse();
    }

    seenIds.add(order.id);
  }

  return orders;
}
