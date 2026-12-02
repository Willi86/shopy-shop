import { Router } from "express";
import { z } from "zod";

// ============================================================
// ORDER STATUS SCHEMAS
// ============================================================

const orderStatus = z.enum(["active", "completed", "cancelled"]);

const paymentStatus = z.enum([
  "pending",
  "paid",
  "failed",
  "partially_refunded",
  "refunded",
]);

const fulfillmentStatus = z.enum([
  "unfulfilled",
  "processing",
  "packed",
  "shipped",
  "out_for_delivery",
  "delivered",
]);

const returnStatus = z.enum([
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
]);

const idSchema = z.uuid();

const updateOrderSchema = z.strictObject({
  orderStatus,

  paymentStatus,

  fulfillmentStatus,

  returnStatus,

  carrier: z.string().trim().max(100).nullable(),

  trackingNumber: z.string().trim().max(100).nullable(),

  refundAmount: z.number().finite().min(0).max(99999999.99).nullable(),

  adminNote: z.string().trim().max(5000).nullable(),

  historyNote: z.string().trim().max(2000).nullable(),
});

// ============================================================
// EXPLICIT DATABASE COLUMNS
// ============================================================

const ORDER_COLUMNS = [
  "id",
  "customer_name",
  "customer_email",
  "customer_address",
  "postal_code",
  "city",
  "total_price",
  "order_status",
  "payment_status",
  "fulfillment_status",
  "return_status",
  "carrier",
  "tracking_number",
  "paid_at",
  "packed_at",
  "shipped_at",
  "delivered_at",
  "cancelled_at",
  "return_requested_at",
  "returned_at",
  "refund_amount",
  "admin_note",
  "created_at",
  "updated_at",
  "order_items(id,product_name,price,quantity)",
].join(",");

const HISTORY_COLUMNS = [
  "id",
  "order_id",
  "changed_by",
  "github_admin_id",
  "field_name",
  "old_value",
  "new_value",
  "note",
  "created_at",
].join(",");

// ============================================================
// HELPERS
// ============================================================

function normalizeText(value) {
  const trimmed = value?.trim() ?? "";

  return trimmed.length > 0 ? trimmed : null;
}

function logError(operation, error) {
  console.error("[ADMIN ORDERS]", {
    operation,
    errorName: error instanceof Error ? error.name : "UnknownError",
  });
}

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");

  res.setHeader("Pragma", "no-cache");

  next();
}

// ============================================================
// ADMINISTRATOR ORDER ROUTER
// ============================================================

/**
 * Mount behind the verified GitHub administrator middleware.
 *
 * app.use(
 *   "/api/admin",
 *   requireGithubAdmin,
 *   createAdminOrderRouter({ paymentDb }),
 * );
 */

export function createAdminOrderRouter({ paymentDb }) {
  if (typeof paymentDb !== "function") {
    throw new TypeError("Admin order router requires paymentDb.");
  }

  const router = Router();

  router.use("/orders", preventCaching);

  // ==========================================================
  // GET /api/admin/orders
  // ==========================================================

  router.get("/orders", async (_req, res) => {
    try {
      const params = new URLSearchParams({
        select: ORDER_COLUMNS,

        order: "created_at.desc,id.asc",

        limit: "500",
      });

      const orders = await paymentDb(`/rest/v1/orders?${params}`);

      if (!Array.isArray(orders)) {
        throw new Error("Invalid database order response.");
      }

      return res.json({
        orders,
      });
    } catch (error) {
      logError("list_orders", error);

      return res.status(502).json({
        error: "No se han podido cargar los pedidos.",
        code: "ORDERS_LOAD_FAILED",
      });
    }
  });

  // ==========================================================
  // GET /api/admin/orders/:id/history
  // ==========================================================

  router.get("/orders/:id/history", async (req, res) => {
    const id = idSchema.safeParse(req.params.id);

    if (!id.success) {
      return res.status(400).json({
        error: "El identificador del pedido no es válido.",
        code: "INVALID_ORDER_ID",
      });
    }

    try {
      const params = new URLSearchParams({
        select: HISTORY_COLUMNS,

        order_id: `eq.${id.data}`,

        order: "created_at.desc,id.desc",
      });

      const history = await paymentDb(
        `/rest/v1/order_status_history?${params}`,
      );

      if (!Array.isArray(history)) {
        throw new Error("Invalid database history response.");
      }

      return res.json({
        history,
      });
    } catch (error) {
      logError("load_order_history", error);

      return res.status(502).json({
        error: "No se ha podido cargar el historial del pedido.",
        code: "ORDER_HISTORY_LOAD_FAILED",
      });
    }
  });

  // ==========================================================
  // PATCH /api/admin/orders/:id
  // ==========================================================

  router.patch("/orders/:id", async (req, res) => {
    // The administrator identity must come from the
    // verified backend session, never from the request body.

    const adminId = idSchema.safeParse(res.locals.githubAdmin?.id);

    if (!adminId.success) {
      return res.status(401).json({
        error: "Se requiere una sesión de administrador.",
        code: "ADMIN_AUTH_REQUIRED",
      });
    }

    const id = idSchema.safeParse(req.params.id);

    if (!id.success) {
      return res.status(400).json({
        error: "El identificador del pedido no es válido.",
        code: "INVALID_ORDER_ID",
      });
    }

    const parsed = updateOrderSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        error: "La información del pedido no es válida.",
        code: "INVALID_ORDER_DATA",
        details: z.treeifyError(parsed.error),
      });
    }

    const data = parsed.data;

    try {
      // ======================================================
      // LOAD CURRENT ORDER
      // ======================================================

      const params = new URLSearchParams({
        select: [
          "id",
          "order_status",
          "payment_status",
          "fulfillment_status",
          "return_status",
          "refund_amount",
          "stock_deducted",
        ].join(","),

        id: `eq.${id.data}`,

        limit: "1",
      });

      const orders = await paymentDb(`/rest/v1/orders?${params}`);

      if (!Array.isArray(orders)) {
        throw new Error("Invalid database order response.");
      }

      const currentOrder = orders[0];

      if (!currentOrder) {
        return res.status(404).json({
          error: "No se ha encontrado el pedido.",
          code: "ORDER_NOT_FOUND",
        });
      }

      // ======================================================
      // PROTECT PAYMENT STATUS
      // ======================================================

      if (data.paymentStatus !== currentOrder.payment_status) {
        return res.status(409).json({
          error: "El estado del pago solo puede modificarse mediante Stripe.",

          code: "PAYMENT_STATUS_PROTECTED",
        });
      }

      // ======================================================
      // PROTECT REFUND AMOUNT
      // ======================================================

      const currentRefundAmount =
        currentOrder.refund_amount === null
          ? null
          : Number(currentOrder.refund_amount);

      if (data.refundAmount !== currentRefundAmount) {
        return res.status(409).json({
          error: "Los reembolsos deben gestionarse mediante Stripe.",

          code: "REFUND_AMOUNT_PROTECTED",
        });
      }

      // ======================================================
      // PROTECT ORDER CANCELLATION
      // ======================================================

      if (
        data.orderStatus === "cancelled" &&
        currentOrder.order_status !== "cancelled"
      ) {
        return res.status(409).json({
          error:
            "La cancelación requiere un proceso específico de gestión del pago.",

          code: "CANCELLATION_WORKFLOW_REQUIRED",
        });
      }

      if (
        currentOrder.order_status === "cancelled" &&
        (data.orderStatus !== "cancelled" ||
          data.fulfillmentStatus !== currentOrder.fulfillment_status)
      ) {
        return res.status(409).json({
          error: "No se puede reabrir ni preparar un pedido cancelado.",

          code: "ORDER_CANCELLED",
        });
      }

      // ======================================================
      // PROTECT UNPAID ORDER FULFILLMENT
      // ======================================================

      const isPaid =
        currentOrder.payment_status === "paid" ||
        currentOrder.payment_status === "partially_refunded";

      if (
        data.fulfillmentStatus !== currentOrder.fulfillment_status &&
        data.fulfillmentStatus !== "unfulfilled" &&
        (!isPaid || currentOrder.stock_deducted !== true)
      ) {
        return res.status(409).json({
          error:
            "El pedido debe estar pagado y tener el stock confirmado antes de prepararlo.",

          code: "ORDER_PAYMENT_REQUIRED",
        });
      }

      // ======================================================
      // VALIDATE ORDER COMPLETION
      // ======================================================

      if (
        data.orderStatus === "completed" &&
        (data.fulfillmentStatus !== "delivered" || !isPaid)
      ) {
        return res.status(409).json({
          error: "Solo se pueden completar pedidos pagados y entregados.",

          code: "ORDER_NOT_READY_FOR_COMPLETION",
        });
      }

      // ======================================================
      // VALIDATE RETURN REFUND STATUS
      // ======================================================

      if (
        data.returnStatus === "refunded" &&
        currentOrder.payment_status !== "partially_refunded" &&
        currentOrder.payment_status !== "refunded"
      ) {
        return res.status(409).json({
          error:
            "El reembolso debe estar confirmado antes de actualizar la devolución.",

          code: "REFUND_CONFIRMATION_REQUIRED",
        });
      }

      // ======================================================
      // VALIDATE SHIPPING INFORMATION
      // ======================================================

      const carrier = normalizeText(data.carrier);

      const trackingNumber = normalizeText(data.trackingNumber);

      if (
        (data.fulfillmentStatus === "shipped" ||
          data.fulfillmentStatus === "out_for_delivery") &&
        (!carrier || !trackingNumber)
      ) {
        return res.status(400).json({
          error: "Introduce el transportista y el número de seguimiento.",

          code: "SHIPPING_INFORMATION_REQUIRED",
        });
      }

      // ======================================================
      // ATOMIC DATABASE UPDATE AND AUDIT HISTORY
      // ======================================================

      await paymentDb("/rest/v1/rpc/update_order_management", {
        method: "POST",

        body: JSON.stringify({
          p_order_id: id.data,

          p_order_status: data.orderStatus,

          p_payment_status: data.paymentStatus,

          p_fulfillment_status: data.fulfillmentStatus,

          p_return_status: data.returnStatus,

          p_carrier: carrier,

          p_tracking_number: trackingNumber,

          p_refund_amount: data.refundAmount,

          p_admin_note: normalizeText(data.adminNote),

          p_history_note: normalizeText(data.historyNote),

          // Trusted administrator identity.
          p_github_admin_id: adminId.data,
        }),
      });

      return res.json({
        success: true,

        message: "El pedido se ha actualizado correctamente.",
      });
    } catch (error) {
      logError("update_order", error);

      return res.status(502).json({
        error:
          "No se ha podido actualizar el pedido. Comprueba su estado antes de volver a intentarlo.",

        code: "ORDER_UPDATE_FAILED",
      });
    }
  });

  return router;
}
