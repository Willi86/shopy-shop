import { adminOrderRequest, isOrderId } from "./adminOrderService";

// ============================================================
// TYPES
// ============================================================

export type OrderHistoryField =
  | "order_status"
  | "payment_status"
  | "fulfillment_status"
  | "return_status"
  | "carrier"
  | "tracking_number"
  | "refund_amount"
  | "admin_note";

export type OrderHistoryEntry = {
  id: string;
  orderId: string;

  changedBy: string | null;
  githubAdminId: string | null;

  fieldName: OrderHistoryField;

  oldValue: string | null;
  newValue: string | null;

  note: string | null;
  createdAt: string;
};

// ============================================================
// VALIDATION
// ============================================================

const HISTORY_FIELDS: readonly OrderHistoryField[] = [
  "order_status",
  "payment_status",
  "fulfillment_status",
  "return_status",
  "carrier",
  "tracking_number",
  "refund_amount",
  "admin_note",
];

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function invalidHistory(): Error {
  return new Error(
    "No se ha podido verificar el historial del pedido.",
  );
}

function readNullableString(
  value: unknown,
): string | null {
  if (value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw invalidHistory();
  }

  return value;
}

// ============================================================
// MAP HISTORY ENTRY
// ============================================================

function mapHistoryEntry(
  value: unknown,
  orderId: string,
): OrderHistoryEntry {
  if (
    !isRecord(value) ||
    !isOrderId(value.id) ||
    !isOrderId(value.order_id) ||
    value.order_id.toLowerCase() !== orderId ||
    typeof value.created_at !== "string" ||
    !Number.isFinite(
      Date.parse(value.created_at),
    )
  ) {
    throw invalidHistory();
  }

  const fieldName = HISTORY_FIELDS.find(
    (field) => field === value.field_name,
  );

  if (!fieldName) {
    throw invalidHistory();
  }

  const githubAdminId = value.github_admin_id ?? null;

  if (
    githubAdminId !== null &&
    !isOrderId(githubAdminId)
  ) {
    throw invalidHistory();
  }

  return {
    id: value.id,

    orderId: value.order_id,

    changedBy: readNullableString(
      value.changed_by,
    ),

    githubAdminId,

    fieldName,

    oldValue: readNullableString(
      value.old_value,
    ),

    newValue: readNullableString(
      value.new_value,
    ),

    note: readNullableString(
      value.note,
    ),

    createdAt: value.created_at,
  };
}

// ============================================================
// GET ORDER HISTORY
// ============================================================

export async function getOrderHistory(
  orderId: string,
  signal?: AbortSignal,
): Promise<OrderHistoryEntry[]> {
  if (!isOrderId(orderId)) {
    throw new Error(
      "La referencia del pedido no es válida.",
    );
  }

  const normalizedOrderId = orderId.toLowerCase();

  const data = await adminOrderRequest(
    `/api/admin/orders/${
      encodeURIComponent(
        normalizedOrderId,
      )
    }/history`,
    {
      method: "GET",
      signal,
    },
  );

  if (
    !isRecord(data) ||
    !Array.isArray(data.history)
  ) {
    throw invalidHistory();
  }

  return data.history.map(
    (entry: unknown) =>
      mapHistoryEntry(
        entry,
        normalizedOrderId,
      ),
  );
}
