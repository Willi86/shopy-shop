import { useEffect, useRef, useState, type ReactNode } from "react";

import { Link, useNavigate, useSearchParams } from "react-router";

import { formatMoney, STORE_CURRENCY } from "../lib/commerce";

import { useCart } from "../features/cart/useCart";

import {
  getStripeCheckoutStatus,
  getCheckoutAuthorization,
  clearCheckoutAuthorization,
  StripeCheckoutError,
} from "../services/stripeCheckoutService";

import {
  createOrderAccess,
  getOrderConfirmation,
  OrderConfirmationError,
  type OrderConfirmation,
} from "../services/orderConfirmationService";

import { completeCheckoutAttempt } from "../services/checkoutAttemptService";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const VERIFICATION_INTERVAL_MS = 2500;

const MAX_VERIFICATION_ATTEMPTS = 8;

const MAX_VERIFICATION_DURATION_MS = 60_000;

const REQUEST_TIMEOUT_MS = 30_000;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SESSION_ID_PATTERN = /^cs_test_[a-zA-Z0-9_]+$/;

// ============================================================
// 2. TYPES
// ============================================================

type ConfirmationSource =
  | {
      type: "stripe";
      id: string;
    }
  | {
      type: "order";
      id: string;
    };

type ConfirmationState =
  | {
      status: "loading";
    }
  | {
      status: "confirmed";
      order: OrderConfirmation;
    }
  | {
      status: "pending";
      orderId: string;
    }
  | {
      status: "unavailable";
      orderId?: string;
    }
  | {
      status: "unsuccessful";
      orderId: string;
    };

// ============================================================
// 3. HELPERS
// ============================================================

function wait(duration: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    function finish() {
      window.clearTimeout(timeout);

      signal.removeEventListener("abort", finish);

      resolve();
    }

    const timeout = window.setTimeout(finish, duration);

    signal.addEventListener("abort", finish, {
      once: true,
    });
  });
}

function isTemporaryError(error: unknown): boolean {
  if (
    error instanceof StripeCheckoutError ||
    error instanceof OrderConfirmationError
  ) {
    return (
      error.statusCode === 0 ||
      error.statusCode === 408 ||
      error.statusCode === 429 ||
      error.statusCode >= 500
    );
  }

  return (
    error instanceof TypeError ||
    (error instanceof DOMException && error.name === "TimeoutError")
  );
}

// ============================================================
// 4. SAFE CHECKOUT ATTEMPT COMPLETION
// ============================================================

function finalizeConfirmedCheckout(order: OrderConfirmation): void {
  const hasConfirmedPayment =
    order.paymentStatus === "paid" ||
    order.paymentStatus === "refunded" ||
    order.paymentStatus === "partially_refunded";

  if (!hasConfirmedPayment) {
    return;
  }

  try {
    // Only remove the checkout attempt associated
    // with this specific confirmed order.

    completeCheckoutAttempt(order.orderId);
  } catch {
    // Browser storage errors must never prevent
    // the customer from seeing a confirmed order.

    console.warn("Checkout attempt cleanup unavailable.");
  }
}

// ============================================================
// 5. SHARED PAGE LAYOUT
// ============================================================

function ConfirmationLayout({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-[70vh] bg-[#FAF5F2] px-4 py-12 sm:px-6 sm:py-20">
      <section className="mx-auto w-full max-w-xl">
        <div className="rounded-3xl border border-[#E8DDD6] bg-white/80 px-6 py-10 text-center shadow-[0_8px_40px_rgba(58,53,49,0.04)] sm:px-12 sm:py-14">
          <p className="text-xs font-medium tracking-[0.3em] text-[#756B65]">
            SURURHOME
          </p>

          {children}
        </div>
      </section>
    </main>
  );
}

function ContinueShoppingLink() {
  return (
    <Link
      to="/products"
      className="flex min-h-13 w-full items-center justify-center rounded-xl bg-[#3A3531] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#514943] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
    >
      Seguir comprando
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="ml-3 size-4"
      >
        <path d="M5 12h14" />

        <path d="m12 5 7 7-7 7" />
      </svg>
    </Link>
  );
}

function SupportLink() {
  return (
    <Link
      to="/contact"
      className="mt-6 inline-block rounded-sm text-sm text-[#756B65] underline decoration-[#CDB5B1] underline-offset-4 transition-colors hover:text-[#3A3531] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
    >
      ¿Necesitas ayuda con tu pedido?
    </Link>
  );
}

// ============================================================
// 6. LOADING EXPERIENCE
// ============================================================

function LoadingConfirmation({ existingOrder }: { existingOrder: boolean }) {
  return (
    <ConfirmationLayout>
      <div role="status" aria-live="polite" aria-busy="true">
        <div
          aria-hidden="true"
          className="mx-auto mt-10 size-12 animate-spin rounded-full border-[3px] border-[#E8DDD6] border-t-[#756B65] motion-reduce:animate-none"
        />

        <h1 className="mt-8 text-2xl font-medium tracking-tight text-[#3A3531] sm:text-3xl">
          {existingOrder ? "Tu pedido" : "Confirmando tu pedido"}
        </h1>

        <p className="mx-auto mt-4 max-w-sm text-sm leading-7 text-[#756B65]">
          {existingOrder
            ? "Un momento, estamos consultando tu pedido."
            : "Estamos verificando tu pago y preparando la confirmación de tu pedido."}
        </p>

        {!existingOrder && (
          <p className="mx-auto mt-3 max-w-sm text-xs leading-6 text-[#756B65]">
            No es necesario realizar otro pago.
          </p>
        )}
      </div>
    </ConfirmationLayout>
  );
}

// ============================================================
// 7. CONFIRMED ORDER
// ============================================================

function ConfirmedOrder({ order }: { order: OrderConfirmation }) {
  const isPaid = order.paymentStatus === "paid";

  const isRefunded = order.paymentStatus === "refunded";

  const isCancelled = order.orderStatus === "cancelled";

  const title = isRefunded
    ? "Tu reembolso"
    : isCancelled
      ? "Tu pedido ha sido cancelado"
      : isPaid
        ? "¡Gracias por tu pedido!"
        : "Tu pedido";

  const description = isRefunded
    ? "El importe de tu pedido ha sido reembolsado."
    : isCancelled
      ? "Tu pedido ha sido cancelado. Si tienes alguna pregunta, estamos aquí para ayudarte."
      : isPaid
        ? "Tu pedido está confirmado. Estamos deseando prepararlo para ti."
        : "Se ha realizado un reembolso parcial del importe de tu pedido.";

  const paymentLabel = isRefunded
    ? "Reembolsado"
    : isPaid
      ? "Confirmado"
      : "Reembolso parcial";

  const showSuccessIcon = isPaid && !isCancelled;

  return (
    <ConfirmationLayout>
      <div
        aria-hidden="true"
        className={`mx-auto mt-8 flex size-20 items-center justify-center rounded-full ${
          showSuccessIcon
            ? "bg-[#C7D0C5] text-[#3A3531]"
            : "bg-[#E8DDD6] text-[#756B65]"
        }`}
      >
        {showSuccessIcon ? (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-10"
          >
            <path d="m5 12 4 4L19 6" />
          </svg>
        ) : (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-9"
          >
            <path d="M7 7h10" />

            <path d="M7 12h10" />

            <path d="M7 17h6" />

            <rect x="3" y="3" width="18" height="18" rx="3" />
          </svg>
        )}
      </div>

      <h1 className="mt-7 text-3xl font-medium tracking-tight text-[#3A3531] sm:text-4xl">
        {title}
      </h1>

      <p className="mx-auto mt-4 max-w-sm text-sm leading-7 text-[#756B65] sm:text-base">
        {description}
      </p>

      {/* Order summary */}

      <div className="mt-9 rounded-2xl border border-[#E8DDD6] bg-[#FAF5F2]/60 p-5 text-left sm:p-6">
        <dl>
          <div>
            <dt className="text-xs font-medium uppercase tracking-wider text-[#756B65]">
              Referencia del pedido
            </dt>

            <dd className="mt-2 break-all text-sm font-medium leading-6 text-[#3A3531]">
              {order.orderId}
            </dd>
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#E8DDD6] pt-5">
            <dt className="text-sm font-medium text-[#3A3531]">
              {isPaid ? "Total del pedido" : "Importe original"}
            </dt>

            <dd className="whitespace-nowrap text-xl font-semibold tabular-nums text-[#3A3531]">
              {formatMoney(order.amount, STORE_CURRENCY)}
            </dd>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <dt className="text-sm text-[#756B65]">Estado del pago</dt>

            <dd
              className={`flex items-center gap-2 text-sm font-medium ${
                isPaid ? "text-[#52735B]" : "text-[#756B65]"
              }`}
            >
              {isPaid && (
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-4"
                >
                  <path d="m5 12 4 4L19 6" />
                </svg>
              )}

              {paymentLabel}
            </dd>
          </div>
        </dl>
      </div>

      <div className="mt-8">
        <ContinueShoppingLink />
      </div>

      <SupportLink />

      <p className="mt-8 border-t border-[#E8DDD6] pt-6 text-xs leading-6 tracking-wide text-[#756B65]">
        Gracias por confiar en SururHome.
      </p>
    </ConfirmationLayout>
  );
}

// ============================================================
// 8. EXCEPTIONAL ORDER STATES
// ============================================================

function OrderNotice({
  status,
  orderId,
  onRetry,
}: {
  status: "pending" | "unavailable" | "unsuccessful";

  orderId?: string;

  onRetry?: () => void;
}) {
  const content = {
    pending: {
      title: "Tu pedido está en proceso",

      description:
        "Estamos esperando la confirmación definitiva de tu pago. No necesitas realizar otro pago. Recibirás la confirmación por correo electrónico cuando esté disponible.",
    },

    unavailable: {
      title: "Tu pedido",

      description:
        "No podemos consultar la información de tu pedido en este momento. Si necesitas ayuda, puedes contactar con nosotros.",
    },

    unsuccessful: {
      title: "El pago no se ha completado",

      description:
        "No se ha podido completar el pago de tu pedido. Puedes volver a tu carrito o contactar con nosotros si necesitas ayuda.",
    },
  }[status];

  return (
    <ConfirmationLayout>
      <div
        aria-hidden="true"
        className="mx-auto mt-8 flex size-16 items-center justify-center rounded-full bg-[#E8DDD6] text-[#756B65]"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-8"
        >
          <circle cx="12" cy="12" r="9" />

          <path d="M12 8v4l3 2" />
        </svg>
      </div>

      <h1 className="mt-7 text-2xl font-medium tracking-tight text-[#3A3531] sm:text-3xl">
        {content.title}
      </h1>

      <p className="mx-auto mt-4 max-w-sm text-sm leading-7 text-[#756B65]">
        {content.description}
      </p>

      {orderId && (
        <div className="mt-6 rounded-xl border border-[#E8DDD6] bg-[#FAF5F2] p-4">
          <p className="text-xs uppercase tracking-wider text-[#756B65]">
            Referencia del pedido
          </p>

          <p className="mt-2 break-all text-sm font-medium text-[#3A3531]">
            {orderId}
          </p>
        </div>
      )}

      <div className="mt-8">
        {status === "unsuccessful" ? (
          <Link
            to="/cart"
            className="flex min-h-13 w-full items-center justify-center rounded-xl bg-[#3A3531] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#514943] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
          >
            Volver al carrito
          </Link>
        ) : onRetry ? (
          <button
            type="button"
            onClick={onRetry}
            className="flex min-h-13 w-full items-center justify-center rounded-xl bg-[#3A3531] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#514943] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
          >
            Comprobar estado
          </button>
        ) : (
          <ContinueShoppingLink />
        )}
      </div>

      {onRetry && status !== "unsuccessful" && (
        <Link
          to="/products"
          className="mt-4 inline-block text-sm text-[#756B65] underline underline-offset-4"
        >
          Seguir comprando
        </Link>
      )}

      <SupportLink />
    </ConfirmationLayout>
  );
}

// ============================================================
// 9. BACKGROUND ORDER VERIFICATION
// ============================================================

function OrderVerification({ source }: { source: ConfirmationSource }) {
  const navigate = useNavigate();

  const { refreshCart } = useCart();

  const navigateRef = useRef(navigate);

  const refreshCartRef = useRef(refreshCart);

  const [state, setState] = useState<ConfirmationState>({
    status: "loading",
  });

  const [verificationRevision, setVerificationRevision] =
    useState(0);

  const sourceType = source.type;

  const sourceId = source.id;

  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  useEffect(() => {
    refreshCartRef.current = refreshCart;
  }, [refreshCart]);

  useEffect(() => {
    const controller = new AbortController();

    const { signal } = controller;

    const verificationStartedAt = Date.now();

    let knownOrderId: string | undefined =
      sourceType === "order" ? sourceId : undefined;

    // Avoid repeatedly issuing persistent access
    // tokens during the same verification process.

    let persistentAccessGranted = false;

    // --------------------------------------------------------
    // A. Refresh cart without deleting anything
    // --------------------------------------------------------

    async function refreshConfirmedCart() {
      try {
        await refreshCartRef.current();
      } catch {
        console.warn("Cart refresh unavailable after confirmation.");
      }
    }

    // --------------------------------------------------------
    // B. Display verified persistent order
    // --------------------------------------------------------

    function displayConfirmedOrder(order: OrderConfirmation): void {
      if (signal.aborted) {
        return;
      }

      finalizeConfirmedCheckout(order);

      setState({
        status: "confirmed",
        order,
      });

      if (order.paymentStatus === "paid") {
        void refreshConfirmedCart();
      }
    }

    // --------------------------------------------------------
    // C. Open persistent order confirmation
    // --------------------------------------------------------

    async function openConfirmation(
      sessionId: string,
      order: OrderConfirmation,
    ) {
      if (signal.aborted) {
        return;
      }

      // Persistent access has already been
      // verified by getOrderConfirmation().

      finalizeConfirmedCheckout(order);

      setState({
        status: "confirmed",
        order,
      });

      // Replace the temporary Stripe URL with
      // the persistent order confirmation URL.

      await navigateRef.current(
        `/checkout/success?order_id=${encodeURIComponent(order.orderId)}`,
        {
          replace: true,
        },
      );

      // Temporary credentials are no longer required.

      clearCheckoutAuthorization(sessionId);
    }

    // --------------------------------------------------------
    // D. Main verification process
    // --------------------------------------------------------

    async function verifyOrder() {
      try {
        // ====================================================
        // EXISTING PERSISTENT CONFIRMATION
        // ====================================================

        if (sourceType === "order") {
          const order = await getOrderConfirmation(sourceId, signal);

          if (signal.aborted) {
            return;
          }

          if (order.orderId !== sourceId) {
            throw new Error("Order confirmation mismatch");
          }

          displayConfirmedOrder(order);

          return;
        }

        // ====================================================
        // INITIAL RETURN FROM STRIPE CHECKOUT
        // ====================================================

        const sessionId = sourceId;

        const authorization = getCheckoutAuthorization(sessionId);

        if (!authorization) {
          if (!signal.aborted) {
            setState({
              status: "unavailable",
            });
          }

          return;
        }

        const authorizedOrderId = authorization.orderId.toLowerCase();

        knownOrderId = authorizedOrderId;

        // ====================================================
        // AUTOMATIC PAYMENT VERIFICATION
        // ====================================================

        let receivedPendingStatus = false;

        for (
          let attempt = 0;
          attempt < MAX_VERIFICATION_ATTEMPTS &&
          Date.now() - verificationStartedAt <
            MAX_VERIFICATION_DURATION_MS;
          attempt++
        ) {
          if (signal.aborted) {
            return;
          }

          try {
            const remainingTime =
              MAX_VERIFICATION_DURATION_MS -
              (Date.now() - verificationStartedAt);

            if (remainingTime <= 0) {
              break;
            }

            const requestSignal = AbortSignal.any([
              signal,

              AbortSignal.timeout(
                Math.min(
                  REQUEST_TIMEOUT_MS,
                  remainingTime,
                ),
              ),
            ]);

            const payment = await getStripeCheckoutStatus(
              sessionId,
              requestSignal,
            );

            if (signal.aborted) {
              return;
            }

            if (payment.orderId !== authorizedOrderId) {
              throw new Error("Payment authorization mismatch");
            }

            // ------------------------------------------------
            // CONFIRMED PAYMENT
            // ------------------------------------------------

            if (payment.status === "paid") {
              if (!persistentAccessGranted) {
                await createOrderAccess(
                  authorizedOrderId,

                  authorization.checkoutToken,

                  signal,
                );

                persistentAccessGranted = true;
              }

              if (signal.aborted) {
                return;
              }

              const order = await getOrderConfirmation(
                authorizedOrderId,
                signal,
              );

              if (signal.aborted) {
                return;
              }

              if (order.orderId !== authorizedOrderId) {
                throw new Error("Order confirmation mismatch");
              }

              await openConfirmation(sessionId, order);

              return;
            }

            // ------------------------------------------------
            // PAYMENT NOT COMPLETED
            // ------------------------------------------------

            if (
              payment.status === "expired" ||
              payment.status === "failed" ||
              payment.status === "cancelled"
            ) {
              // Preserve the checkout attempt.
              // Never automatically create another order.

              setState({
                status: "unsuccessful",

                orderId: payment.orderId,
              });

              return;
            }

            // ------------------------------------------------
            // PREVIOUSLY REFUNDED PAYMENT
            // ------------------------------------------------

            if (
              payment.status === "refunded" ||
              payment.status === "partially_refunded"
            ) {
              let order: OrderConfirmation;

              try {
                order = await getOrderConfirmation(
                  authorizedOrderId,
                  signal,
                );
              } catch (error) {
                if (
                  !(error instanceof OrderConfirmationError) ||
                  (
                    error.statusCode !== 401 &&
                    error.statusCode !== 403
                  )
                ) {
                  throw error;
                }

                await createOrderAccess(
                  authorizedOrderId,
                  authorization.checkoutToken,
                  signal,
                );

                order = await getOrderConfirmation(
                  authorizedOrderId,
                  signal,
                );
              }

              if (signal.aborted) {
                return;
              }

              if (
                order.orderId !== authorizedOrderId ||
                (
                  order.paymentStatus !== "refunded" &&
                  order.paymentStatus !== "partially_refunded"
                )
              ) {
                throw new Error(
                  "Refund confirmation mismatch",
                );
              }

              await openConfirmation(
                sessionId,
                order,
              );

              return;
            }

            // ------------------------------------------------
            // PENDING OR PROCESSING
            // ------------------------------------------------

            receivedPendingStatus = true;
          } catch (error) {
            if (signal.aborted) {
              return;
            }

            // Temporary network and server failures
            // are retried silently.

            if (!isTemporaryError(error)) {
              throw error;
            }
          }

          if (attempt < MAX_VERIFICATION_ATTEMPTS - 1) {
            await wait(VERIFICATION_INTERVAL_MS, signal);
          }
        }

        // ====================================================
        // DELAYED CONFIRMATION
        // ====================================================

        if (!signal.aborted) {
          if (receivedPendingStatus) {
            setState({
              status: "pending",

              orderId: authorizedOrderId,
            });
          } else {
            setState({
              status: "unavailable",

              orderId: authorizedOrderId,
            });
          }
        }
      } catch {
        if (signal.aborted) {
          return;
        }

        // Never expose internal errors, credentials,
        // Stripe responses or network exceptions.

        console.warn("Order confirmation could not be retrieved.");

        setState((currentState) => {
          // A navigation or cleanup error must not
          // replace an already verified confirmation.

          if (currentState.status === "confirmed") {
            return currentState;
          }

          return {
            status: "unavailable",

            orderId: knownOrderId,
          };
        });
      }
    }

    void verifyOrder();

    return () => {
      controller.abort();
    };
  }, [
    sourceType,
    sourceId,
    verificationRevision,
  ]);

  // ==========================================================
  // 10. RENDER CURRENT STATE
  // ==========================================================

  if (state.status === "loading") {
    return <LoadingConfirmation existingOrder={sourceType === "order"} />;
  }

  if (state.status === "confirmed") {
    return <ConfirmedOrder order={state.order} />;
  }

  return (
    <OrderNotice
      status={state.status}
      orderId={state.orderId}
      onRetry={
        state.status !== "unsuccessful"
          ? () => {
              setState({
                status: "loading",
              });

              setVerificationRevision(
                (current) => current + 1,
              );
            }
          : undefined
      }
    />
  );
}

// ============================================================
// 11. CHECKOUT SUCCESS PAGE
// ============================================================

function CheckoutSuccessPage() {
  const [searchParams] = useSearchParams();

  const orderIds = searchParams.getAll("order_id");

  const sessionIds = searchParams.getAll("session_id");

  const orderId = orderIds[0];

  const sessionId = sessionIds[0];

  // ==========================================================
  // PERSISTENT ORDER CONFIRMATION
  // ==========================================================

  if (
    orderIds.length === 1 &&
    sessionIds.length === 0 &&
    orderId &&
    UUID_PATTERN.test(orderId)
  ) {
    const normalizedOrderId = orderId.toLowerCase();

    return (
      <OrderVerification
        key={`order:${normalizedOrderId}`}
        source={{
          type: "order",

          id: normalizedOrderId,
        }}
      />
    );
  }

  // ==========================================================
  // INITIAL STRIPE RETURN
  // ==========================================================

  if (
    sessionIds.length === 1 &&
    orderIds.length === 0 &&
    sessionId &&
    sessionId.length <= 255 &&
    SESSION_ID_PATTERN.test(sessionId)
  ) {
    return (
      <OrderVerification
        key={`stripe:${sessionId}`}
        source={{
          type: "stripe",

          id: sessionId,
        }}
      />
    );
  }

  return <OrderNotice status="unavailable" />;
}

export default CheckoutSuccessPage;
