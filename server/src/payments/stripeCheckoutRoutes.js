import { Router } from "express";
import { z } from "zod";

import { createCheckoutToken, verifyCheckoutToken } from "./checkoutToken.js";

import {
  reserveStripeCheckout,
  StripeReservationError,
} from "./stripeCheckoutReservation.js";

import {
  normalizePostalCode,
  validateServicePoint,
} from "../shipping/shippingService.js";

const CURRENCY = "sek";

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;
const MINIMUM_RETRY_TIME_MS = 30_000;

const uuidSchema = z.uuid();

const checkoutSchema = z.object({
  customerName: z.string().trim().min(1).max(200),

  customerEmail: z.email(),

  customerAddress: z.string().trim().min(1).max(500),

  postalCode: z.string().trim().min(1).max(30),

  city: z.string().trim().min(1).max(150),

  shippingMethod: z.enum(["pickup", "home"]),

  pickupPointId: z.string().trim().min(1).max(100).optional(),

  items: z
    .array(
      z.object({
        productId: uuidSchema,
        quantity: z.number().int().min(1).max(100),
      }),
    )
    .min(1)
    .max(100),
});

const stripeCheckoutSchema = z.object({
  orderId: uuidSchema,

  checkoutToken: z.string().regex(/^[a-f0-9]{64}$/),
});

// ============================================================
// 1. SHARED PAYMENT HELPERS
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

function isMatchingStripeSession(session, orderId, amount) {
  return (
    session.mode === "payment" &&
    session.livemode === false &&
    session.client_reference_id === orderId &&
    session.metadata?.orderId === orderId &&
    session.currency === CURRENCY &&
    session.amount_total === amount
  );
}

function isPayableStripeSession(session) {
  return (
    session.status === "open" &&
    session.payment_status === "unpaid" &&
    typeof session.url === "string" &&
    session.url.startsWith("https://checkout.stripe.com/") &&
    session.expires_at * 1000 > Date.now()
  );
}

function buildStripeRequestParameters({ orderId, amount, frontendOrigin }) {
  return {
    mode: "payment",

    adaptive_pricing: {
      enabled: false,
    },

    client_reference_id: orderId,

    metadata: {
      orderId,
    },

    line_items: [
      {
        price_data: {
          currency: CURRENCY,

          product_data: {
            name: `SururHome order ${orderId.slice(0, 8)}`,
          },

          unit_amount: amount,
        },

        quantity: 1,
      },
    ],

    success_url:
      `${frontendOrigin}/checkout/success` +
      "?session_id={CHECKOUT_SESSION_ID}",

    cancel_url:
      `${frontendOrigin}/checkout/cancel` +
      `?order_id=${encodeURIComponent(orderId)}`,
  };
}

// ============================================================
// 2. STRIPE SESSION DATABASE OPERATIONS
// ============================================================

async function findStoredStripeSession(paymentDb, orderId) {
  const params = new URLSearchParams({
    order_id: `eq.${orderId}`,
    select: "session_id,order_id,status",
    limit: "1",
  });

  const sessions = await paymentDb(
    `/rest/v1/stripe_checkout_sessions?${params}`,
  );

  if (!Array.isArray(sessions)) {
    throw new Error("Invalid Stripe session database response");
  }

  return sessions[0] ?? null;
}

async function storeStripeSession(paymentDb, orderId, sessionId) {
  const params = new URLSearchParams({
    on_conflict: "order_id",
  });

  await paymentDb(`/rest/v1/stripe_checkout_sessions?${params}`, {
    method: "POST",

    headers: {
      Prefer: "resolution=ignore-duplicates,return=minimal",
    },

    body: JSON.stringify({
      session_id: sessionId,
      order_id: orderId,
      status: "open",
    }),
  });

  const storedSession = await findStoredStripeSession(paymentDb, orderId);

  if (
    !storedSession ||
    storedSession.order_id !== orderId ||
    storedSession.session_id !== sessionId
  ) {
    throw new Error("Stripe session persistence conflict");
  }

  return storedSession;
}

// ============================================================
// 3. EXISTING STRIPE SESSION VERIFICATION
// ============================================================

async function respondWithExistingSession({
  stripe,
  storedSession,
  orderId,
  amount,
  res,
}) {
  const existingSession = await stripe.checkout.sessions.retrieve(
    storedSession.session_id,
  );

  if (!isMatchingStripeSession(existingSession, orderId, amount)) {
    console.error("Existing Stripe session verification failed", { orderId });

    return res.status(409).json({
      error: "Payment session verification failed",
    });
  }

  if (
    storedSession.status === "open" &&
    isPayableStripeSession(existingSession)
  ) {
    return res.status(200).json({
      sessionId: existingSession.id,
      url: existingSession.url,
    });
  }

  return res.status(409).json({
    error: "Existing payment session is no longer available",
  });
}

// ============================================================
// 4. PAYMENT RESERVATION ERROR HANDLING
// ============================================================

function respondWithReservationError(error, orderId, res) {
  console.error("Stripe payment reservation rejected", {
    orderId,
    code: error.code,
  });

  switch (error.code) {
    case "RESERVATION_EXPIRED":
    case "RESERVATION_PARAMETERS_CHANGED":
      return res.status(409).json({
        error: "Payment requires reconciliation",
        code: error.code,
      });

    default:
      return res.status(500).json({
        error: "Could not initialize payment reservation",
      });
  }
}

// ============================================================
// 5. CHECKOUT ROUTER
// ============================================================

export function createStripeCheckoutRouter({
  stripe,
  paymentDb,
  optionalCustomer,
  frontendOrigin,
}) {
  const router = Router();

  // ==========================================================
  // 5.1 CREATE ORDER AND CHECKOUT AUTHORIZATION TOKEN
  // ==========================================================

  router.post(
    "/checkout",
    preventCaching,
    optionalCustomer,
    async (req, res) => {
      const parsed = checkoutSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid checkout information",
          details: z.treeifyError(parsed.error),
        });
      }

      const data = parsed.data;

      let postalCode;

      try {
        postalCode = normalizePostalCode(data.postalCode);
      } catch {
        return res.status(400).json({
          error: "Invalid Swedish postal code",
        });
      }

      let pickupPoint = null;

      if (data.shippingMethod === "pickup") {
        if (!data.pickupPointId) {
          return res.status(400).json({
            error: "Select a pickup point",
          });
        }

        try {
          pickupPoint = await validateServicePoint(
            postalCode,
            data.pickupPointId,
          );
        } catch {
          console.error("Pickup point validation failed");

          return res.status(502).json({
            error: "Could not validate pickup point",
          });
        }

        if (!pickupPoint) {
          return res.status(400).json({
            error: "Invalid pickup point for this postal code",
          });
        }
      } else if (data.pickupPointId) {
        return res.status(400).json({
          error: "Home delivery cannot have a pickup point",
        });
      }

      try {
        const { token, tokenHash, expiresAt } = createCheckoutToken();

        const orderId = await paymentDb("/rest/v1/rpc/create_checkout_order", {
          method: "POST",

          body: JSON.stringify({
            p_customer_name: data.customerName,
            p_customer_email: data.customerEmail,
            p_customer_address: data.customerAddress,
            p_postal_code: postalCode,
            p_city: data.city,
            p_items: data.items,
            p_shipping_method: data.shippingMethod,

            p_pickup_point: pickupPoint
              ? {
                  id: pickupPoint.id,
                  name: pickupPoint.name,
                }
              : null,

            p_customer_id: res.locals.customerId ?? null,
          }),
        });

        if (!uuidSchema.safeParse(orderId).success) {
          throw new Error("Database returned an invalid order ID");
        }

        const params = new URLSearchParams({
          id: `eq.${orderId}`,
          checkout_token_hash: "is.null",
          select: "id",
        });

        const updatedOrders = await paymentDb(`/rest/v1/orders?${params}`, {
          method: "PATCH",

          headers: {
            Prefer: "return=representation",
          },

          body: JSON.stringify({
            checkout_token_hash: tokenHash,
            checkout_token_expires_at: expiresAt,
            updated_at: new Date().toISOString(),
          }),
        });

        if (
          !Array.isArray(updatedOrders) ||
          updatedOrders.length !== 1 ||
          updatedOrders[0]?.id !== orderId
        ) {
          throw new Error("Could not initialize checkout authorization");
        }

        return res.status(201).json({
          orderId,
          checkoutToken: token,
        });
      } catch {
        console.error("Secure order creation failed");

        return res.status(500).json({
          error: "Could not create order",
        });
      }
    },
  );

  // ==========================================================
  // 5.2 CREATE OR REUSE AUTHORIZED STRIPE CHECKOUT SESSION
  // ==========================================================

  router.post(
    "/stripe/checkout",
    preventCaching,
    optionalCustomer,
    async (req, res) => {
      const parsed = stripeCheckoutSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid checkout authorization",
        });
      }

      const { orderId, checkoutToken } = parsed.data;

      try {
        // ----------------------------------------------------
        // A. Retrieve order
        // ----------------------------------------------------

        const params = new URLSearchParams({
          id: `eq.${orderId}`,

          select: [
            "id",
            "total_price",
            "payment_status",
            "order_status",
            "customer_id",
            "checkout_token_hash",
            "checkout_token_expires_at",
          ].join(","),

          limit: "1",
        });

        const orders = await paymentDb(`/rest/v1/orders?${params}`);

        const order = Array.isArray(orders) ? orders[0] : null;

        // ----------------------------------------------------
        // B. Verify checkout authorization
        // ----------------------------------------------------

        if (
          !order ||
          !verifyCheckoutToken({
            token: checkoutToken,
            tokenHash: order.checkout_token_hash,
            expiresAt: order.checkout_token_expires_at,
          })
        ) {
          return res.status(403).json({
            error: "Invalid or expired checkout authorization",
          });
        }

        if (
          order.customer_id !== null &&
          order.customer_id !== res.locals.customerId
        ) {
          return res.status(403).json({
            error: "Invalid or expired checkout authorization",
          });
        }

        // ----------------------------------------------------
        // C. Verify payment state
        // ----------------------------------------------------

        if (
          order.payment_status !== "pending" ||
          order.order_status !== "active"
        ) {
          return res.status(409).json({
            error: "Order is not available for payment",
          });
        }

        const amountInOre = Math.round(Number(order.total_price) * 100);

        if (!Number.isSafeInteger(amountInOre) || amountInOre < 100) {
          return res.status(400).json({
            error: "Invalid order amount",
          });
        }

        // ----------------------------------------------------
        // D. Reuse an existing payment session
        // ----------------------------------------------------

        const storedSession = await findStoredStripeSession(paymentDb, orderId);

        if (storedSession) {
          return await respondWithExistingSession({
            stripe,
            storedSession,
            orderId,
            amount: amountInOre,
            res,
          });
        }

        // ----------------------------------------------------
        // E. Build immutable Stripe request parameters
        // ----------------------------------------------------

        const requestParameters = buildStripeRequestParameters({
          orderId,
          amount: amountInOre,
          frontendOrigin,
        });

        // ----------------------------------------------------
        // F. Persist reservation BEFORE contacting Stripe
        // ----------------------------------------------------

        const reservation = await reserveStripeCheckout({
          paymentDb,
          orderId,
          requestParameters,
        });

        // ----------------------------------------------------
        // G. Check whether another request already saved
        //    the Stripe session while we were reserving
        // ----------------------------------------------------

        const concurrentSession = await findStoredStripeSession(
          paymentDb,
          orderId,
        );

        if (concurrentSession) {
          return await respondWithExistingSession({
            stripe,
            storedSession: concurrentSession,
            orderId,
            amount: amountInOre,
            res,
          });
        }

        // ----------------------------------------------------
        // H. Verify remaining reservation time
        // ----------------------------------------------------

        const remainingRetryTime =
          Date.parse(reservation.retryUntil) - Date.now();

        if (
          !Number.isFinite(remainingRetryTime) ||
          remainingRetryTime < MINIMUM_RETRY_TIME_MS
        ) {
          return res.status(409).json({
            error: "Payment requires reconciliation",
            code: "RESERVATION_EXPIRED",
          });
        }

        // Recheck token expiration before the external call.

        if (
          !verifyCheckoutToken({
            token: checkoutToken,
            tokenHash: order.checkout_token_hash,
            expiresAt: order.checkout_token_expires_at,
          })
        ) {
          return res.status(403).json({
            error: "Invalid or expired checkout authorization",
          });
        }

        // ----------------------------------------------------
        // I. Contact Stripe using persisted parameters
        // ----------------------------------------------------

        const session = await stripe.checkout.sessions.create(
          reservation.requestParameters,
          {
            idempotencyKey: reservation.idempotencyKey,

            timeout: STRIPE_REQUEST_TIMEOUT_MS,

            maxNetworkRetries: 0,
          },
        );

        // ----------------------------------------------------
        // J. Verify Stripe response
        // ----------------------------------------------------

        if (
          !session.id ||
          !isMatchingStripeSession(session, orderId, amountInOre)
        ) {
          throw new Error("Stripe returned an invalid checkout session");
        }

        // ----------------------------------------------------
        // K. Persist and verify the Stripe session
        // ----------------------------------------------------

        const persistedSession = await storeStripeSession(
          paymentDb,
          orderId,
          session.id,
        );

        // ----------------------------------------------------
        // L. Retrieve authoritative Stripe session state
        // ----------------------------------------------------

        const currentSession = await stripe.checkout.sessions.retrieve(
          session.id,
        );

        if (
          !isMatchingStripeSession(currentSession, orderId, amountInOre) ||
          persistedSession.status !== "open" ||
          !isPayableStripeSession(currentSession)
        ) {
          return res.status(409).json({
            error: "Payment session is no longer available",
          });
        }

        return res.status(201).json({
          sessionId: currentSession.id,
          url: currentSession.url,
        });
      } catch (error) {
        // ----------------------------------------------------
        // M. Handle reservation errors
        // ----------------------------------------------------

        if (error instanceof StripeReservationError) {
          return respondWithReservationError(error, orderId, res);
        }

        // ----------------------------------------------------
        // N. Handle concurrent Stripe idempotency requests
        // ----------------------------------------------------

        if (error?.code === "idempotency_key_in_use") {
          res.setHeader("Retry-After", "2");

          return res.status(503).json({
            error: "Payment initialization is in progress",
            code: "PAYMENT_INITIALIZATION_IN_PROGRESS",
          });
        }

        // ----------------------------------------------------
        // O. Handle unexpected failures safely
        // ----------------------------------------------------

        console.error("Stripe Checkout creation failed", {
          orderId,
          type: error?.type ?? error?.name ?? "UnknownError",
          code: error?.code ?? null,
        });

        return res.status(500).json({
          error: "Could not create Stripe Checkout session",
        });
      }
    },
  );

  return router;
}
