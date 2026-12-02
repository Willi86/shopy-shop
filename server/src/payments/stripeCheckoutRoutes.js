import { Router } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";

import { requireCartUser } from "../../auth/cartAuth.js";

import {
  createRecoverableCheckoutToken,
  verifyCheckoutToken,
} from "./checkoutToken.js";

import {
  reserveStripeCheckout,
  StripeReservationError,
} from "./stripeCheckoutReservation.js";

import {
  CommerceConfigurationError,
  currencySchema,
  moneySchema,
  STORE_COUNTRY,
  normalizeMarketPostalCode,
  toStripeCurrency,
  toMinorUnits,
} from "../commerce/commerceService.js";

import { createShippingService } from "../shipping/shippingService.js";

// ============================================================
// 1. CONFIGURATION AND VALIDATION
// ============================================================

const STRIPE_REQUEST_TIMEOUT_MS = 15_000;

const MINIMUM_RETRY_TIME_MS = 30_000;

const uuidSchema = z.uuid();

const checkoutSchema = z
  .object({
    attemptId: uuidSchema,

    cartId: uuidSchema,

    customerName: z.string().trim().min(1).max(200),

    customerEmail: z.email(),

    customerAddress: z.string().trim().min(1).max(500),

    postalCode: z.string().trim().min(1).max(30),

    city: z.string().trim().min(1).max(150),

    shippingMethod: z.enum(["pickup", "home"]),

    pickupPointId: z.string().trim().min(1).max(100).optional(),

    items: z
      .array(
        z
          .object({
            productId: uuidSchema,

            quantity: z.number().int().min(1).max(100),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

const stripeCheckoutSchema = z
  .object({
    orderId: uuidSchema,

    checkoutToken: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const checkoutResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("created"),

    orderId: uuidSchema,

    paymentStatus: z.string(),

    orderStatus: z.string(),
  }),

  z.object({
    status: z.literal("recovered"),

    orderId: uuidSchema,

    paymentStatus: z.string(),

    orderStatus: z.string(),
  }),

  z.object({
    status: z.literal("attempt_conflict"),
  }),

  z.object({
    status: z.literal("authorization_conflict"),
  }),

  z.object({
    status: z.literal("attempt_expired"),
  }),
]);

const checkoutAttemptSchema = z.object({
  cart_id: uuidSchema,

  request_hash: z.string().regex(/^[a-f0-9]{64}$/),

  order_id: uuidSchema,
});

const orderCurrencySchema = z.object({
  currency: currencySchema,
});

const paymentOrderSchema = z.object({
  id: uuidSchema,

  total_price: moneySchema.refine((value) => value > 0),

  currency: currencySchema,

  payment_status: z.string(),

  order_status: z.string(),

  customer_id: uuidSchema.nullable(),

  checkout_token_hash: z.string().nullable(),

  checkout_token_expires_at: z.string().nullable(),
});

// ============================================================
// 2. SHARED PAYMENT HELPERS
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  next();
}

function normalizeCheckoutItems(items) {
  const normalizedItems = items.map((item) => ({
    productId: item.productId.toLowerCase(),

    quantity: item.quantity,
  }));

  const productIds = new Set();

  for (const item of normalizedItems) {
    if (productIds.has(item.productId)) {
      return null;
    }

    productIds.add(item.productId);
  }

  return normalizedItems.sort((first, second) =>
    first.productId.localeCompare(second.productId),
  );
}

// ============================================================
// 3. CHECKOUT REQUEST FINGERPRINT
// ============================================================

// Preserve version 1 for compatibility with existing
// checkout attempts and recoverable authorization tokens.

function createCheckoutRequestHash({
  data,
  postalCode,
  items,
  customerId,
  cartUserId,
}) {
  const canonicalRequest = {
    version: 1,

    cartId: data.cartId.toLowerCase(),

    cartUserId: cartUserId.toLowerCase(),

    customerId: customerId?.toLowerCase() ?? null,

    customerName: data.customerName,

    customerEmail: data.customerEmail,

    customerAddress: data.customerAddress,

    postalCode,

    city: data.city,

    shippingMethod: data.shippingMethod,

    pickupPointId: data.shippingMethod === "pickup" ? data.pickupPointId : null,

    items,
  };

  return createHash("sha256")
    .update(JSON.stringify(canonicalRequest), "utf8")
    .digest("hex");
}

// ============================================================
// 4. EXISTING CHECKOUT ATTEMPT LOOKUP
// ============================================================

async function findCheckoutAttempt({ paymentDb, cartUserId, attemptId }) {
  const params = new URLSearchParams({
    cart_user_id: `eq.${cartUserId}`,

    attempt_id: `eq.${attemptId}`,

    select: "cart_id,request_hash,order_id",

    limit: "1",
  });

  const response = await paymentDb(
    `/rest/v1/checkout_order_attempts?${params}`,
  );

  const attempts = z.array(checkoutAttemptSchema).max(1).parse(response);

  return attempts[0] ?? null;
}

async function getOrderCurrency(paymentDb, orderId) {
  const params = new URLSearchParams({
    id: `eq.${orderId}`,

    select: "currency",

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/orders?${params}`);

  const orders = z.array(orderCurrencySchema).length(1).parse(response);

  return orders[0].currency;
}

// ============================================================
// 5. STRIPE SESSION HELPERS
// ============================================================

function isMatchingStripeSession(session, orderId, amount, currency) {
  return (
    session.mode === "payment" &&
    session.livemode === false &&
    session.client_reference_id === orderId &&
    session.metadata?.orderId === orderId &&
    session.currency === currency &&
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

function buildStripeRequestParameters({
  orderId,
  amount,
  currency,
  frontendOrigin,
}) {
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
          currency,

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
// 6. STRIPE SESSION DATABASE OPERATIONS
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
// 7. EXISTING STRIPE SESSION VERIFICATION
// ============================================================

async function respondWithExistingSession({
  stripe,
  storedSession,
  orderId,
  amount,
  currency,
  res,
}) {
  const existingSession = await stripe.checkout.sessions.retrieve(
    storedSession.session_id,
  );

  if (!isMatchingStripeSession(existingSession, orderId, amount, currency)) {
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

// ============================================================
// 8. PAYMENT RESERVATION ERROR HANDLING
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
// 9. CHECKOUT ROUTER
// ============================================================

export function createStripeCheckoutRouter({
  stripe,
  paymentDb,
  optionalCustomer,
  frontendOrigin,
}) {
  const router = Router();

  const shippingService = createShippingService({
    paymentDb,
  });

  // ==========================================================
  // 9.1 IDEMPOTENT ORDER CREATION
  // ==========================================================

  router.post(
    "/checkout",

    preventCaching,

    optionalCustomer,

    requireCartUser,

    async (req, res) => {
      const parsed = checkoutSchema.safeParse(req.body);

      if (!parsed.success) {
        return res.status(400).json({
          code: "INVALID_CHECKOUT",

          error: "Invalid checkout information",
        });
      }

      const data = parsed.data;

      const cartUserId = res.locals.cartUserId;

      const customerId = res.locals.customerId ?? null;

      const attemptId = data.attemptId.toLowerCase();

      const cartId = data.cartId.toLowerCase();

      if (!uuidSchema.safeParse(cartUserId).success) {
        return res.status(401).json({
          code: "CART_AUTH_INVALID",

          error: "Invalid cart authorization",
        });
      }

      // ------------------------------------------------------
      // A. Validate checkout items
      // ------------------------------------------------------

      const items = normalizeCheckoutItems(data.items);

      if (!items) {
        return res.status(400).json({
          code: "INVALID_CART",

          error: "Duplicate checkout products",
        });
      }

      if (data.shippingMethod === "pickup" && !data.pickupPointId) {
        return res.status(400).json({
          code: "PICKUP_POINT_REQUIRED",

          error: "Select a pickup point",
        });
      }

      if (data.shippingMethod === "home" && data.pickupPointId) {
        return res.status(400).json({
          code: "INVALID_SHIPPING_METHOD",

          error: "Home delivery cannot have a pickup point",
        });
      }

      try {
        // ----------------------------------------------------
        // B. Find existing checkout attempt
        // ----------------------------------------------------

        const existingAttempt = await findCheckoutAttempt({
          paymentDb,

          cartUserId,

          attemptId,
        });

        if (existingAttempt && existingAttempt.cart_id !== cartId) {
          return res.status(409).json({
            code: "CHECKOUT_ATTEMPT_CONFLICT",

            error: "Checkout attempt information has changed",
          });
        }

        // ----------------------------------------------------
        // C. Normalize postal code
        // ----------------------------------------------------

        let postalCode;

        let shippingOptions = null;

        if (existingAttempt) {
          // Verify that the existing order belongs
          // to the supported store currency.

          await getOrderCurrency(paymentDb, existingAttempt.order_id);
        }

        try {
          if (existingAttempt) {
            // Recover an existing checkout without
            // recalculating its shipping configuration.
            //
            // The store currently serves Spain.
            // Currency does not determine destination country.

            postalCode = normalizeMarketPostalCode(
              data.postalCode,
              STORE_COUNTRY,
            );
          } else {
            // Load current shipping configuration
            // only for a new checkout attempt.

            shippingOptions = await shippingService.getShippingOptions(
              data.postalCode,
            );

            postalCode = shippingOptions.postalCode;
          }
        } catch (error) {
          if (error instanceof CommerceConfigurationError) {
            throw error;
          }

          if (error instanceof z.ZodError) {
            return res.status(400).json({
              code: "INVALID_POSTAL_CODE",

              error: "Invalid postal code",
            });
          }

          throw error;
        }

        // ----------------------------------------------------
        // D. Create stable request fingerprint
        // ----------------------------------------------------

        const requestHash = createCheckoutRequestHash({
          data,

          postalCode,

          items,

          customerId,

          cartUserId,
        });

        if (existingAttempt && existingAttempt.request_hash !== requestHash) {
          return res.status(409).json({
            code: "CHECKOUT_ATTEMPT_CONFLICT",

            error: "Checkout attempt information has changed",
          });
        }

        // ----------------------------------------------------
        // E. Reproduce authorization token
        // ----------------------------------------------------

        const { token, tokenHash, expiresAt } = createRecoverableCheckoutToken({
          attemptId,

          cartId,

          cartUserId,

          requestHash,
        });

        // ----------------------------------------------------
        // F. Validate shipping for new orders
        // ----------------------------------------------------

        let pickupPoint = null;

        if (!existingAttempt) {
          const selectedMethod = shippingOptions?.methods.find(
            (method) => method.id === data.shippingMethod,
          );

          if (!selectedMethod) {
            return res.status(400).json({
              code: "SHIPPING_UNAVAILABLE",

              error:
                "Selected shipping method is unavailable for this postal code",
            });
          }

          if (data.shippingMethod === "pickup") {
            pickupPoint =
              shippingOptions.servicePoints.find(
                (point) => point.id === data.pickupPointId,
              ) ?? null;

            if (!pickupPoint) {
              return res.status(400).json({
                code: "INVALID_PICKUP_POINT",

                error: "Invalid pickup point for this postal code",
              });
            }
          }
        }

        // ----------------------------------------------------
        // G. Atomically create or recover order
        // ----------------------------------------------------

        const databaseResult = await paymentDb(
          "/rest/v1/rpc/create_idempotent_checkout_order",
          {
            method: "POST",

            body: JSON.stringify({
              p_attempt_id: attemptId,

              p_request_hash: requestHash,

              p_customer_name: data.customerName,

              p_customer_email: data.customerEmail,

              p_customer_address: data.customerAddress,

              p_postal_code: postalCode,

              p_city: data.city,

              p_items: items,

              p_shipping_method: data.shippingMethod,

              p_pickup_point: pickupPoint
                ? {
                    id: pickupPoint.id,

                    name: pickupPoint.name,
                  }
                : null,

              p_customer_id: customerId,

              p_checkout_token_hash: tokenHash,

              p_checkout_token_expires_at: expiresAt,

              p_cart_id: cartId,

              p_cart_user_id: cartUserId,
            }),
          },
        );

        // ----------------------------------------------------
        // H. Validate database response
        // ----------------------------------------------------

        const result = checkoutResultSchema.safeParse(databaseResult);

        if (!result.success) {
          throw new Error("Invalid checkout creation response");
        }

        const checkout = result.data;

        // ----------------------------------------------------
        // I. Handle conflicts and expired attempts
        // ----------------------------------------------------

        switch (checkout.status) {
          case "attempt_conflict":
            return res.status(409).json({
              code: "CHECKOUT_ATTEMPT_CONFLICT",

              error: "Checkout attempt information has changed",
            });

          case "authorization_conflict":
            return res.status(403).json({
              code: "CHECKOUT_AUTHORIZATION_CONFLICT",

              error: "Invalid checkout authorization",
            });

          case "attempt_expired":
            return res.status(409).json({
              code: "CHECKOUT_ATTEMPT_EXPIRED",

              error: "Checkout authorization has expired",
            });
        }

        // ----------------------------------------------------
        // J. Return original or newly created order
        // ----------------------------------------------------

        return res.status(checkout.status === "created" ? 201 : 200).json({
          orderId: checkout.orderId,

          checkoutToken: token,

          paymentStatus: checkout.paymentStatus,

          orderStatus: checkout.orderStatus,

          recovered: checkout.status === "recovered",
        });
      } catch (error) {
        if (error instanceof CommerceConfigurationError) {
          return res.status(503).json({
            code: "COMMERCE_UNAVAILABLE",

            error: "Store configuration is temporarily unavailable",
          });
        }

        console.error("Idempotent checkout creation failed", {
          attemptId,

          type: error?.name ?? "UnknownError",
        });

        return res.status(500).json({
          code: "ORDER_CREATION_FAILED",

          error: "Could not create order",
        });
      }
    },
  );

  // ==========================================================
  // 9.2 CREATE OR REUSE AUTHORIZED STRIPE SESSION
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
        // A. Retrieve order including original currency
        // ----------------------------------------------------

        const params = new URLSearchParams({
          id: `eq.${orderId}`,

          select: [
            "id",
            "total_price",
            "currency",
            "payment_status",
            "order_status",
            "customer_id",
            "checkout_token_hash",
            "checkout_token_expires_at",
          ].join(","),

          limit: "1",
        });

        const response = await paymentDb(`/rest/v1/orders?${params}`);

        const orders = z.array(paymentOrderSchema).max(1).parse(response);

        const order = orders[0] ?? null;

        // ----------------------------------------------------
        // B. Verify checkout authorization
        // ----------------------------------------------------

        if (
          !order ||
          order.id !== orderId.toLowerCase() ||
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

        // ----------------------------------------------------
        // D. Validate authoritative amount and currency
        // ----------------------------------------------------

        let amountInMinorUnits;

        let currency;

        try {
          currency = toStripeCurrency(order.currency);

          amountInMinorUnits = toMinorUnits(order.total_price);
        } catch {
          return res.status(400).json({
            code: "INVALID_ORDER_AMOUNT",

            error: "Invalid order amount or currency",
          });
        }

        if (amountInMinorUnits <= 0) {
          return res.status(400).json({
            code: "INVALID_ORDER_AMOUNT",

            error: "Invalid order amount",
          });
        }

        // ----------------------------------------------------
        // E. Reuse existing payment session
        // ----------------------------------------------------

        const storedSession = await findStoredStripeSession(paymentDb, orderId);

        if (storedSession) {
          return await respondWithExistingSession({
            stripe,

            storedSession,

            orderId,

            amount: amountInMinorUnits,

            currency,

            res,
          });
        }

        // ----------------------------------------------------
        // F. Build immutable Stripe parameters
        // ----------------------------------------------------

        const requestParameters = buildStripeRequestParameters({
          orderId,

          amount: amountInMinorUnits,

          currency,

          frontendOrigin,
        });

        // ----------------------------------------------------
        // G. Persist reservation
        // ----------------------------------------------------

        const reservation = await reserveStripeCheckout({
          paymentDb,

          orderId,

          requestParameters,
        });

        // ----------------------------------------------------
        // H. Check concurrent saved session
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

            amount: amountInMinorUnits,

            currency,

            res,
          });
        }

        // ----------------------------------------------------
        // I. Verify remaining reservation time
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
        // J. Create Stripe session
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
        // K. Verify Stripe response
        // ----------------------------------------------------

        if (
          !session.id ||
          !isMatchingStripeSession(
            session,
            orderId,
            amountInMinorUnits,
            currency,
          )
        ) {
          throw new Error("Stripe returned an invalid checkout session");
        }

        // ----------------------------------------------------
        // L. Persist Stripe session
        // ----------------------------------------------------

        const persistedSession = await storeStripeSession(
          paymentDb,
          orderId,
          session.id,
        );

        // ----------------------------------------------------
        // M. Retrieve authoritative session state
        // ----------------------------------------------------

        const currentSession = await stripe.checkout.sessions.retrieve(
          session.id,
        );

        if (
          !isMatchingStripeSession(
            currentSession,
            orderId,
            amountInMinorUnits,
            currency,
          ) ||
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
        // N. Reservation errors
        // ----------------------------------------------------

        if (error instanceof StripeReservationError) {
          return respondWithReservationError(error, orderId, res);
        }

        // ----------------------------------------------------
        // O. Concurrent Stripe requests
        // ----------------------------------------------------

        if (error?.code === "idempotency_key_in_use") {
          res.setHeader("Retry-After", "2");

          return res.status(503).json({
            error: "Payment initialization is in progress",

            code: "PAYMENT_INITIALIZATION_IN_PROGRESS",
          });
        }

        // ----------------------------------------------------
        // P. Handle unsupported Stripe payment amounts
        // ----------------------------------------------------

        if (
          error?.code === "amount_too_small" ||
          error?.code === "amount_too_large"
        ) {
          return res.status(422).json({
            code: "PAYMENT_AMOUNT_UNSUPPORTED",

            error: "The order amount is outside the supported payment limits",
          });
        }

        // ----------------------------------------------------
        // Q. Handle unexpected errors safely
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
