import { Router } from "express";
import { z } from "zod";

import {
  currencySchema,
  moneySchema,
  toStripeCurrency,
  STORE_CURRENCY,
} from "../commerce/commerceService.js";

import { verifyCheckoutToken } from "../payments/checkoutToken.js";

import {
  createOrderAccessToken,
  hashOrderAccessToken,
} from "./orderAccessToken.js";

import {
  setOrderAccessCookie,
  readOrderAccessCookie,
  clearOrderAccessCookie,
} from "./orderAccessCookie.js";

// ============================================================
// 1. VALIDATION SCHEMAS
// ============================================================

const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);

const confirmationCurrencySchema = z.literal(toStripeCurrency(STORE_CURRENCY));

const orderAccessSchema = z.strictObject({
  orderId: z.uuid(),

  checkoutToken: tokenSchema,
});

const orderConfirmationSchema = z.strictObject({
  orderId: z.uuid(),
});

const registrationResultSchema = z.object({
  status: z.literal("registered"),

  orderId: z.uuid(),

  tokenId: z.uuid(),
});

const confirmationResultSchema = z.object({
  status: z.literal("authorized"),

  orderId: z.uuid(),

  amount: moneySchema,

  currency: confirmationCurrencySchema,

  paymentStatus: z.enum(["paid", "partially_refunded", "refunded"]),

  orderStatus: z.enum(["active", "completed", "cancelled"]),

  fulfillmentStatus: z.enum([
    "unfulfilled",
    "processing",
    "packed",
    "shipped",
    "out_for_delivery",
    "delivered",
  ]),

  paidAt: z.string().refine((value) => Number.isFinite(Date.parse(value))),
});

const orderAuthorizationSchema = z.object({
  id: z.uuid(),

  currency: currencySchema,

  customer_id: z.uuid().nullable(),

  payment_status: z.enum([
    "pending",
    "paid",
    "failed",
    "partially_refunded",
    "refunded",
  ]),

  stock_deducted: z.boolean(),

  paid_at: z.string().nullable(),

  checkout_token_hash: z.string().nullable(),

  checkout_token_expires_at: z.string().nullable(),
});

// ============================================================
// 2. DATABASE HELPERS
// ============================================================

async function callRpc(paymentDb, functionName, parameters) {
  return paymentDb(`/rest/v1/rpc/${functionName}`, {
    method: "POST",

    body: JSON.stringify(parameters),
  });
}

async function findOrder(paymentDb, orderId) {
  const parameters = new URLSearchParams({
    id: `eq.${orderId}`,

    select: [
      "id",
      "currency",
      "customer_id",
      "payment_status",
      "stock_deducted",
      "paid_at",
      "checkout_token_hash",
      "checkout_token_expires_at",
    ].join(","),

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/orders?${parameters.toString()}`, {
    method: "GET",
  });

  const orders = z.array(orderAuthorizationSchema).max(1).parse(response);

  const order = orders[0] ?? null;

  if (order && order.id !== orderId) {
    throw new Error("Order authorization identity mismatch");
  }

  return order;
}

async function retrieveConfirmation(paymentDb, orderId, accessToken) {
  return callRpc(
    paymentDb,

    "get_order_confirmation",

    {
      p_order_id: orderId,

      p_token_hash: hashOrderAccessToken(accessToken),
    },
  );
}

// ============================================================
// 3. SECURITY HELPERS
// ============================================================

function preventCaching(res) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  res.setHeader("Pragma", "no-cache");

  res.setHeader("Referrer-Policy", "no-referrer");
}

function unauthorized(res) {
  return res.status(403).json({
    error: "Invalid or expired order authorization",
  });
}

function isConfirmedOrder(order) {
  return (
    order.payment_status === "paid" &&
    order.stock_deducted === true &&
    typeof order.paid_at === "string" &&
    Number.isFinite(Date.parse(order.paid_at))
  );
}

function hasCustomerOwnership(order, customerId) {
  if (order.customer_id === null) {
    return true;
  }

  return (
    typeof customerId === "string" &&
    typeof order.customer_id === "string" &&
    customerId === order.customer_id
  );
}

function validateConfirmation(confirmation, order) {
  // The authoritative database response must
  // match both the order identity and currency.

  const result = confirmationResultSchema.parse(confirmation);

  if (result.orderId !== order.id) {
    throw new Error("Order confirmation mismatch");
  }

  if (result.currency !== toStripeCurrency(order.currency)) {
    throw new Error("Order confirmation currency mismatch");
  }

  return result;
}

function preventCrossSiteRequests(req, res, next) {
  const frontendOrigin = new URL(
    process.env.FRONTEND_ORIGIN ?? "http://localhost:5173",
  ).origin;

  const origin = req.get("origin");

  if (origin && origin !== frontendOrigin) {
    return res.status(403).json({
      error: "Request origin is not allowed",
    });
  }

  if (req.get("sec-fetch-site") === "cross-site") {
    return res.status(403).json({
      error: "Cross-site requests are not allowed",
    });
  }

  return next();
}

// ============================================================
// 4. ROUTER FACTORY
// ============================================================

export function createOrderConfirmationRouter({ paymentDb, optionalCustomer }) {
  if (typeof paymentDb !== "function") {
    throw new TypeError("Payment database helper is required");
  }

  if (typeof optionalCustomer !== "function") {
    throw new TypeError("Customer authentication middleware is required");
  }

  const router = Router();

  // ==========================================================
  // 4.1 EXCHANGE CHECKOUT AUTHORIZATION
  // POST /api/orders/access
  // ==========================================================

  router.post(
    "/orders/access",

    preventCrossSiteRequests,

    optionalCustomer,

    async (req, res) => {
      preventCaching(res);

      const parsed = orderAccessSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid order access request",
        });
      }

      const { orderId, checkoutToken } = parsed.data;

      try {
        const order = await findOrder(paymentDb, orderId);

        if (!order || !hasCustomerOwnership(order, res.locals.customerId)) {
          return unauthorized(res);
        }

        // Reuse an existing valid browser credential.
        // This does not require an unexpired checkout token.

        const existingToken = readOrderAccessCookie(req, orderId);

        if (existingToken) {
          const confirmation = await retrieveConfirmation(
            paymentDb,

            orderId,

            existingToken,
          );

          if (confirmation?.status === "authorized") {
            validateConfirmation(confirmation, order);

            return res.status(200).json({
              orderId,

              accessGranted: true,
            });
          }

          if (confirmation?.status === "unauthorized") {
            clearOrderAccessCookie(res, orderId);
          } else if (confirmation?.status === "unavailable") {
            return res.status(409).json({
              error: "Order confirmation is unavailable",
            });
          } else {
            throw new Error("Unexpected confirmation response");
          }
        }

        // New credentials require valid
        // checkout authorization.

        const authorized = verifyCheckoutToken({
          token: checkoutToken,

          tokenHash: order.checkout_token_hash,

          expiresAt: order.checkout_token_expires_at,
        });

        if (!authorized) {
          return unauthorized(res);
        }

        if (!isConfirmedOrder(order)) {
          return res.status(409).json({
            error: "Order payment is not confirmed",
          });
        }

        const { token, tokenHash } = createOrderAccessToken();

        const registration = await callRpc(
          paymentDb,

          "register_order_access_token",

          {
            p_order_id: orderId,

            p_token_hash: tokenHash,
          },
        );

        if (registration?.status === "token_limit_reached") {
          return res.status(409).json({
            code: "ORDER_ACCESS_LIMIT_REACHED",

            error: "Order access limit reached",
          });
        }

        if (registration?.status === "payment_not_confirmed") {
          return res.status(409).json({
            error: "Order payment is not confirmed",
          });
        }

        if (registration?.status === "order_not_found") {
          return unauthorized(res);
        }

        const result = registrationResultSchema.parse(registration);

        if (result.orderId !== orderId) {
          throw new Error("Order access registration mismatch");
        }

        // The persistent credential is delivered
        // only through an HttpOnly cookie.

        setOrderAccessCookie(
          res,

          result.orderId,

          token,
        );

        return res.status(201).json({
          orderId: result.orderId,

          accessGranted: true,
        });
      } catch (error) {
        console.error(
          "Order access registration failed",

          {
            orderId,

            errorName: error instanceof Error ? error.name : "UnknownError",
          },
        );

        return res.status(500).json({
          error: "Could not create order access",
        });
      }
    },
  );

  // ==========================================================
  // 4.2 READ PERSISTENT ORDER CONFIRMATION
  // POST /api/orders/confirmation
  // ==========================================================

  router.post(
    "/orders/confirmation",

    preventCrossSiteRequests,

    optionalCustomer,

    async (req, res) => {
      preventCaching(res);

      const parsed = orderConfirmationSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid order confirmation request",
        });
      }

      const { orderId } = parsed.data;

      try {
        // Read authorization from the HttpOnly
        // cookie, never from the JSON body.

        const accessToken = readOrderAccessCookie(req, orderId);

        if (!accessToken) {
          return unauthorized(res);
        }

        const order = await findOrder(paymentDb, orderId);

        if (!order || !hasCustomerOwnership(order, res.locals.customerId)) {
          return unauthorized(res);
        }

        const confirmation = await retrieveConfirmation(
          paymentDb,

          orderId,

          accessToken,
        );

        if (confirmation?.status === "unauthorized") {
          clearOrderAccessCookie(res, orderId);

          return unauthorized(res);
        }

        if (confirmation?.status === "unavailable") {
          return res.status(409).json({
            error: "Order confirmation is unavailable",
          });
        }

        const result = validateConfirmation(confirmation, order);

        return res.status(200).json({
          orderId: result.orderId,

          amount: result.amount,

          currency: result.currency,

          paymentStatus: result.paymentStatus,

          orderStatus: result.orderStatus,

          fulfillmentStatus: result.fulfillmentStatus,

          paidAt: result.paidAt,
        });
      } catch (error) {
        console.error(
          "Order confirmation request failed",

          {
            orderId,

            errorName: error instanceof Error ? error.name : "UnknownError",
          },
        );

        return res.status(500).json({
          error: "Could not retrieve order confirmation",
        });
      }
    },
  );

  return router;
}
