import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { useCart } from "../features/cart/useCart";

import {
  getStripeCheckoutStatus,
  clearCheckoutAuthorization,
  StripeCheckoutError,
  type StripeCheckoutStatusResponse,
  type StripePaymentStatus,
} from "../services/stripeCheckoutService";

const MAX_VERIFICATION_ATTEMPTS = 10;
const VERIFICATION_INTERVAL_MS = 2500;
const REQUEST_TIMEOUT_MS = 30_000;

// ============================================================
// 1. TYPES
// ============================================================

type StatusPresentation = {
  title: string;
  description: string;
  label: string;
  symbol: string;
  containerClass: string;
  iconClass: string;
  textClass: string;
};

type VerificationState = {
  payment: StripeCheckoutStatusResponse | null;
  loading: boolean;
  error: string | null;
  authorizationFailed: boolean;
};

// ============================================================
// 2. PAYMENT STATUS PRESENTATION
// ============================================================

const PAYMENT_PRESENTATIONS: Record<StripePaymentStatus, StatusPresentation> = {
  paid: {
    title: "Tack för din beställning!",
    description:
      "Din betalning har verifierats och beställningen är registrerad som betald.",
    label: "Betald",
    symbol: "✓",
    containerClass: "border-emerald-200 bg-emerald-50",
    iconClass: "bg-emerald-100 text-emerald-700",
    textClass: "text-emerald-700",
  },

  pending: {
    title: "Inväntar betalningsbekräftelse",
    description:
      "Din betalning har ännu inte bekräftats. Kontrollera status igen om en liten stund.",
    label: "Inväntar betalning",
    symbol: "…",
    containerClass: "border-amber-200 bg-amber-50",
    iconClass: "bg-amber-100 text-amber-700",
    textClass: "text-amber-700",
  },

  processing: {
    title: "Din betalning behandlas",
    description:
      "Betalningen håller på att verifieras. Beställningen är ännu inte slutligt bekräftad.",
    label: "Behandlas",
    symbol: "…",
    containerClass: "border-blue-200 bg-blue-50",
    iconClass: "bg-blue-100 text-blue-700",
    textClass: "text-blue-700",
  },

  expired: {
    title: "Betalningssessionen har gått ut",
    description: "Den här betalningssessionen är inte längre tillgänglig.",
    label: "Utgången",
    symbol: "!",
    containerClass: "border-amber-200 bg-amber-50",
    iconClass: "bg-amber-100 text-amber-700",
    textClass: "text-amber-700",
  },

  failed: {
    title: "Betalningen kunde inte slutföras",
    description:
      "Betalningen är registrerad som misslyckad. Kontakta oss om du behöver hjälp.",
    label: "Misslyckad",
    symbol: "×",
    containerClass: "border-red-200 bg-red-50",
    iconClass: "bg-red-100 text-red-700",
    textClass: "text-red-700",
  },

  cancelled: {
    title: "Beställningen har avbrutits",
    description: "Beställningen är registrerad som avbruten.",
    label: "Avbruten",
    symbol: "×",
    containerClass: "border-slate-200 bg-slate-50",
    iconClass: "bg-slate-200 text-slate-700",
    textClass: "text-slate-700",
  },

  refunded: {
    title: "Betalningen har återbetalats",
    description: "Beställningen är registrerad som återbetald.",
    label: "Återbetald",
    symbol: "↶",
    containerClass: "border-slate-200 bg-slate-50",
    iconClass: "bg-slate-200 text-slate-700",
    textClass: "text-slate-700",
  },

  partially_refunded: {
    title: "Betalningen har delvis återbetalats",
    description:
      "En del av beställningens betalning är registrerad som återbetald.",
    label: "Delvis återbetald",
    symbol: "↶",
    containerClass: "border-slate-200 bg-slate-50",
    iconClass: "bg-slate-200 text-slate-700",
    textClass: "text-slate-700",
  },
};

// ============================================================
// 3. HELPERS
// ============================================================

function formatPrice(amount: number): string {
  return new Intl.NumberFormat("sv-SE", {
    style: "currency",
    currency: "SEK",
  }).format(amount);
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("sv-SE", {
    dateStyle: "long",
    timeStyle: "short",
  }).format(new Date(value));
}

function isWaitingForConfirmation(status: StripePaymentStatus): boolean {
  return status === "pending" || status === "processing";
}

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

function getVerificationError(error: unknown): string {
  if (error instanceof StripeCheckoutError) {
    if (error.statusCode === 403) {
      return (
        "Betalningsinformationen saknas eller har gått ut. " +
        "Kontakta kundservice om du redan har genomfört betalningen."
      );
    }

    if (error.statusCode === 400) {
      return "Betalningssessionen är ogiltig.";
    }

    if (error.statusCode === 409) {
      return (
        "Betalningsinformationen kunde inte verifieras. " +
        "Kontakta kundservice innan du försöker betala igen."
      );
    }

    if (error.statusCode >= 500) {
      return (
        "Betalningsservern är tillfälligt otillgänglig. " +
        "Försök igen om en liten stund."
      );
    }

    return error.message;
  }

  if (error instanceof TypeError) {
    return (
      "Kunde inte ansluta till betalningsservern. " +
      "Kontrollera din internetanslutning och försök igen."
    );
  }

  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "Betalningsservern svarade inte i tid. Försök igen.";
  }

  return "Ett oväntat fel uppstod vid verifieringen.";
}

// ============================================================
// 4. PAYMENT VERIFICATION COMPONENT
// ============================================================

function PaymentVerification({ sessionId }: { sessionId: string }) {
  const { clearCart } = useCart();

  const clearCartRef = useRef(clearCart);
  const completedRef = useRef(false);

  const [retryCount, setRetryCount] = useState(0);

  const [verification, setVerification] = useState<VerificationState>({
    payment: null,
    loading: true,
    error: null,
    authorizationFailed: false,
  });

  // Keep the latest cart callback without restarting
  // payment verification when the cart context changes.

  useEffect(() => {
    clearCartRef.current = clearCart;
  }, [clearCart]);

  // ==========================================================
  // 4.1 SECURE PAYMENT VERIFICATION
  // ==========================================================

  useEffect(() => {
    const controller = new AbortController();

    async function verifyPayment() {
      let latestPayment: StripeCheckoutStatusResponse | null = null;

      try {
        for (let attempt = 0; attempt < MAX_VERIFICATION_ATTEMPTS; attempt++) {
          if (controller.signal.aborted) {
            return;
          }

          // Cancel the request if the page unmounts or
          // if the server takes too long to respond.

          const requestSignal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ]);

          const result = await getStripeCheckoutStatus(
            sessionId,
            requestSignal,
          );

          if (controller.signal.aborted) {
            return;
          }

          latestPayment = result;

          // Only a verified paid response may clear the cart
          // and remove checkout authorization.

          if (result.status === "paid") {
            if (!completedRef.current) {
              completedRef.current = true;

              try {
                await clearCartRef.current();
              } catch {
                // A cart cleanup failure must never turn
                // a confirmed payment into a payment error.
                console.warn("Cart cleanup failed after confirmed payment.");
              }

              clearCheckoutAuthorization(sessionId);
            }

            if (!controller.signal.aborted) {
              setVerification({
                payment: result,
                loading: false,
                error: null,
                authorizationFailed: false,
              });
            }

            return;
          }

          // Terminal statuses do not require further polling.

          if (!isWaitingForConfirmation(result.status)) {
            setVerification({
              payment: result,
              loading: false,
              error: null,
              authorizationFailed: false,
            });

            return;
          }

          const hasMoreAttempts = attempt < MAX_VERIFICATION_ATTEMPTS - 1;

          setVerification({
            payment: result,
            loading: hasMoreAttempts,
            error: null,
            authorizationFailed: false,
          });

          if (hasMoreAttempts) {
            await wait(VERIFICATION_INTERVAL_MS, controller.signal);
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }

        const authorizationFailed =
          error instanceof StripeCheckoutError &&
          (error.statusCode === 400 || error.statusCode === 403);

        setVerification({
          payment: latestPayment,
          loading: false,
          error: getVerificationError(error),
          authorizationFailed,
        });
      }
    }

    void verifyPayment();

    return () => {
      controller.abort();
    };
  }, [sessionId, retryCount]);

  // ==========================================================
  // 4.2 MANUAL RETRY
  // ==========================================================

  function handleRetry() {
    if (verification.loading || completedRef.current) {
      return;
    }

    setVerification({
      payment: null,
      loading: true,
      error: null,
      authorizationFailed: false,
    });

    setRetryCount((previous) => previous + 1);
  }

  const { payment, loading, error, authorizationFailed } = verification;

  // ==========================================================
  // 4.3 LOADING STATE
  // ==========================================================

  if (loading) {
    return (
      <main className="mx-auto w-full max-w-3xl px-6 py-16">
        <div
          role="status"
          aria-live="polite"
          aria-busy="true"
          className="rounded-3xl border border-slate-200 bg-white p-8 text-center shadow-sm sm:p-10"
        >
          <div
            aria-hidden="true"
            className="mx-auto h-12 w-12 animate-spin rounded-full border-4 border-slate-200 border-t-slate-950 motion-reduce:animate-none"
          />

          <h1 className="mt-6 text-2xl font-bold text-slate-950">
            {payment?.status === "processing"
              ? "Din betalning behandlas..."
              : "Verifierar din betalning..."}
          </h1>

          <p className="mt-3 text-slate-600">
            Vi kontrollerar betalningsstatus hos Stripe och inväntar bekräftelse
            från vårt system.
          </p>

          <p className="mt-4 text-sm text-slate-500">
            Stäng helst inte sidan medan verifieringen pågår. Du behöver inte
            betala igen.
          </p>

          {payment && (
            <div className="mt-6 rounded-2xl bg-slate-50 p-4">
              <p className="text-sm text-slate-500">Orderbelopp</p>

              <p className="mt-1 text-xl font-bold text-slate-950">
                {formatPrice(payment.amount)}
              </p>
            </div>
          )}
        </div>
      </main>
    );
  }

  // ==========================================================
  // 4.4 VERIFICATION ERROR
  // ==========================================================

  if (error || !payment) {
    return (
      <main className="mx-auto w-full max-w-3xl px-6 py-16">
        <div
          role="alert"
          className="rounded-3xl border border-amber-200 bg-amber-50 p-8 text-center shadow-sm sm:p-10"
        >
          <div
            aria-hidden="true"
            className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-amber-100 text-3xl font-bold text-amber-700"
          >
            !
          </div>

          <h1 className="mt-6 text-3xl font-bold text-slate-950">
            Betalningen kunde inte bekräftas
          </h1>

          <p className="mt-4 text-slate-600">
            {error ?? "Betalningsinformation saknas."}
          </p>

          <p className="mt-4 text-sm font-medium text-slate-700">
            Detta betyder inte nödvändigtvis att betalningen har misslyckats.
            Betala inte igen innan du har kontrollerat betalningsstatus.
          </p>

          {payment && (
            <div className="mt-6 rounded-2xl border border-amber-200 bg-white p-5">
              <p className="text-sm text-slate-500">Ordernummer</p>

              <p className="mt-2 break-all font-mono text-sm font-semibold text-slate-950">
                {payment.orderId}
              </p>
            </div>
          )}

          <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
            {!authorizationFailed && (
              <button
                type="button"
                onClick={handleRetry}
                className="rounded-xl bg-slate-950 px-6 py-3 font-semibold text-white transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-950"
              >
                Kontrollera igen
              </button>
            )}

            <Link
              to="/contact"
              className="rounded-xl border border-slate-300 bg-white px-6 py-3 font-semibold text-slate-900 transition hover:bg-slate-50"
            >
              Kontakta kundservice
            </Link>
          </div>

          <Link
            to="/products"
            className="mt-6 inline-block text-sm font-semibold text-slate-700 underline underline-offset-4"
          >
            Tillbaka till butiken
          </Link>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 4.5 VERIFIED PAYMENT STATUS
  // ==========================================================

  const presentation = PAYMENT_PRESENTATIONS[payment.status];

  const isPaid = payment.status === "paid";

  const canRetry = isWaitingForConfirmation(payment.status);

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-16">
      <div
        className={`rounded-3xl border p-8 text-center shadow-sm sm:p-10 ${presentation.containerClass}`}
      >
        <div
          aria-hidden="true"
          className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full text-3xl font-bold ${presentation.iconClass}`}
        >
          {presentation.symbol}
        </div>

        <p
          className={`mt-6 text-sm font-bold uppercase tracking-[0.2em] ${presentation.textClass}`}
        >
          Stripe Checkout
        </p>

        <h1 className="mt-3 text-3xl font-bold text-slate-950">
          {presentation.title}
        </h1>

        <p className="mt-4 text-slate-600">{presentation.description}</p>

        <div className="mt-8 rounded-2xl border border-slate-200 bg-white p-6">
          <p className="text-sm text-slate-500">Ordernummer</p>

          <p className="mt-2 break-all font-mono text-sm font-semibold text-slate-950">
            {payment.orderId}
          </p>

          <p className="mt-6 text-sm text-slate-500">
            {isPaid ? "Betalt belopp" : "Orderbelopp"}
          </p>

          <p className="mt-2 text-3xl font-bold tabular-nums text-slate-950">
            {formatPrice(payment.amount)}
          </p>

          <div className="mt-6 border-t border-slate-100 pt-5">
            <p className="text-sm text-slate-500">Betalningsstatus</p>

            <span
              className={`mt-2 inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-sm font-semibold ${presentation.iconClass}`}
            >
              <span
                aria-hidden="true"
                className="h-2 w-2 rounded-full bg-current"
              />

              {presentation.label}
            </span>
          </div>

          {payment.paidAt && (
            <p className="mt-4 text-sm text-slate-500">
              Betaldatum: {formatDate(payment.paidAt)}
            </p>
          )}
        </div>

        {isPaid ? (
          <p className="mt-6 text-sm text-slate-600">
            Betalningen genomfördes i Stripes testläge. Inga riktiga pengar har
            dragits.
          </p>
        ) : (
          <p className="mt-6 text-sm text-slate-600">
            Betala inte igen innan du har kontrollerat betalningsstatus.
          </p>
        )}

        <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
          {canRetry && (
            <button
              type="button"
              onClick={handleRetry}
              className="rounded-xl bg-slate-950 px-6 py-3 font-semibold text-white transition hover:bg-slate-800"
            >
              Kontrollera igen
            </button>
          )}

          {isPaid ? (
            <Link
              to="/products"
              className="rounded-xl bg-slate-950 px-6 py-3 font-semibold text-white transition hover:bg-slate-800"
            >
              Fortsätt handla
            </Link>
          ) : (
            <Link
              to="/contact"
              className="rounded-xl border border-slate-300 bg-white px-6 py-3 font-semibold text-slate-900 transition hover:bg-slate-50"
            >
              Kontakta kundservice
            </Link>
          )}
        </div>

        {!isPaid && (
          <Link
            to="/products"
            className="mt-6 inline-block text-sm font-semibold text-slate-700 underline underline-offset-4"
          >
            Tillbaka till butiken
          </Link>
        )}
      </div>
    </main>
  );
}

// ============================================================
// 5. CHECKOUT SUCCESS PAGE
// ============================================================

function CheckoutSuccessPage() {
  const [searchParams] = useSearchParams();

  const sessionId = searchParams.get("session_id");

  if (!sessionId) {
    return (
      <main className="mx-auto w-full max-w-3xl px-6 py-16">
        <div
          role="alert"
          className="rounded-3xl border border-amber-200 bg-amber-50 p-8 text-center shadow-sm sm:p-10"
        >
          <div
            aria-hidden="true"
            className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-amber-100 text-3xl font-bold text-amber-700"
          >
            !
          </div>

          <h1 className="mt-6 text-3xl font-bold text-slate-950">
            Betalningssession saknas
          </h1>

          <p className="mt-4 text-slate-600">
            Vi kunde inte hitta betalningssessionen i adressen.
          </p>

          <p className="mt-3 text-sm text-slate-600">
            Kontakta kundservice om du redan har genomfört en betalning.
          </p>

          <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
            <Link
              to="/contact"
              className="rounded-xl bg-slate-950 px-6 py-3 font-semibold text-white transition hover:bg-slate-800"
            >
              Kontakta kundservice
            </Link>

            <Link
              to="/products"
              className="rounded-xl border border-slate-300 bg-white px-6 py-3 font-semibold text-slate-900 transition hover:bg-slate-50"
            >
              Tillbaka till butiken
            </Link>
          </div>
        </div>
      </main>
    );
  }

  return <PaymentVerification key={sessionId} sessionId={sessionId} />;
}

export default CheckoutSuccessPage;
