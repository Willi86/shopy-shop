import { Router } from "express";
import { z } from "zod";

import { requireCustomer } from "../../auth/googleAuthRoutes.js";

import { currencySchema } from "../commerce/commerceService.js";

// ============================================================
// 1. VALIDATION
// ============================================================

const customerOrderSchema = z.object({
  id: z.uuid(),

  created_at: z.string().refine((value) => Number.isFinite(Date.parse(value))),

  total_price: z.number().finite().nonnegative(),

  currency: currencySchema,

  order_status: z.enum(["active", "completed", "cancelled"]),

  payment_status: z.enum([
    "pending",
    "paid",
    "failed",
    "partially_refunded",
    "refunded",
  ]),

  fulfillment_status: z.enum([
    "unfulfilled",
    "processing",
    "packed",
    "shipped",
    "out_for_delivery",
    "delivered",
  ]),
});

const customerOrdersSchema = z.array(customerOrderSchema).max(100);

// ============================================================
// 2. CUSTOMER ORDER ROUTER
// ============================================================

export function createCustomerOrderRouter({ paymentDb }) {
  if (typeof paymentDb !== "function") {
    throw new TypeError("Payment database helper is required");
  }

  const router = Router();

  // All routes require a valid Google customer session.

  router.use(requireCustomer);

  // ==========================================================
  // GET /api/customers/me/orders
  // ==========================================================

  router.get("/me/orders", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store, private, max-age=0");

    const customerId = res.locals.customerId;

    if (!z.uuid().safeParse(customerId).success) {
      return res.status(401).json({
        error: "Authentication required",
      });
    }

    try {
      // ------------------------------------------------------
      // A. Retrieve customer-owned orders
      // ------------------------------------------------------

      const params = new URLSearchParams({
        select: [
          "id",
          "created_at",
          "total_price",
          "currency",
          "order_status",
          "payment_status",
          "fulfillment_status",
        ].join(","),

        customer_id: `eq.${customerId}`,

        order: "created_at.desc,id.desc",

        limit: "100",
      });

      const response = await paymentDb(`/rest/v1/orders?${params.toString()}`);

      // ------------------------------------------------------
      // B. Validate database response
      // ------------------------------------------------------

      const orders = customerOrdersSchema.parse(response);

      // ------------------------------------------------------
      // C. Return customer order history
      // ------------------------------------------------------

      return res.status(200).json({
        orders: orders.map((order) => ({
          id: order.id,

          createdAt: order.created_at,

          totalPrice: order.total_price,

          // Always use the original order currency.
          // Never use the current store currency.

          currency: order.currency,

          orderStatus: order.order_status,

          paymentStatus: order.payment_status,

          fulfillmentStatus: order.fulfillment_status,
        })),
      });
    } catch (error) {
      console.error("Customer order history failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });

      return res.status(500).json({
        error: "Could not load customer orders",
      });
    }
  });

  return router;
}
