import { Router } from "express";
import { z } from "zod";

import { createCheckoutToken, verifyCheckoutToken } from "./checkoutToken.js";

import {
  normalizePostalCode,
  validateServicePoint,
} from "../shipping/shippingService.js";

const CURRENCY = "sek";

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

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

function createStripeIdempotencyKey(orderId) {
  return `sururhome-checkout-v1-${orderId}`;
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
  await paymentDb("/rest/v1/stripe_checkout_sessions", {
    method: "POST",

    headers: {
      Prefer: "resolution=ignore-duplicates",
    },

    body: JSON.stringify({
      session_id: sessionId,
      order_id: orderId,
      status: "open",
    }),
  });

  const storedSession = await findStoredStripeSession(paymentDb, orderId);

  if (!storedSession || storedSession.session_id !== sessionId) {
    throw new Error("Stripe session persistence conflict");
  }

  return storedSession;
}

export function createStripeCheckoutRouter({
  stripe,
  paymentDb,
  optionalCustomer,
  frontendOrigin,
}) {
  const router = Router();

  // ==========================================================
  // 1. CREATE ORDER AND CHECKOUT AUTHORIZATION TOKEN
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
  // 2. CREATE OR REUSE AUTHORIZED STRIPE CHECKOUT SESSION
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
        // 2.1 VERIFY CHECKOUT AUTHORIZATION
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

        // Registered customers must also own the order.
        // Guest orders are authorized through the secure token.

        if (
          order.customer_id !== null &&
          order.customer_id !== res.locals.customerId
        ) {
          return res.status(403).json({
            error: "Invalid or expired checkout authorization",
          });
        }

        // ----------------------------------------------------
        // 2.2 VERIFY ORDER PAYMENT STATE
        // ----------------------------------------------------

        if (
          order.payment_status !== "pending" ||
          order.order_status !== "active"
        ) {
          return res.status(409).json({
            error: "Order is not available for payment",
          });
        }

        // Keep SEK until Spanish-market localization.

        const amountInOre = Math.round(Number(order.total_price) * 100);

        if (!Number.isSafeInteger(amountInOre) || amountInOre < 100) {
          return res.status(400).json({
            error: "Invalid order amount",
          });
        }

        // ----------------------------------------------------
        // 2.3 CHECK FOR AN EXISTING STRIPE SESSION
        // ----------------------------------------------------

        const storedSession = await findStoredStripeSession(paymentDb, orderId);

        if (storedSession) {
          const existingSession = await stripe.checkout.sessions.retrieve(
            storedSession.session_id,
          );

          if (!isMatchingStripeSession(existingSession, orderId, amountInOre)) {
            console.error("Existing Stripe session verification failed", {
              orderId,
            });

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

        // ----------------------------------------------------
        // 2.4 CREATE STRIPE SESSION WITH IDEMPOTENCY
        // ----------------------------------------------------

        const session = await stripe.checkout.sessions.create(
          {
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

                  unit_amount: amountInOre,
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
          },

          {
            idempotencyKey: createStripeIdempotencyKey(orderId),
          },
        );

        // ----------------------------------------------------
        // 2.5 VERIFY THE CREATED SESSION
        // ----------------------------------------------------

        if (
          !session.id ||
          !isMatchingStripeSession(session, orderId, amountInOre)
        ) {
          throw new Error("Stripe returned an invalid checkout session");
        }

        // ----------------------------------------------------
        // 2.6 PERSIST AND VERIFY SESSION OWNERSHIP
        // ----------------------------------------------------

        await storeStripeSession(paymentDb, orderId, session.id);

        // An idempotent response may contain an older session.
        // Retrieve its current state before returning its URL.

        const currentSession = await stripe.checkout.sessions.retrieve(
          session.id,
        );

        if (
          !isMatchingStripeSession(currentSession, orderId, amountInOre) ||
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
        // Never log checkout tokens, credentials or payment URLs.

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
