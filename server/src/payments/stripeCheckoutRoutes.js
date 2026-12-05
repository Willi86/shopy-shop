import { Router } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";

import { requireCartUser } from "../../auth/cartAuth.js";

import {
  CheckoutAttemptRetiredError,
} from "./checkoutAttemptRetiredError.js";

import {
  createRecoverableCheckoutToken,
  verifyCheckoutToken,
} from "./checkoutToken.js";

import {
  reserveStripeCheckout,
  StripeReservationError,
} from "./stripeCheckoutReservation.js";

import {
  findStoredStripeSession,
  retrieveVerifiedStripeSession,
  recoverMissingStripeSession,
  isPayableStripeSession,
  StripeCheckoutSessionError,
} from "./stripeCheckoutSessionService.js";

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

  stock_deducted: z.boolean(),

  paid_at: z.string().nullable(),
});

const PAYMENT_ORDER_FIELDS = [
  "id",
  "total_price",
  "currency",
  "payment_status",
  "order_status",
  "customer_id",
  "checkout_token_hash",
  "checkout_token_expires_at",
  "stock_deducted",
  "paid_at",
].join(",");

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

  return normalizedItems.toSorted((first, second) =>
    first.productId.localeCompare(second.productId),
  );
}

// ============================================================
// 3. CHECKOUT REQUEST FINGERPRINT
// ============================================================
//
// Preserve version 1 for compatibility with existing
// checkout attempts and recoverable authorization tokens.
//
// ============================================================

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
// 5. AUTHORITATIVE PAYMENT ORDER
// ============================================================

async function getPaymentOrder(paymentDb, orderId) {
  const params = new URLSearchParams({
    id: `eq.${orderId}`,

    select: PAYMENT_ORDER_FIELDS,

    limit: "1",
  });

  const response = await paymentDb(`/rest/v1/orders?${params}`);

  const orders = z.array(paymentOrderSchema).max(1).parse(response);

  return orders[0] ?? null;
}

function isAuthorizedPaymentOrder({
  order,
  orderId,
  checkoutToken,
  customerId,
}) {
  if (
    !order ||
    order.id !== orderId ||
    !verifyCheckoutToken({
      token: checkoutToken,

      tokenHash: order.checkout_token_hash,

      expiresAt: order.checkout_token_expires_at,
    })
  ) {
    return false;
  }

  if (order.customer_id !== null && order.customer_id !== customerId) {
    return false;
  }

  return true;
}

function isAvailablePaymentOrder(order) {
  return (
    order?.payment_status === "pending" &&
    order.order_status === "active" &&
    order.stock_deducted === false &&
    order.paid_at === null
  );
}

// ============================================================
// 6. STRIPE REQUEST PARAMETERS
// ============================================================
//
// Only build new parameters when no reservation exists.
//
// Existing reservations must always reuse their original
// immutable Stripe request parameters.
//
// ============================================================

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
// 7. PAYMENT AVAILABILITY REVALIDATION
// ============================================================

function createOrderAvailabilityAssertion({
  paymentDb,
  orderId,
  checkoutToken,
  customerId,
  amount,
  currency,
}) {
  return async function assertOrderAvailable() {
    const currentOrder = await getPaymentOrder(paymentDb, orderId);

    if (
      !isAuthorizedPaymentOrder({
        order: currentOrder,
        orderId,
        checkoutToken,
        customerId,
      })
    ) {
      throw new StripeCheckoutSessionError(
        "Invalid or expired checkout authorization",
        "CHECKOUT_AUTHORIZATION_INVALID",
      );
    }

    if (!isAvailablePaymentOrder(currentOrder)) {
      throw new StripeCheckoutSessionError(
        "Order is not available for payment",
        "ORDER_NOT_AVAILABLE",
      );
    }

    if (
      toStripeCurrency(currentOrder.currency) !== currency ||
      toMinorUnits(currentOrder.total_price) !== amount
    ) {
      throw new StripeCheckoutSessionError(
        "Order payment information has changed",
        "ORDER_PAYMENT_INFORMATION_CHANGED",
      );
    }
  };
}

// ============================================================
// 8. VERIFIED STRIPE SESSION RESPONSE
// ============================================================

function respondWithVerifiedSession({
  storedSession,
  session,
  statusCode,
  res,
}) {
  if (storedSession.status === "open" && isPayableStripeSession(session)) {
    return res.status(statusCode).json({
      sessionId: session.id,

      url: session.url,
    });
  }

  return res.status(409).json({
    error: "Existing payment session is no longer available",
  });
}

// ============================================================
// 9. PAYMENT RESERVATION ERROR HANDLING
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
// 10. SHARED SESSION SERVICE ERROR HANDLING
// ============================================================

function respondWithSessionError(error, orderId, res) {
  console.error("Stripe checkout session rejected", {
    orderId,

    code: error.code,
  });

  switch (error.code) {
    case "CHECKOUT_AUTHORIZATION_INVALID":
      return res.status(403).json({
        error: "Invalid or expired checkout authorization",
      });

    case "ORDER_NOT_AVAILABLE":
      return res.status(409).json({
        error: "Order is not available for payment",
      });

    case "ORDER_PAYMENT_INFORMATION_CHANGED":

    case "RESERVATION_ORDER_MISMATCH":

    case "SESSION_PERSISTENCE_CONFLICT":
      return res.status(409).json({
        error: "Payment requires reconciliation",

        code: error.code,
      });

    case "SESSION_VERIFICATION_FAILED":
      return res.status(409).json({
        error: "Payment session verification failed",
      });

    case "INVALID_ORDER_AMOUNT":
      return res.status(400).json({
        code: "INVALID_ORDER_AMOUNT",

        error: "Invalid order amount or currency",
      });

    default:
      return res.status(500).json({
        error: "Could not initialize payment session",
      });
  }
}

// ============================================================
// 11. CHECKOUT ROUTER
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
  // 11.1 IDEMPOTENT ORDER CREATION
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
        if (
          error instanceof CheckoutAttemptRetiredError
        ) {
          return res.status(409).json({
            code: "CHECKOUT_ATTEMPT_RETIRED",

            error: "Tu sesión de compra ha cambiado.",
          });
        }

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
  // 11.2 CREATE OR RECOVER AUTHORIZED STRIPE SESSION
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

      const orderId = parsed.data.orderId.toLowerCase();

      const checkoutToken = parsed.data.checkoutToken;

      const customerId = res.locals.customerId ?? null;

      try {
        // ----------------------------------------------------
        // A. Retrieve authoritative order
        // ----------------------------------------------------

        const order = await getPaymentOrder(paymentDb, orderId);

        // ----------------------------------------------------
        // B. Verify checkout authorization
        // ----------------------------------------------------

        if (
          !isAuthorizedPaymentOrder({
            order,
            orderId,
            checkoutToken,
            customerId,
          })
        ) {
          return res.status(403).json({
            error: "Invalid or expired checkout authorization",
          });
        }

        // ----------------------------------------------------
        // C. Verify payment state
        // ----------------------------------------------------

        if (!isAvailablePaymentOrder(order)) {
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

        if (
          !Number.isSafeInteger(amountInMinorUnits) ||
          amountInMinorUnits <= 0 ||
          currency !== "eur"
        ) {
          return res.status(400).json({
            code: "INVALID_ORDER_AMOUNT",

            error: "Invalid order amount or currency",
          });
        }

        // ----------------------------------------------------
        // E. Prepare order availability verification
        // ----------------------------------------------------

        const assertOrderAvailable = createOrderAvailabilityAssertion({
          paymentDb,

          orderId,

          checkoutToken,

          customerId,

          amount: amountInMinorUnits,

          currency,
        });

        // ----------------------------------------------------
        // F. Reuse an already registered Stripe session
        // ----------------------------------------------------

        const storedSession = await findStoredStripeSession(paymentDb, orderId);

        if (storedSession) {
          const session = await retrieveVerifiedStripeSession({
            stripe,

            storedSession,

            orderId,

            amount: amountInMinorUnits,

            currency,
          });

          await assertOrderAvailable();

          return respondWithVerifiedSession({
            storedSession,

            session,

            statusCode: 200,

            res,
          });
        }

        // ----------------------------------------------------
        // G. Recover an existing payment reservation
        // ----------------------------------------------------

        const recoveryOptions = {
          stripe,

          paymentDb,

          orderId,

          amount: amountInMinorUnits,

          currency,

          assertOrderAvailable,
        };

        let recovery = await recoverMissingStripeSession(recoveryOptions);

        // ----------------------------------------------------
        // H. Create reservation only when none exists
        // ----------------------------------------------------

        if (recovery.status === "no_reservation") {
          await assertOrderAvailable();

          const requestParameters = buildStripeRequestParameters({
            orderId,

            amount: amountInMinorUnits,

            currency,

            frontendOrigin,
          });

          await reserveStripeCheckout({
            paymentDb,

            orderId,

            requestParameters,
          });

          // Use the same recovery service for the first
          // Stripe request and any subsequent replay.

          recovery = await recoverMissingStripeSession(recoveryOptions);
        }

        // ----------------------------------------------------
        // I. Handle reservation recovery result
        // ----------------------------------------------------

        switch (recovery.status) {
          case "reservation_expired":
            return res.status(409).json({
              error: "Payment requires reconciliation",

              code: "RESERVATION_EXPIRED",
            });

          case "session_found":

          case "session_recovered":
            await assertOrderAvailable();

            return respondWithVerifiedSession({
              storedSession: recovery.storedSession,

              session: recovery.session,

              statusCode: recovery.status === "session_found" ? 200 : 201,

              res,
            });

          case "no_reservation":
            throw new StripeCheckoutSessionError(
              "Payment reservation could not be retrieved",
              "RESERVATION_NOT_FOUND",
            );

          default:
            throw new StripeCheckoutSessionError(
              "Invalid payment recovery response",
              "INVALID_RECOVERY_RESPONSE",
            );
        }
      } catch (error) {
        // ----------------------------------------------------
        // J. Reservation errors
        // ----------------------------------------------------

        if (error instanceof StripeReservationError) {
          return respondWithReservationError(error, orderId, res);
        }

        // ----------------------------------------------------
        // K. Shared session service errors
        // ----------------------------------------------------

        if (error instanceof StripeCheckoutSessionError) {
          return respondWithSessionError(error, orderId, res);
        }

        // ----------------------------------------------------
        // L. Concurrent Stripe requests
        // ----------------------------------------------------

        if (error?.code === "idempotency_key_in_use") {
          res.setHeader("Retry-After", "2");

          return res.status(503).json({
            error: "Payment initialization is in progress",

            code: "PAYMENT_INITIALIZATION_IN_PROGRESS",
          });
        }

        // ----------------------------------------------------
        // M. Handle unsupported Stripe payment amounts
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
        // N. Handle unexpected errors safely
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
