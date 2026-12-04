import { isCurrency, isMoney, toMinorUnits } from "../lib/commerce";

import {
  type AdminOrder,
  adminOrderRequest,
  type FulfillmentStatus,
  isOrderId,
  type OrderStatus,
  type PaymentStatus,
  type ReturnStatus,
} from "./adminOrderService";

// ============================================================
// TYPES
// ============================================================

export type UpdateOrderInput = {
  orderId: string;

  currentOrder: AdminOrder;

  orderStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  fulfillmentStatus: FulfillmentStatus;
  returnStatus: ReturnStatus;

  carrier: string | null;
  trackingNumber: string | null;

  refundAmount: number | null;
  adminNote: string | null;

  note?: string;
};

// ============================================================
// HELPERS
// ============================================================

function normalizeText(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim() ?? "";

  return trimmed.length > 0 ? trimmed : null;
}

function moneyValuesEqual(
  first: number | null,
  second: number | null,
): boolean {
  if (
    first === null ||
    second === null
  ) {
    return first === second;
  }

  return (
    toMinorUnits(first) ===
      toMinorUnits(second)
  );
}

function validateTextLength(
  value: string | null,
  maximum: number,
  message: string,
): void {
  if (
    value !== null &&
    value.length > maximum
  ) {
    throw new Error(message);
  }
}

// ============================================================
// VALIDATE ORDER MANAGEMENT
// ============================================================

function validateOrderUpdate(
  input: UpdateOrderInput,
): void {
  const currentOrder = input.currentOrder;

  // ----------------------------------------------------------
  // ORDER IDENTITY
  // ----------------------------------------------------------

  if (
    !isOrderId(input.orderId) ||
    !isOrderId(currentOrder.id) ||
    input.orderId.toLowerCase() !==
      currentOrder.id.toLowerCase()
  ) {
    throw new Error(
      "La referencia del pedido no es válida.",
    );
  }

  // ----------------------------------------------------------
  // CURRENCY AND AMOUNTS
  // ----------------------------------------------------------

  if (
    !isCurrency(currentOrder.currency) ||
    !isMoney(currentOrder.totalPrice)
  ) {
    throw new Error(
      "La moneda o el importe del pedido no son válidos.",
    );
  }

  if (
    input.refundAmount !== null &&
    !isMoney(input.refundAmount)
  ) {
    throw new Error(
      "El importe del reembolso no es válido.",
    );
  }

  if (
    currentOrder.refundAmount !== null &&
    !isMoney(currentOrder.refundAmount)
  ) {
    throw new Error(
      "El importe actual del reembolso requiere una revisión.",
    );
  }

  if (
    input.refundAmount !== null &&
    toMinorUnits(input.refundAmount) >
      toMinorUnits(currentOrder.totalPrice)
  ) {
    throw new Error(
      "El reembolso no puede superar el importe total del pedido.",
    );
  }

  // ----------------------------------------------------------
  // PROTECT PAYMENT STATUS
  // ----------------------------------------------------------

  if (
    input.paymentStatus !==
      currentOrder.paymentStatus
  ) {
    throw new Error(
      "El estado del pago solo puede modificarse mediante Stripe.",
    );
  }

  // ----------------------------------------------------------
  // PROTECT REFUND AMOUNT
  // ----------------------------------------------------------

  if (
    !moneyValuesEqual(
      input.refundAmount,
      currentOrder.refundAmount,
    )
  ) {
    throw new Error(
      "Los reembolsos deben gestionarse mediante Stripe.",
    );
  }

  // ----------------------------------------------------------
  // PROTECT ORDER CANCELLATION
  // ----------------------------------------------------------

  if (
    input.orderStatus === "cancelled" &&
    currentOrder.orderStatus !== "cancelled"
  ) {
    throw new Error(
      "La cancelación requiere un proceso específico de gestión del pago.",
    );
  }

  if (
    currentOrder.orderStatus === "cancelled" &&
    (
      input.orderStatus !== "cancelled" ||
      input.fulfillmentStatus !==
        currentOrder.fulfillmentStatus
    )
  ) {
    throw new Error(
      "No se puede reabrir ni preparar un pedido cancelado.",
    );
  }

  // ----------------------------------------------------------
  // PROTECT UNPAID ORDER FULFILLMENT
  // ----------------------------------------------------------

  const isPaid = currentOrder.paymentStatus === "paid" ||
    currentOrder.paymentStatus ===
      "partially_refunded";

  if (
    input.fulfillmentStatus !==
      currentOrder.fulfillmentStatus &&
    input.fulfillmentStatus !==
      "unfulfilled" &&
    !isPaid
  ) {
    throw new Error(
      "El pedido debe estar pagado antes de prepararlo.",
    );
  }

  // ----------------------------------------------------------
  // VALIDATE ORDER COMPLETION
  // ----------------------------------------------------------

  if (
    input.orderStatus === "completed" &&
    (
      input.fulfillmentStatus !==
        "delivered" ||
      !isPaid
    )
  ) {
    throw new Error(
      "Solo se pueden completar pedidos pagados y entregados.",
    );
  }

  // ----------------------------------------------------------
  // VALIDATE RETURN REFUND STATUS
  // ----------------------------------------------------------

  if (
    input.returnStatus === "refunded" &&
    currentOrder.paymentStatus !==
      "partially_refunded" &&
    currentOrder.paymentStatus !==
      "refunded"
  ) {
    throw new Error(
      "El reembolso debe estar confirmado antes de actualizar la devolución.",
    );
  }

  // ----------------------------------------------------------
  // VALIDATE SHIPPING INFORMATION
  // ----------------------------------------------------------

  const carrier = normalizeText(
    input.carrier,
  );

  const trackingNumber = normalizeText(
    input.trackingNumber,
  );

  if (
    (
      input.fulfillmentStatus === "shipped" ||
      input.fulfillmentStatus ===
        "out_for_delivery"
    ) &&
    (!carrier || !trackingNumber)
  ) {
    throw new Error(
      "Introduce el transportista y el número de seguimiento.",
    );
  }

  // ----------------------------------------------------------
  // VALIDATE TEXT LIMITS
  // ----------------------------------------------------------

  validateTextLength(
    carrier,
    100,
    "El nombre del transportista no puede superar los 100 caracteres.",
  );

  validateTextLength(
    trackingNumber,
    100,
    "El número de seguimiento no puede superar los 100 caracteres.",
  );

  validateTextLength(
    normalizeText(input.adminNote),
    5000,
    "La nota interna no puede superar los 5.000 caracteres.",
  );

  validateTextLength(
    normalizeText(input.note),
    2000,
    "La nota del historial no puede superar los 2.000 caracteres.",
  );
}

// ============================================================
// UPDATE ORDER MANAGEMENT
// ============================================================

export async function updateOrderManagement(
  input: UpdateOrderInput,
): Promise<void> {
  validateOrderUpdate(input);

  const normalizedOrderId = input.orderId.toLowerCase();

  const data = await adminOrderRequest(
    `/api/admin/orders/${
      encodeURIComponent(
        normalizedOrderId,
      )
    }`,
    {
      method: "PATCH",

      headers: {
        "Content-Type": "application/json",
      },

      body: JSON.stringify({
        orderStatus: input.orderStatus,

        paymentStatus: input.currentOrder.paymentStatus,

        fulfillmentStatus: input.fulfillmentStatus,

        returnStatus: input.returnStatus,

        carrier: normalizeText(
          input.carrier,
        ),

        trackingNumber: normalizeText(
          input.trackingNumber,
        ),

        refundAmount: input.currentOrder.refundAmount,

        adminNote: normalizeText(
          input.adminNote,
        ),

        historyNote: normalizeText(
          input.note,
        ),
      }),
    },
  );

  if (
    typeof data !== "object" ||
    data === null ||
    !("success" in data) ||
    data.success !== true ||
    !("currency" in data) ||
    !isCurrency(data.currency)
  ) {
    throw new Error(
      "No se ha podido verificar la actualización. Comprueba el estado del pedido antes de volver a intentarlo.",
    );
  }
}
