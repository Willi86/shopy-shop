import { Router } from "express";
import { z } from "zod";

import { requireCartUser } from "../../auth/cartAuth.js";

import {
  recoverGuestCheckout,
} from "./guestCheckoutRecovery.js";

import {
  createRecoverableCheckoutToken,
  verifyCheckoutToken,
} from "./checkoutToken.js";

import {
  recoverExpiredCheckout,
  ExpiredCheckoutRecoveryError,
} from "./expiredCheckoutRecovery.js";

import {
  recoverFailedCheckout,
  FailedCheckoutRecoveryError,
} from "./failedCheckoutRecovery.js";

import {
  createPaymentReconciliationService,
  PaymentReconciliationError,
} from "./paymentReconciliationService.js";

import {
  findStoredStripeSession,
  recoverMissingStripeSession,
  StripeCheckoutSessionError,
} from "./stripeCheckoutSessionService.js";

import { StripeReservationError } from "./stripeCheckoutReservation.js";

import {
  registerStaleCheckoutReplacement,
  StaleCheckoutRecoveryError,
} from "./staleCheckoutRecovery.js";

import {
  retireUncreatedCheckoutAttempt,
  CheckoutAttemptRetirementError,
} from "./checkoutAttemptRetirementService.js";

import {
  currencySchema,
  moneySchema,
  toMinorUnits,
  toStripeCurrency,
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

const cartSchema = z.object({
  id: z.uuid(),

  user_id: z.uuid(),
});

const orderSchema = z.object({
  id: z.uuid(),

  total_price: moneySchema.refine((value) => value > 0),

  currency: currencySchema,

  customer_id: z.uuid().nullable(),

  checkout_token_hash: z.string().regex(/^[a-f0-9]{64}$/),

  checkout_token_expires_at: z.string().nullable(),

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

const refundedStatuses = new Set(["refunded", "partially_refunded"]);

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
// 5. CART OWNERSHIP
// ============================================================

async function verifyCartOwnership({ paymentDb, cartId, cartUserId }) {
  const cart = await findDatabaseRecord({
    paymentDb,

    table: "carts",

    filters: {
      id: `eq.${cartId}`,

      user_id: `eq.${cartUserId}`,
    },

    fields: ["id", "user_id"],

    schema: cartSchema,
  });

  return cart !== null && cart.id === cartId && cart.user_id === cartUserId;
}

// ============================================================
// 6. ORIGINAL ORDER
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
      "checkout_token_expires_at",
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
// 7. ORDER STATE VERIFICATION
// ============================================================

function isUnpaidOrder(order) {
  return (
    order?.payment_status === "pending" &&
    order.stock_deducted === false &&
    order.paid_at === null
  );
}

function isActiveUnpaidOrder(order) {
  return isUnpaidOrder(order) && order.order_status === "active";
}

function hasValidCheckoutAuthorization({ order, customerId, authorization }) {
  return (
    order !== null &&
    order.customer_id === customerId &&
    authorization.tokenHash === order.checkout_token_hash &&
    verifyCheckoutToken({
      token: authorization.token,

      tokenHash: order.checkout_token_hash,

      expiresAt: order.checkout_token_expires_at,
    })
  );
}

// ============================================================
// 8. STANDARD API RESPONSES
// ============================================================

function respondRetired({
  res,
  attemptId,
  replacementAttemptId,
}) {
  return res.status(200).json({
    status: "retired",

    originalAttemptId: attemptId,

    replacementAttemptId,
  });
}

function respondRetirementPending(res, attemptId) {
  res.setHeader("Retry-After", "3");

  return res.status(503).json({
    code: "CHECKOUT_RECOVERY_PENDING",

    status: "processing",

    originalAttemptId: attemptId,

    error: "Estamos comprobando tu pedido.",
  });
}

function respondUnauthorized(res) {
  return res.status(403).json({
    code: "RECOVERY_UNAUTHORIZED",

    error: "No hemos podido verificar tu pedido.",
  });
}

function respondUnavailable(res) {
  return res.status(409).json({
    code: "CHECKOUT_NOT_RECOVERABLE",

    error: "No hemos podido actualizar tu pedido.",
  });
}

function respondPending(res, orderId, attemptId) {
  res.setHeader("Retry-After", "3");

  return res.status(503).json({
    code: "CHECKOUT_RECOVERY_PENDING",

    status: "processing",

    originalOrderId: orderId,

    originalAttemptId: attemptId,

    error: "Estamos comprobando tu pedido.",
  });
}

function respondPaid({ res, orderId, attemptId, sessionId, checkoutToken }) {
  return res.status(200).json({
    status: "paid",

    originalOrderId: orderId,

    originalAttemptId: attemptId,

    sessionId,

    checkoutToken,
  });
}

function respondRefunded({ res, orderId, attemptId, paymentStatus }) {
  return res.status(200).json({
    status: paymentStatus,

    originalOrderId: orderId,

    originalAttemptId: attemptId,
  });
}

function respondMissingSession(res, orderId, attemptId) {
  return res.status(409).json({
    code: "CHECKOUT_SESSION_UNRESOLVED",

    status: "session_unresolved",

    originalOrderId: orderId,

    originalAttemptId: attemptId,

    error: "Estamos comprobando tu pedido anterior.",
  });
}

function respondFailedPayment(res, orderId, attemptId) {
  return res.status(409).json({
    code: "CHECKOUT_PAYMENT_FAILED",

    status: "failed",

    originalOrderId: orderId,

    originalAttemptId: attemptId,

    error: "No se ha podido completar el pago.",
  });
}

function respondRecovered({ res, orderId, attemptId, replacementAttemptId }) {
  return res.status(200).json({
    status: "recovered",

    originalOrderId: orderId,

    originalAttemptId: attemptId,

    replacementAttemptId,
  });
}

// ============================================================
// 9. RECOVERY AUTHORIZATION REVALIDATION
// ============================================================

function createRecoveryAvailabilityAssertion({
  paymentDb,
  orderId,
  attemptId,
  cartId,
  cartUserId,
  customerId,
  authorization,
  amount,
  currency,
}) {
  return async function assertOrderAvailable() {
    // Revalidate the original checkout attempt.

    const currentAttempt = await findCheckoutAttempt({
      paymentDb,

      attemptId,

      cartUserId,
    });

    if (
      !currentAttempt ||
      currentAttempt.order_id !== orderId ||
      currentAttempt.cart_id !== cartId
    ) {
      throw new StripeCheckoutSessionError(
        "Checkout attempt authorization failed",
        "RECOVERY_UNAUTHORIZED",
      );
    }

    // Revalidate current cart ownership.

    const ownsCart = await verifyCartOwnership({
      paymentDb,

      cartId,

      cartUserId,
    });

    if (!ownsCart) {
      throw new StripeCheckoutSessionError(
        "Cart ownership verification failed",
        "RECOVERY_UNAUTHORIZED",
      );
    }

    // Retrieve the latest order state.

    const currentOrder = await findOrder(paymentDb, orderId);

    if (
      !hasValidCheckoutAuthorization({
        order: currentOrder,

        customerId,

        authorization,
      })
    ) {
      throw new StripeCheckoutSessionError(
        "Checkout authorization verification failed",
        "RECOVERY_UNAUTHORIZED",
      );
    }

    if (!isActiveUnpaidOrder(currentOrder)) {
      throw new StripeCheckoutSessionError(
        "Order is not available for payment",
        "ORDER_NOT_AVAILABLE",
      );
    }

    if (
      toMinorUnits(currentOrder.total_price) !== amount ||
      toStripeCurrency(currentOrder.currency) !== currency
    ) {
      throw new StripeCheckoutSessionError(
        "Order payment information has changed",
        "ORDER_PAYMENT_INFORMATION_CHANGED",
      );
    }
  };
}

// ============================================================
// 10. SAFE UNRESERVED ORDER CANCELLATION
// ============================================================
//
// Migration 025_17:
//
// Locks the original order and verifies that neither a
// Stripe session nor a Stripe reservation exists.
//
// The database is the final authority for cancellation.
//
// ============================================================

async function cancelUnreservedOrder({
  paymentDb,
  orderId,
  checkoutTokenHash,
}) {
  const result = await paymentDb(
    "/rest/v1/rpc/cancel_unreserved_checkout_order",
    {
      method: "POST",

      body: JSON.stringify({
        p_order_id: orderId,

        p_checkout_token_hash: checkoutTokenHash,
      }),
    },
  );

  if (!result || typeof result.status !== "string") {
    throw new Error("Invalid unreserved cancellation response");
  }

  if (result.status === "cancelled" || result.status === "already_cancelled") {
    if (result.orderId !== orderId) {
      throw new Error("Unreserved cancellation identity mismatch");
    }
  }

  return result;
}

// ============================================================
// 11. REGISTER PERSISTENT REPLACEMENT
// ============================================================
//
// Migration 025_18:
//
// Supports safely cancelled orders without a Stripe
// reservation or session, as well as confirmed expired
// Stripe checkout sessions.
//
// ============================================================

async function registerCheckoutReplacement({
  paymentDb,
  cartUserId,
  attemptId,
  checkoutTokenHash,
}) {
  const result = await paymentDb("/rest/v1/rpc/register_checkout_replacement", {
    method: "POST",

    body: JSON.stringify({
      p_cart_user_id: cartUserId,

      p_original_attempt_id: attemptId,

      p_checkout_token_hash: checkoutTokenHash,
    }),
  });

  if (!result || typeof result.status !== "string") {
    throw new Error("Invalid checkout replacement response");
  }

  if (result.status !== "registered") {
    return result;
  }

  if (
    result.originalAttemptId !== attemptId ||
    !z.uuid().safeParse(result.replacementAttemptId).success ||
    result.replacementAttemptId === attemptId
  ) {
    throw new Error("Invalid persistent replacement identifier");
  }

  return result;
}

// ============================================================
// 12. RECOVER ORDER WITHOUT STRIPE RESERVATION
// ============================================================

async function recoverUnreservedCheckout({
  paymentDb,
  order,
  attemptId,
  cartUserId,
  cartId,
  customerId,
  authorization,
}) {
  // ----------------------------------------------------------
  // A. Verify cart ownership again
  // ----------------------------------------------------------

  const ownsCart = await verifyCartOwnership({
    paymentDb,

    cartId,

    cartUserId,
  });

  if (!ownsCart) {
    return {
      status: "unauthorized",
    };
  }

  // ----------------------------------------------------------
  // B. Verify current order and checkout authorization
  // ----------------------------------------------------------

  const currentOrder = await findOrder(paymentDb, order.id);

  if (
    !hasValidCheckoutAuthorization({
      order: currentOrder,

      customerId,

      authorization,
    })
  ) {
    return {
      status: "unauthorized",
    };
  }

  if (
    !isUnpaidOrder(currentOrder) ||
    !["active", "cancelled"].includes(currentOrder.order_status)
  ) {
    return {
      status: "not_recoverable",
    };
  }

  // ----------------------------------------------------------
  // C. Atomically cancel the unreserved order
  // ----------------------------------------------------------

  const cancellation = await cancelUnreservedOrder({
    paymentDb,

    orderId: order.id,

    checkoutTokenHash: authorization.tokenHash,
  });

  if (
    cancellation.status === "session_exists" ||
    cancellation.status === "reservation_exists"
  ) {
    // A concurrent checkout request registered a session
    // or reservation before cancellation acquired its lock.
    //
    // Never register a replacement in this situation.

    return {
      status: "processing",
    };
  }

  if (cancellation.status === "unauthorized") {
    return {
      status: "unauthorized",
    };
  }

  if (
    cancellation.status !== "cancelled" &&
    cancellation.status !== "already_cancelled"
  ) {
    return {
      status: "not_recoverable",
    };
  }

  // ----------------------------------------------------------
  // D. Revalidate authorization before registering replacement
  // ----------------------------------------------------------

  const cancelledOrder = await findOrder(paymentDb, order.id);

  if (
    !hasValidCheckoutAuthorization({
      order: cancelledOrder,

      customerId,

      authorization,
    })
  ) {
    return {
      status: "unauthorized",
    };
  }

  if (
    !isUnpaidOrder(cancelledOrder) ||
    cancelledOrder.order_status !== "cancelled"
  ) {
    return {
      status: "not_recoverable",
    };
  }

  // ----------------------------------------------------------
  // E. Register or reuse persistent replacement
  // ----------------------------------------------------------

  const replacement = await registerCheckoutReplacement({
    paymentDb,

    cartUserId,

    attemptId,

    checkoutTokenHash: authorization.tokenHash,
  });

  if (replacement.status === "unauthorized") {
    return {
      status: "unauthorized",
    };
  }

  if (replacement.status !== "registered") {
    return {
      status: "not_recoverable",
    };
  }

  return {
    status: "recovered",

    replacementAttemptId: replacement.replacementAttemptId,
  };
}

// ============================================================
// 13. CONFIRM PREVIOUS PAYMENT
// ============================================================

async function resolvePreviousPayment({
  reconciliationService,
  order,
  storedSession,
}) {
  const result = await reconciliationService.reconcilePayment({
    orderId: order.id,

    sessionId: storedSession.session_id,
  });

  if (
    result.orderId !== order.id ||
    result.sessionId !== storedSession.session_id
  ) {
    throw new Error("Payment reconciliation identity mismatch");
  }

  return result;
}

// ============================================================
// 14. RECOVERY ROUTER
// ============================================================

export function createCheckoutRecoveryRouter({
  stripe,
  paymentDb,
  optionalCustomer,
}) {
  if (
    typeof stripe?.checkout?.sessions?.retrieve !== "function" ||
    typeof stripe?.checkout?.sessions?.expire !== "function" ||
    typeof stripe?.checkout?.sessions?.create !== "function"
  ) {
    throw new TypeError("Stripe client is required");
  }

  if (typeof paymentDb !== "function") {
    throw new TypeError("Payment database helper is required");
  }

  if (typeof optionalCustomer !== "function") {
    throw new TypeError("Customer authentication middleware is required");
  }

  const reconciliationService = createPaymentReconciliationService({
    stripe,

    paymentDb,
  });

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

          error: "No hemos podido comprobar tu pedido.",
        });
      }

      const attemptId = parsed.data.attemptId.toLowerCase();

      const cartUserResult = z.uuid().safeParse(res.locals.cartUserId);

      if (!cartUserResult.success) {
        return res.status(401).json({
          code: "CART_AUTH_INVALID",

          error: "No hemos podido verificar tu carrito.",
        });
      }

      const cartUserId = cartUserResult.data.toLowerCase();

      const customerId = res.locals.customerId ?? null;

      let authorizedOrderId = null;

      try {
        // ----------------------------------------------------
        // B. Find authenticated checkout attempt
        // ----------------------------------------------------

        let attempt = await findCheckoutAttempt({
          paymentDb,

          attemptId,

          cartUserId,
        });

        // ----------------------------------------------------
        // B.1 Resolve interrupted order creation
        // ----------------------------------------------------
        //
        // A missing attempt does not prove that no order
        // creation request is currently running.
        //
        // Migration 025_22 serializes retirement against
        // order creation using the same advisory lock.
        //
        // ----------------------------------------------------

        if (!attempt) {
          const retirement =
            await retireUncreatedCheckoutAttempt({
              paymentDb,

              cartUserId,

              attemptId,
            });

          if (retirement.status === "unauthorized") {
            return respondUnauthorized(res);
          }

          if (
            retirement.originalAttemptId !== attemptId
          ) {
            throw new Error(
              "Checkout retirement identity mismatch",
            );
          }

          // No order was created. The original attempt
          // has been permanently retired.

          if (retirement.status === "retired") {
            return respondRetired({
              res,

              attemptId,

              replacementAttemptId:
                retirement.replacementAttemptId,
            });
          }

          // Order creation completed before retirement
          // obtained the database transaction lock.
          //
          // Reload the attempt and continue through all
          // existing ownership and payment checks.

          if (retirement.status === "order_exists") {
            attempt = await findCheckoutAttempt({
              paymentDb,

              attemptId,

              cartUserId,
            });

            if (!attempt) {
              return respondRetirementPending(
                res,
                attemptId,
              );
            }

            if (
              attempt.order_id.toLowerCase() !==
              retirement.orderId
            ) {
              throw new Error(
                "Recovered checkout order identity mismatch",
              );
            }
          } else {
            throw new Error(
              "Unexpected checkout retirement result",
            );
          }
        }

        // ----------------------------------------------------
        // C. Verify current cart ownership
        // ----------------------------------------------------

        const ownsCart = await verifyCartOwnership({
          paymentDb,

          cartId: attempt.cart_id,

          cartUserId,
        });

        if (!ownsCart) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // D. Retrieve original order
        // ----------------------------------------------------

        const order = await findOrder(paymentDb, attempt.order_id);

        if (!order) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // E. Restrict permitted customer transitions
        // ----------------------------------------------------

        const sameCustomer =
          order.customer_id === customerId;

        const guestToCustomer =
          order.customer_id === null &&
          customerId !== null &&
          z.uuid().safeParse(customerId).success;

        // Never allow one registered customer to recover
        // another registered customer's checkout.

        if (!sameCustomer && !guestToCustomer) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // F. Reproduce original checkout authorization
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
        // F.0 Restricted guest-to-customer recovery
        // ----------------------------------------------------
        //
        // Never expose the original guest order credentials.
        // Never transfer ownership of the original order.
        // Only return a customer-bound replacement after
        // authoritative Stripe expiration and DB validation.
        //
        // ----------------------------------------------------

        if (guestToCustomer) {
          const recovery = await recoverGuestCheckout({
            stripe,

            paymentDb,

            input: {
              attemptId,

              cartUserId,

              customerId,

              orderId: order.id,

              checkoutTokenHash: authorization.tokenHash,

              checkoutTokenExpiresAt:
                order.checkout_token_expires_at,
            },
          });

          switch (recovery.status) {
            case "guest_replaced":
              return res.status(200).json({
                status: "guest_replaced",

                originalAttemptId:
                  recovery.originalAttemptId,

                replacementAttemptId:
                  recovery.replacementAttemptId,
              });

            case "unauthorized":
              return respondUnauthorized(res);

            case "processing":
              return respondRetirementPending(
                res,
                attemptId,
              );

            case "unavailable":
              return respondUnavailable(res);

            default:
              throw new Error(
                "Invalid guest checkout recovery result",
              );
          }
        }

        // ----------------------------------------------------
        // F.1 Recover conclusively cancelled stale checkout
        // ----------------------------------------------------
        //
        // Migration 025_23 independently verifies cart
        // ownership, token hash, cancelled order state,
        // unpaid payment state and verified Stripe expiration.
        //
        // This operation does not authorize access to the
        // original order or its payment session.
        //
        // ----------------------------------------------------

        const validAuthorization =
          hasValidCheckoutAuthorization({
            order,

            customerId,

            authorization,
          });

        if (
          !validAuthorization &&
          order.order_status === "cancelled" &&
          isUnpaidOrder(order)
        ) {
          const replacement =
            await registerStaleCheckoutReplacement({
              paymentDb,

              cartUserId,

              attemptId,

              checkoutTokenHash: authorization.tokenHash,
            });

          if (replacement.status !== "stale_replaced") {
            return respondUnauthorized(res);
          }

          return res.status(200).json(replacement);
        }

        // ----------------------------------------------------
        // F.2 Preserve original customer ownership protection
        // ----------------------------------------------------

        if (!sameCustomer) {
          return respondUnauthorized(res);
        }

        authorizedOrderId = order.id;

        // ----------------------------------------------------
        // G. Preserve refunded payments
        // ----------------------------------------------------

        if (refundedStatuses.has(order.payment_status)) {
          return respondRefunded({
            res,

            orderId: order.id,

            attemptId,

            paymentStatus: order.payment_status,
          });
        }

        // ----------------------------------------------------
        // H. Validate authoritative amount and currency
        // ----------------------------------------------------

        let amount;

        let currency;

        try {
          amount = toMinorUnits(order.total_price);

          currency = toStripeCurrency(order.currency);
        } catch {
          return respondUnavailable(res);
        }

        if (
          !Number.isSafeInteger(amount) ||
          amount <= 0 ||
          currency !== "eur"
        ) {
          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // I. Retrieve previous Stripe session
        // ----------------------------------------------------

        let storedSession = await findStoredStripeSession(paymentDb, order.id);

        // ----------------------------------------------------
        // J. Recover missing Stripe session
        // ----------------------------------------------------

        if (!storedSession) {
          // Paid or failed orders must not initialize
          // another Stripe payment session.

          if (order.payment_status === "failed") {
            return respondFailedPayment(res, order.id, attemptId);
          }

          if (
            !isUnpaidOrder(order) ||
            !["active", "cancelled"].includes(order.order_status)
          ) {
            return respondMissingSession(res, order.id, attemptId);
          }

          if (
            !hasValidCheckoutAuthorization({
              order,

              customerId,

              authorization,
            })
          ) {
            return respondUnauthorized(res);
          }

          const assertOrderAvailable = createRecoveryAvailabilityAssertion({
            paymentDb,

            orderId: order.id,

            attemptId,

            cartId: attempt.cart_id,

            cartUserId,

            customerId,

            authorization,

            amount,

            currency,
          });

          const sessionRecovery = await recoverMissingStripeSession({
            stripe,

            paymentDb,

            orderId: order.id,

            amount,

            currency,

            assertOrderAvailable,
          });

          switch (sessionRecovery.status) {
            // ------------------------------------------------
            // J.1 No Stripe reservation exists
            // ------------------------------------------------

            case "no_reservation": {
              const recovery = await recoverUnreservedCheckout({
                paymentDb,

                order,

                attemptId,

                cartUserId,

                cartId: attempt.cart_id,

                customerId,

                authorization,
              });

              if (recovery.status === "unauthorized") {
                return respondUnauthorized(res);
              }

              if (recovery.status === "processing") {
                return respondPending(res, order.id, attemptId);
              }

              if (recovery.status !== "recovered") {
                return respondUnavailable(res);
              }

              return respondRecovered({
                res,

                orderId: order.id,

                attemptId,

                replacementAttemptId: recovery.replacementAttemptId,
              });
            }

            // ------------------------------------------------
            // J.2 Reservation retry window has expired
            // ------------------------------------------------

            case "reservation_expired":
              return respondMissingSession(res, order.id, attemptId);

            // ------------------------------------------------
            // J.3 Session found or successfully recovered
            // ------------------------------------------------

            case "session_found":

            case "session_recovered":
              storedSession = sessionRecovery.storedSession;

              break;

            default:
              throw new Error("Invalid Stripe session recovery result");
          }
        }

        // ----------------------------------------------------
        // K. Verify resolved session identity
        // ----------------------------------------------------

        if (!storedSession || storedSession.order_id !== order.id) {
          throw new Error("Recovered Stripe session identity mismatch");
        }

        // ----------------------------------------------------
        // L. Reconcile previous payment
        // ----------------------------------------------------

        const payment = await resolvePreviousPayment({
          reconciliationService,

          order,

          storedSession,
        });

        // ----------------------------------------------------
        // M. Return confirmed successful payment
        // ----------------------------------------------------

        if (payment.status === "paid") {
          return respondPaid({
            res,

            orderId: order.id,

            attemptId,

            sessionId: storedSession.session_id,

            checkoutToken: authorization.token,
          });
        }

        // ----------------------------------------------------
        // N. Preserve concurrent refunds
        // ----------------------------------------------------

        if (refundedStatuses.has(payment.status)) {
          return respondRefunded({
            res,

            orderId: order.id,

            attemptId,

            paymentStatus: payment.status,
          });
        }

        // ----------------------------------------------------
        // O. Protect unresolved payments
        // ----------------------------------------------------

        if (payment.status === "processing") {
          return respondPending(res, order.id, attemptId);
        }

        // ----------------------------------------------------
        // O.1 Recover verified terminal payment failure
        // ----------------------------------------------------
        //
        // Reconciliation has verified terminal failure.
        // The recovery service independently revalidates
        // authorization and persistent database evidence.
        //
        // Never create a replacement from a failed webhook
        // or local Stripe session status alone.
        //
        // ----------------------------------------------------

        if (payment.status === "failed") {
          const recovery = await recoverFailedCheckout({
            paymentDb,

            orderId: order.id,

            attemptId,

            cartUserId,

            customerId,

            sessionId: storedSession.session_id,

            checkoutToken: authorization.token,

            amount,

            currency,
          });

          if (recovery.orderId !== order.id) {
            throw new Error(
              "Failed checkout recovery identity mismatch",
            );
          }

          if (recovery.status === "unauthorized") {
            return respondUnauthorized(res);
          }

          if (
            recovery.status === "awaiting_failure_confirmation"
          ) {
            return respondPending(
              res,
              order.id,
              attemptId,
            );
          }

          if (recovery.status === "not_recoverable") {
            if (
              refundedStatuses.has(recovery.paymentStatus)
            ) {
              return respondRefunded({
                res,

                orderId: order.id,

                attemptId,

                paymentStatus: recovery.paymentStatus,
              });
            }

            if (
              recovery.paymentStatus === "processing" ||
              recovery.paymentStatus === "paid"
            ) {
              return respondPending(
                res,
                order.id,
                attemptId,
              );
            }

            return respondUnavailable(res);
          }

          if (
            recovery.status !== "recovered" ||
            recovery.originalAttemptId !== attemptId ||
            !z.uuid().safeParse(
              recovery.replacementAttemptId,
            ).success ||
            recovery.replacementAttemptId === attemptId
          ) {
            throw new Error(
              "Invalid failed checkout replacement result",
            );
          }

          return respondRecovered({
            res,

            orderId: order.id,

            attemptId,

            replacementAttemptId:
              recovery.replacementAttemptId,
          });
        }

        if (payment.status !== "pending" && payment.status !== "expired") {
          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // P. Revalidate authorization before expiration
        // ----------------------------------------------------

        const currentOrder = await findOrder(paymentDb, order.id);

        if (
          !hasValidCheckoutAuthorization({
            order: currentOrder,

            customerId,

            authorization,
          })
        ) {
          return respondUnauthorized(res);
        }

        const stillOwnsCart = await verifyCartOwnership({
          paymentDb,

          cartId: attempt.cart_id,

          cartUserId,
        });

        if (!stillOwnsCart) {
          return respondUnauthorized(res);
        }

        // ----------------------------------------------------
        // Q. Safely expire and replace previous checkout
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

        if (recovery.orderId !== order.id) {
          throw new Error("Checkout recovery identity mismatch");
        }

        // ----------------------------------------------------
        // R. Handle payment processing
        // ----------------------------------------------------

        if (recovery.status === "awaiting_expiration_confirmation") {
          return respondPending(res, order.id, attemptId);
        }

        // ----------------------------------------------------
        // S. Protect payments completed concurrently
        // ----------------------------------------------------

        if (recovery.status === "not_recoverable") {
          if (recovery.paymentStatus === "paid") {
            return respondPaid({
              res,

              orderId: order.id,

              attemptId,

              sessionId: storedSession.session_id,

              checkoutToken: authorization.token,
            });
          }

          if (refundedStatuses.has(recovery.paymentStatus)) {
            return respondRefunded({
              res,

              orderId: order.id,

              attemptId,

              paymentStatus: recovery.paymentStatus,
            });
          }

          if (recovery.paymentStatus === "processing") {
            return respondPending(res, order.id, attemptId);
          }

          if (recovery.paymentStatus === "failed") {
            return respondFailedPayment(res, order.id, attemptId);
          }

          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // T. Validate persistent replacement
        // ----------------------------------------------------

        if (
          recovery.status !== "recovered" ||
          recovery.originalAttemptId !== attemptId ||
          !z.uuid().safeParse(recovery.replacementAttemptId).success ||
          recovery.replacementAttemptId === attemptId
        ) {
          throw new Error("Invalid checkout replacement result");
        }

        // ----------------------------------------------------
        // U. Preserve successful recovery contract
        // ----------------------------------------------------

        return respondRecovered({
          res,

          orderId: order.id,

          attemptId,

          replacementAttemptId: recovery.replacementAttemptId,
        });
      } catch (error) {
        // ----------------------------------------------------
        // Handle restricted stale checkout recovery errors
        // ----------------------------------------------------

        if (error instanceof StaleCheckoutRecoveryError) {
          console.warn("Stale checkout recovery deferred", {
            attemptId,

            code: error.code,

            retryable: error.retryable === true,
          });

          if (error.retryable === true) {
            return respondRetirementPending(
              res,
              attemptId,
            );
          }

          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // Handle checkout attempt retirement errors
        // ----------------------------------------------------

        if (
          error instanceof CheckoutAttemptRetirementError
        ) {
          console.warn(
            "Checkout attempt retirement deferred",
            {
              attemptId,

              code: error.code,

              retryable: error.retryable === true,
            },
          );

          if (error.retryable === true) {
            return respondRetirementPending(
              res,
              attemptId,
            );
          }

          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // V. Handle reservation errors
        // ----------------------------------------------------

        if (error instanceof StripeReservationError) {
          console.warn("Checkout reservation recovery deferred", {
            attemptId,

            code: error.code,
          });

          if (authorizedOrderId && error.code === "RESERVATION_EXPIRED") {
            return respondMissingSession(res, authorizedOrderId, attemptId);
          }

          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // W. Handle shared Stripe session errors
        // ----------------------------------------------------

        if (error instanceof StripeCheckoutSessionError) {
          console.warn("Stripe session recovery deferred", {
            attemptId,

            code: error.code,
          });

          if (error.code === "RECOVERY_UNAUTHORIZED") {
            return respondUnauthorized(res);
          }

          if (
            authorizedOrderId &&
            ["ORDER_NOT_AVAILABLE", "SESSION_PERSISTENCE_CONFLICT"].includes(
              error.code,
            )
          ) {
            return respondPending(res, authorizedOrderId, attemptId);
          }

          return respondUnavailable(res);
        }

        // ----------------------------------------------------
        // X. Handle concurrent Stripe initialization
        // ----------------------------------------------------

        if (authorizedOrderId && error?.code === "idempotency_key_in_use") {
          return respondPending(res, authorizedOrderId, attemptId);
        }

        // ----------------------------------------------------
        // Y. Handle temporary Stripe failures
        // ----------------------------------------------------

        if (
          authorizedOrderId &&
          [
            "StripeConnectionError",
            "StripeAPIError",
            "StripeRateLimitError",
          ].includes(error?.type)
        ) {
          return respondPending(res, authorizedOrderId, attemptId);
        }

        // ----------------------------------------------------
        // Z. Handle known recovery errors
        // ----------------------------------------------------

        if (
          error instanceof ExpiredCheckoutRecoveryError ||
          error instanceof FailedCheckoutRecoveryError ||
          error instanceof PaymentReconciliationError
        ) {
          console.warn("Checkout recovery deferred", {
            attemptId,

            code: error.code,

            retryable: error.retryable === true,
          });

          if (error.code === "RECOVERY_UNAUTHORIZED") {
            return respondUnauthorized(res);
          }

          if (
            authorizedOrderId &&
            (error.retryable === true ||
              error.code === "PAYMENT_REQUIRES_RECONCILIATION")
          ) {
            return respondPending(res, authorizedOrderId, attemptId);
          }

          if (
            [
              "CANCELLATION_REJECTED",

              "REPLACEMENT_REJECTED",

              "SESSION_VERIFICATION_FAILED",

              "ORDER_VERIFICATION_FAILED",

              "SESSION_OWNERSHIP_MISMATCH",

              "ORDER_REFERENCE_MISMATCH",

              "CURRENCY_MISMATCH",

              "AMOUNT_MISMATCH",
            ].includes(error.code)
          ) {
            return respondUnavailable(res);
          }
        }

        // ----------------------------------------------------
        // Handle unexpected failures
        // ----------------------------------------------------

        console.error("Checkout recovery failed", {
          attemptId,

          type: error instanceof Error ? error.name : "UnknownError",
        });

        return res.status(500).json({
          code: "CHECKOUT_RECOVERY_FAILED",

          error: "No hemos podido comprobar tu pedido. Inténtalo de nuevo.",
        });
      }
    },
  );

  return router;
}
