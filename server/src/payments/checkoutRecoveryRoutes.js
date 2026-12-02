import { Router } from "express";
import { z } from "zod";

import { requireCartUser } from "../../auth/cartAuth.js";

import { createRecoverableCheckoutToken } from "./checkoutToken.js";

import {
  recoverExpiredCheckout,
  ExpiredCheckoutRecoveryError,
} from "./expiredCheckoutRecovery.js";

import {
  currencySchema,
  moneySchema,
  toMinorUnits,
} from "../commerce/commerceService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const recoverySchema = z.strictObject({
  attemptId: z.uuid(),
});

const attemptSchema = z.object({
  cart_id: z.uuid(),

  order_id: z.uuid(),

  request_hash: z.string().regex(/^[a-f0-9]{64}$/),
});

const orderSchema = z.object({
  id: z.uuid(),

  total_price: moneySchema.refine((value) => value > 0),

  currency: currencySchema,

  customer_id: z.uuid().nullable(),

  checkout_token_hash: z.string().regex(/^[a-f0-9]{64}$/),

  payment_status: z.enum([
    "pending",
    "paid",
    "failed",
    "partially_refunded",
    "refunded",
  ]),

  order_status: z.enum(["active", "completed", "cancelled"]),

  stock_deducted: z.boolean(),

  paid_at: z.string().nullable(),
});

const sessionSchema = z.object({
  session_id: z.string().regex(/^cs_test_[a-zA-Z0-9]+$/),

  order_id: z.uuid(),

  status: z.enum(["open", "complete", "expired", "failed"]),
});

// ============================================================
// 2. RESPONSE SECURITY
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  next();
}

// ============================================================
// 3. DATABASE LOOKUP
// ============================================================

async function findDatabaseRecord({
  paymentDb,
  table,
  filters,
  fields,
  schema,
}) {
  const params = new URLSearchParams({
    ...filters,

    select: fields.join(","),

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/${table}?${params}`);

  const records = z.array(schema).max(1).parse(response);

  return records[0] ?? null;
}

// ============================================================
// 4. ORIGINAL CHECKOUT ATTEMPT
// ============================================================

async function findCheckoutAttempt({ paymentDb, attemptId, cartUserId }) {
  return findDatabaseRecord({
    paymentDb,

    table: "checkout_order_attempts",

    filters: {
      attempt_id: `eq.${attemptId}`,

      cart_user_id: `eq.${cartUserId}`,
    },

    fields: ["cart_id", "order_id", "request_hash"],

    schema: attemptSchema,
  });
}

// ============================================================
// 5. ORIGINAL ORDER
// ============================================================

async function findOrder(paymentDb, orderId) {
  const order = await findDatabaseRecord({
    paymentDb,

    table: "orders",

    filters: {
      id: `eq.${orderId}`,
    },

    fields: [
      "id",
      "total_price",
      "currency",
      "customer_id",
      "checkout_token_hash",
      "payment_status",
      "order_status",
      "stock_deducted",
      "paid_at",
    ],

    schema: orderSchema,
  });

  if (order && order.id !== orderId) {
    throw new Error("Order identity mismatch");
  }

  return order;
}

// ============================================================
// 6. ORIGINAL STRIPE SESSION
// ============================================================

async function findStripeSession(paymentDb, orderId) {
  return findDatabaseRecord({
    paymentDb,

    table: "stripe_checkout_sessions",

    filters: {
      order_id: `eq.${orderId}`,
    },

    fields: ["session_id", "order_id", "status"],

    schema: sessionSchema,
  });
}

// ============================================================
// 7. AUTHORIZATION RESPONSES
// ============================================================

function respondUnauthorized(res) {
  return res.status(403).json({
    code: "RECOVERY_UNAUTHORIZED",

    error: "Invalid checkout authorization",
  });
}

function respondUnavailable(res) {
  return res.status(409).json({
    code: "CHECKOUT_NOT_RECOVERABLE",

    error: "Checkout is not available for recovery",
  });
}

// ============================================================
// 8. RECOVERY ROUTER
// ============================================================

export function createCheckoutRecoveryRouter({
  stripe,
  paymentDb,
  optionalCustomer,
}) {
  if (!stripe || typeof stripe.checkout?.sessions?.retrieve !== "function") {
    throw new TypeError("Stripe client is required");
  }

  if (typeof paymentDb !== "function") {
    throw new TypeError("Payment database helper is required");
  }

  if (typeof optionalCustomer !== "function") {
    throw new TypeError("Customer authentication middleware is required");
  }

  const router = Router();

  router.post(
    "/checkout/recover",

    preventCaching,

    optionalCustomer,

    requireCartUser,

    async (req, res) => {
      // ------------------------------------------------------
      // A. Validate request
      // ------------------------------------------------------

      const parsed = recoverySchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          code: "INVALID_RECOVERY_REQUEST",

          error: "Invalid checkout recovery request",
        });
      }

      const attemptId = parsed.data.attemptId.toLowerCase();

      const cartUserResult = z.uuid().safeParse(res.locals.cartUserId);

      if (!cartUserResult.success) {
        return res.status(401).json({
          code: "CART_AUTH_INVALID",

          error: "Invalid cart authorization",
        });
      }

      const cartUserId = cartUserResult.data.toLowerCase();

      const customerId = res.locals.customerId ?? null;

      try {
        // ----------------------------------------------------
        // B. Find original authenticated checkout attempt
        // ----------------------------------------------------

        const attempt = await findCheckoutAttempt({
          paymentDb,

          attemptId,

          cartUserId,
        });

        if (!attempt) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // C. Retrieve original order
        // ----------------------------------------------------

        const order = await findOrder(
          paymentDb,

          attempt.order_id,
        );

        if (!order) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // D. Verify customer ownership
        // ----------------------------------------------------

        if (order.customer_id !== customerId) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // E. Reproduce original checkout authorization
        // ----------------------------------------------------

        const authorization = createRecoverableCheckoutToken({
          attemptId,

          cartId: attempt.cart_id,

          cartUserId,

          requestHash: attempt.request_hash,
        });

        if (authorization.tokenHash !== order.checkout_token_hash) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // F. Protect completed or paid orders
        // ----------------------------------------------------

        if (
          order.payment_status !== "pending" ||
          order.stock_deducted !== false ||
          order.paid_at !== null
        ) {
          return respondUnavailable(res);
        }

        if (
          order.order_status !== "active" &&
          order.order_status !== "cancelled"
        ) {
          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // G. Retrieve original Stripe session
        // ----------------------------------------------------

        const storedSession = await findStripeSession(
          paymentDb,

          order.id,
        );

        if (!storedSession) {
          return respondUnavailable(res);
        }

        if (storedSession.order_id !== order.id) {
          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // H. Validate original order amount
        // ----------------------------------------------------

        // All store amounts are denominated in EUR.
        //
        // Stripe amounts are represented in integer cents.
        //
        // Recovery validates an existing payment session;
        // it does not create a new Stripe charge.

        let amount;

        try {
          amount = toMinorUnits(order.total_price);
        } catch {
          return respondUnavailable(res);
        }

        if (amount <= 0) {
          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // I. Verify expiration and register replacement
        // ----------------------------------------------------

        const recovery = await recoverExpiredCheckout({
          stripe,

          paymentDb,

          orderId: order.id,

          attemptId,

          cartUserId,

          sessionId: storedSession.session_id,

          checkoutToken: authorization.token,

          amount,
        });

        // ----------------------------------------------------
        // J. Handle delayed webhook processing
        // ----------------------------------------------------

        if (recovery.status === "awaiting_expiration_confirmation") {
          res.setHeader("Retry-After", "2");

          return res.status(503).json({
            code: "CHECKOUT_RECOVERY_PENDING",

            error: "Checkout recovery is pending",
          });
        }

        // ----------------------------------------------------
        // K. Reject potentially payable sessions
        // ----------------------------------------------------

        if (recovery.status === "not_recoverable") {
          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // L. Return persistent replacement attempt
        // ----------------------------------------------------

        if (
          recovery.status !== "recovered" ||
          recovery.orderId !== order.id ||
          recovery.originalAttemptId !== attemptId ||
          !z.uuid().safeParse(recovery.replacementAttemptId).success
        ) {
          throw new Error("Invalid recovery result");
        }

        return res.status(200).json({
          status: "recovered",

          originalOrderId: order.id,

          originalAttemptId: attemptId,

          replacementAttemptId: recovery.replacementAttemptId,
        });
      } catch (error) {
        // ----------------------------------------------------
        // M. Handle recovery errors
        // ----------------------------------------------------

        if (error instanceof ExpiredCheckoutRecoveryError) {
          console.warn("Checkout recovery rejected", {
            attemptId,

            code: error.code,
          });

          if (error.code === "RECOVERY_UNAUTHORIZED") {
            return respondUnauthorized(res);
          }

          if (
            error.code === "CANCELLATION_REJECTED" ||
            error.code === "REPLACEMENT_REJECTED" ||
            error.code === "SESSION_VERIFICATION_FAILED" ||
            error.code === "ORDER_VERIFICATION_FAILED"
          ) {
            return respondUnavailable(res);
          }
        }

        // ----------------------------------------------------
        // N. Handle unexpected failures
        // ----------------------------------------------------

        console.error("Checkout recovery failed", {
          attemptId,

          type: error instanceof Error ? error.name : "UnknownError",
        });

        return res.status(500).json({
          code: "CHECKOUT_RECOVERY_FAILED",

          error: "Could not recover checkout",
        });
      }
    },
  );

  return router;
}
