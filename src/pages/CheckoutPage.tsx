import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";

import { useCart } from "../features/cart/useCart";

import {
  recoverCheckoutAttempt,
  CheckoutRecoveryError,
} from "../services/checkoutRecoveryService";

import {
  createOrder,
  OrderServiceError,
  type CreateOrderInput,
  type ShippingMethod,
} from "../services/orderService";

import {
  CheckoutAttemptError,
  getOrCreateCheckoutAttempt,
  bindCheckoutAttemptToOrder,
  replaceCheckoutAttempt,
} from "../services/checkoutAttemptService";

import {
  createStripeCheckout,
  StripeCheckoutError,
  saveCheckoutAuthorization,
} from "../services/stripeCheckoutService";

import {
  createOrderAccess,
  getOrderConfirmation,
} from "../services/orderConfirmationService";

// ============================================================
// 1. CONFIGURATION AND TYPES
// ============================================================

const API_URL = (
  import.meta.env.VITE_API_URL || "http://localhost:3001"
).replace(/\/+$/, "");

type ServicePoint = {
  id: string;
  name: string;
  address: string;
  postalCode: string;
  city: string;
};

type ShippingOptions = {
  provider: string;
  postalCode: string;

  methods: {
    id: ShippingMethod;
    name: string;
    price: number;
  }[];

  freeShippingThreshold: number;
  servicePoints: ServicePoint[];
  estimatedDelivery: string;
  isMock: boolean;
};

type SubmissionStage =
  | "idle"
  | "verifying-cart"
  | "creating-order"
  | "creating-payment"
  | "recovering-order"
  | "redirecting";

const INPUT_CLASS =
  "min-h-12 w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-950 outline-none transition focus:border-slate-950 focus:ring-2 focus:ring-slate-950/10 disabled:opacity-60";

const LABEL_CLASS = "mb-2 block text-sm font-medium text-slate-700";

const SECTION_CLASS =
  "rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6";

// ============================================================
// 2. HELPERS
// ============================================================

function formatPrice(amount: number): string {
  return new Intl.NumberFormat("sv-SE", {
    style: "currency",
    currency: "SEK",
  }).format(amount);
}

function normalizePostalCode(value: string): string {
  return value.replace(/\s/g, "");
}

function isValidPostalCode(value: string): boolean {
  return /^\d{5}$/.test(normalizePostalCode(value));
}

function getCheckoutErrorMessage(error: unknown): string {
  if (
    error instanceof OrderServiceError ||
    error instanceof CheckoutAttemptError ||
    error instanceof CheckoutRecoveryError
  ) {
    return error.message;
  }

  return "Vi kunde inte fortsätta just nu. Försök igen om en liten stund.";
}

// ============================================================
// 3. CHECKOUT PAGE
// ============================================================

function CheckoutPage() {
  const navigate = useNavigate();

  const {
    items,
    totalPrice,
    isHydrated,
    isSynchronizing,
    synchronizationError,
    prepareCheckout,
  } = useCart();

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [city, setCity] = useState("");

  const [shippingMethod, setShippingMethod] =
    useState<ShippingMethod>("pickup");

  const [pickupPointId, setPickupPointId] = useState("");

  const [shippingOptions, setShippingOptions] =
    useState<ShippingOptions | null>(null);

  const [shippingLoading, setShippingLoading] = useState(false);

  const [shippingError, setShippingError] = useState<string | null>(null);

  const [shippingRetry, setShippingRetry] = useState(0);

  const [submissionStage, setSubmissionStage] =
    useState<SubmissionStage>("idle");

  const [submitError, setSubmitError] = useState<string | null>(null);

  const submissionLockRef = useRef(false);

  const isSubmitting = submissionStage !== "idle";

  // ==========================================================
  // 4. SHIPPING AND ORDER TOTALS
  // ==========================================================

  const normalizedPostalCode = normalizePostalCode(postalCode);

  const postalCodeValid = isValidPostalCode(postalCode);

  const shippingReady =
    postalCodeValid &&
    shippingOptions !== null &&
    shippingOptions.postalCode === normalizedPostalCode;

  const freeShippingThreshold = shippingOptions?.freeShippingThreshold ?? 500;

  const selectedMethod = shippingOptions?.methods.find(
    (method) => method.id === shippingMethod,
  );

  const selectedPickupPoint = shippingOptions?.servicePoints.find(
    (point) => point.id === pickupPointId,
  );

  const hasFreeShipping = totalPrice >= freeShippingThreshold;

  const shippingPrice = hasFreeShipping ? 0 : (selectedMethod?.price ?? 0);

  const grandTotal = totalPrice + shippingPrice;

  const remainingForFreeShipping = Math.max(
    0,
    freeShippingThreshold - totalPrice,
  );

  const isCheckoutDisabled =
    !isHydrated ||
    isSynchronizing ||
    synchronizationError !== null ||
    items.length === 0 ||
    isSubmitting ||
    shippingLoading ||
    !shippingReady ||
    !selectedMethod ||
    (shippingMethod === "pickup" && !selectedPickupPoint);

  const buttonLabel = (() => {
    switch (submissionStage) {
      case "verifying-cart":
        return "Förbereder din beställning...";

      case "creating-order":
        return "Förbereder din beställning...";

      case "creating-payment":
        return "Förbereder betalning...";

      case "recovering-order":
        return "Hämtar din beställning...";

      case "redirecting":
        return "Ett ögonblick...";

      default:
        if (isSynchronizing) {
          return "Uppdaterar varukorgen...";
        }

        if (!shippingReady) {
          return "Fortsätt till betalning";
        }

        return `Betala ${formatPrice(grandTotal)}`;
    }
  })();

  // ==========================================================
  // 5. LOAD SHIPPING OPTIONS
  // ==========================================================

  useEffect(() => {
    if (!postalCodeValid) {
      return;
    }

    const controller = new AbortController();

    async function loadShippingOptions() {
      setShippingLoading(true);
      setShippingError(null);

      try {
        const response = await fetch(
          `${API_URL}/api/shipping/options?postalCode=${encodeURIComponent(
            normalizedPostalCode,
          )}`,
          {
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(15_000),
            ]),

            cache: "no-store",
          },
        );

        if (!response.ok) {
          throw new Error("Shipping options unavailable");
        }

        const result: ShippingOptions = await response.json();

        if (
          result.postalCode !== normalizedPostalCode ||
          !Array.isArray(result.methods) ||
          !Array.isArray(result.servicePoints)
        ) {
          throw new Error("Invalid shipping response");
        }

        if (controller.signal.aborted) {
          return;
        }

        setShippingOptions(result);

        // Preserve the selected pickup point when it
        // remains available after refreshing shipping.

        setPickupPointId((current) =>
          result.servicePoints.some((point) => point.id === current)
            ? current
            : "",
        );

        setShippingMethod((current) => {
          const remainsAvailable = result.methods.some(
            (method) => method.id === current,
          );

          return remainsAvailable
            ? current
            : (result.methods[0]?.id ?? "pickup");
        });
      } catch {
        if (controller.signal.aborted) {
          return;
        }

        setShippingOptions(null);

        setShippingError("Leveransalternativen är tillfälligt otillgängliga.");
      } finally {
        if (!controller.signal.aborted) {
          setShippingLoading(false);
        }
      }
    }

    const timeout = window.setTimeout(loadShippingOptions, 350);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [normalizedPostalCode, postalCodeValid, shippingRetry]);

  // ==========================================================
  // 6. IDEMPOTENT CHECKOUT SUBMISSION
  // ==========================================================

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submissionLockRef.current) {
      return;
    }

    setSubmitError(null);

    if (isCheckoutDisabled) {
      return;
    }

    if (
      !firstName.trim() ||
      !lastName.trim() ||
      !email.trim() ||
      !address.trim() ||
      !city.trim()
    ) {
      setSubmitError("Kontrollera att alla kunduppgifter är ifyllda.");

      return;
    }

    submissionLockRef.current = true;

    try {
      // ------------------------------------------------------
      // A. Verify persisted cart
      // ------------------------------------------------------

      setSubmissionStage("verifying-cart");

      const verifiedItems = await prepareCheckout();

      if (verifiedItems.length === 0) {
        throw new OrderServiceError("INVALID_CART", 400);
      }

      // ------------------------------------------------------
      // B. Build normalized checkout request
      // ------------------------------------------------------

      const orderInput: CreateOrderInput = {
        customerName: `${firstName.trim()} ${lastName.trim()}`.trim(),

        customerEmail: email.trim(),

        customerAddress: address.trim(),

        postalCode: normalizedPostalCode,

        city: city.trim(),

        shippingMethod,

        pickupPointId: shippingMethod === "pickup" ? pickupPointId : undefined,

        items: verifiedItems,
      };

      // ------------------------------------------------------
      // C. Load or create persistent checkout attempt
      // ------------------------------------------------------

      let checkoutAttempt = await getOrCreateCheckoutAttempt(orderInput);

      const MAX_RECOVERIES = 1;

      let recoveryCount = 0;

      // ------------------------------------------------------
      // D. Safely replace an expired checkout attempt
      // ------------------------------------------------------

      async function recoverCurrentAttempt() {
        if (recoveryCount >= MAX_RECOVERIES || !checkoutAttempt.orderId) {
          throw new OrderServiceError("CHECKOUT_ATTEMPT_EXPIRED", 409);
        }

        setSubmissionStage("creating-order");

        const replacement = await recoverCheckoutAttempt(
          checkoutAttempt.attemptId,
        );

        // Verify that the response belongs to the order
        // currently associated with this checkout.

        if (
          replacement.originalOrderId !== checkoutAttempt.orderId.toLowerCase()
        ) {
          throw new CheckoutAttemptError("REPLACEMENT_CONFLICT");
        }

        // Persist the replacement before creating its order.

        checkoutAttempt = replaceCheckoutAttempt(replacement);

        recoveryCount += 1;
      }

      // ------------------------------------------------------
      // E. Create, recover or replace checkout
      // ------------------------------------------------------

      while (true) {
        setSubmissionStage("creating-order");

        let currentOrder;

        try {
          currentOrder = await createOrder(
            orderInput,
            checkoutAttempt.attemptId,
          );
        } catch (error) {
          // A previously created order may have exceeded
          // its original checkout authorization lifetime.

          if (
            error instanceof OrderServiceError &&
            error.code === "CHECKOUT_ATTEMPT_EXPIRED" &&
            checkoutAttempt.orderId &&
            recoveryCount < MAX_RECOVERIES
          ) {
            await recoverCurrentAttempt();

            continue;
          }

          throw error;
        }

        // ----------------------------------------------------
        // F. Bind the actual order to the active attempt
        // ----------------------------------------------------

        bindCheckoutAttemptToOrder(
          checkoutAttempt.attemptId,
          currentOrder.orderId,
        );

        checkoutAttempt = {
          ...checkoutAttempt,

          orderId: currentOrder.orderId,
        };

        // ----------------------------------------------------
        // G. Recover previously confirmed payments
        // ----------------------------------------------------

        const hasConfirmedPayment =
          currentOrder.paymentStatus === "paid" ||
          currentOrder.paymentStatus === "refunded" ||
          currentOrder.paymentStatus === "partially_refunded";

        if (hasConfirmedPayment) {
          setSubmissionStage("recovering-order");

          let confirmation;

          try {
            confirmation = await getOrderConfirmation(currentOrder.orderId);
          } catch {
            await createOrderAccess(
              currentOrder.orderId,
              currentOrder.checkoutToken,
            );

            confirmation = await getOrderConfirmation(currentOrder.orderId);
          }

          if (confirmation.orderId !== currentOrder.orderId) {
            throw new Error("Order confirmation mismatch");
          }

          await navigate(
            `/checkout/success?order_id=${encodeURIComponent(
              currentOrder.orderId,
            )}`,
            {
              replace: true,
            },
          );

          return;
        }

        // ----------------------------------------------------
        // H. Resume interrupted recovery
        // ----------------------------------------------------

        if (
          currentOrder.paymentStatus === "pending" &&
          currentOrder.orderStatus === "cancelled" &&
          recoveryCount < MAX_RECOVERIES
        ) {
          await recoverCurrentAttempt();

          continue;
        }

        // ----------------------------------------------------
        // I. Verify order remains payable
        // ----------------------------------------------------

        if (
          currentOrder.paymentStatus !== "pending" ||
          currentOrder.orderStatus !== "active"
        ) {
          throw new OrderServiceError("CHECKOUT_ATTEMPT_EXPIRED", 409);
        }

        // ----------------------------------------------------
        // J. Create or reuse Stripe payment session
        // ----------------------------------------------------

        setSubmissionStage("creating-payment");

        let checkout;

        try {
          checkout = await createStripeCheckout(currentOrder);
        } catch (error) {
          // A payment conflict does not automatically mean
          // that the original session has expired.
          //
          // The recovery endpoint independently verifies
          // Stripe and the database before allowing a
          // replacement.

          if (
            error instanceof StripeCheckoutError &&
            error.statusCode === 409 &&
            recoveryCount < MAX_RECOVERIES
          ) {
            await recoverCurrentAttempt();

            continue;
          }

          throw error;
        }

        // ----------------------------------------------------
        // K. Preserve checkout authorization
        // ----------------------------------------------------

        saveCheckoutAuthorization({
          orderId: currentOrder.orderId,

          checkoutToken: currentOrder.checkoutToken,

          sessionId: checkout.sessionId,
        });

        // ----------------------------------------------------
        // L. Redirect to Stripe Checkout
        // ----------------------------------------------------

        setSubmissionStage("redirecting");

        window.location.assign(checkout.url);

        return;
      }
    } catch (error) {
      setSubmitError(getCheckoutErrorMessage(error));

      submissionLockRef.current = false;

      setSubmissionStage("idle");
    }
  }

  // ==========================================================
  // 7. CART ERROR STATE
  // ==========================================================

  if (!isHydrated && synchronizationError) {
    return (
      <main className="mx-auto max-w-7xl px-6 py-16">
        <div
          role="alert"
          className={`${SECTION_CLASS} mx-auto max-w-xl text-center`}
        >
          <h1 className="text-2xl font-semibold text-slate-950">
            Din varukorg
          </h1>

          <p className="mt-4 text-sm leading-7 text-slate-600">
            Vi kunde inte hämta din varukorg just nu. Försök igen om en liten
            stund.
          </p>

          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-6 rounded-xl bg-slate-950 px-6 py-3 font-medium text-white hover:bg-slate-800"
          >
            Försök igen
          </button>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 8. CART HYDRATION
  // ==========================================================

  if (!isHydrated) {
    return (
      <main aria-busy="true" className="mx-auto max-w-7xl px-6 py-16">
        <div className="mx-auto max-w-xl py-12 text-center">
          <div
            aria-hidden="true"
            className="mx-auto size-10 animate-spin rounded-full border-[3px] border-slate-200 border-t-slate-950 motion-reduce:animate-none"
          />

          <h1 role="status" className="mt-6 text-xl font-medium text-slate-950">
            Förbereder din varukorg
          </h1>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 9. EMPTY CART
  // ==========================================================

  if (items.length === 0 && !isSubmitting) {
    return (
      <main className="mx-auto max-w-7xl px-6 py-16">
        <div className={`${SECTION_CLASS} mx-auto max-w-xl text-center`}>
          <h1 className="text-3xl font-semibold text-slate-950">
            Din varukorg är tom
          </h1>

          <p className="mt-4 text-sm leading-7 text-slate-600">
            Upptäck våra produkter och hitta något du tycker om.
          </p>

          <Link
            to="/products"
            className="mt-7 inline-flex rounded-xl bg-slate-950 px-6 py-3 font-medium text-white hover:bg-slate-800"
          >
            Upptäck våra produkter
          </Link>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 10. CHECKOUT INTERFACE
  // ==========================================================

  return (
    <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-12">
      <header className="mb-8">
        <Link
          to="/cart"
          className="inline-flex items-center gap-2 text-sm text-slate-600 transition hover:text-slate-950"
        >
          <span aria-hidden="true">←</span>
          Tillbaka till varukorgen
        </Link>

        <h1 className="mt-5 text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">
          Slutför din beställning
        </h1>

        <p className="mt-3 text-sm text-slate-600">
          Fyll i dina uppgifter och välj leverans.
        </p>

        {import.meta.env.DEV && (
          <p className="mt-2 text-xs text-slate-500">
            Testmiljö – inga riktiga betalningar.
          </p>
        )}
      </header>

      <form
        onSubmit={handleSubmit}
        aria-busy={isSubmitting}
        className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_380px]"
      >
        <fieldset disabled={isSubmitting} className="min-w-0 space-y-6">
          {/* CUSTOMER INFORMATION */}

          <section className={SECTION_CLASS}>
            <h2 className="text-xl font-semibold text-slate-950">
              Kunduppgifter
            </h2>

            <div className="mt-6 grid gap-5 sm:grid-cols-2">
              <div>
                <label htmlFor="firstName" className={LABEL_CLASS}>
                  Förnamn
                </label>

                <input
                  id="firstName"
                  name="firstName"
                  type="text"
                  value={firstName}
                  onChange={(event) => setFirstName(event.target.value)}
                  required
                  maxLength={99}
                  autoComplete="given-name"
                  className={INPUT_CLASS}
                />
              </div>

              <div>
                <label htmlFor="lastName" className={LABEL_CLASS}>
                  Efternamn
                </label>

                <input
                  id="lastName"
                  name="lastName"
                  type="text"
                  value={lastName}
                  onChange={(event) => setLastName(event.target.value)}
                  required
                  maxLength={100}
                  autoComplete="family-name"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="email" className={LABEL_CLASS}>
                  E-postadress
                </label>

                <input
                  id="email"
                  name="email"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                  maxLength={254}
                  autoComplete="email"
                  className={INPUT_CLASS}
                />

                <p className="mt-2 text-xs text-slate-500">
                  Din orderbekräftelse skickas hit.
                </p>
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="address" className={LABEL_CLASS}>
                  Gatuadress
                </label>

                <input
                  id="address"
                  name="address"
                  type="text"
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  required
                  maxLength={500}
                  autoComplete="street-address"
                  className={INPUT_CLASS}
                />
              </div>

              <div>
                <label htmlFor="postalCode" className={LABEL_CLASS}>
                  Postnummer
                </label>

                <input
                  id="postalCode"
                  name="postalCode"
                  type="text"
                  value={postalCode}
                  onChange={(event) => setPostalCode(event.target.value)}
                  required
                  autoComplete="postal-code"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="123 45"
                  className={INPUT_CLASS}
                />
              </div>

              <div>
                <label htmlFor="city" className={LABEL_CLASS}>
                  Stad
                </label>

                <input
                  id="city"
                  name="city"
                  type="text"
                  value={city}
                  onChange={(event) => setCity(event.target.value)}
                  required
                  maxLength={150}
                  autoComplete="address-level2"
                  className={INPUT_CLASS}
                />
              </div>
            </div>
          </section>

          {/* SHIPPING */}

          <section className={SECTION_CLASS}>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-semibold text-slate-950">
                  Leverans
                </h2>

                <p className="mt-2 text-sm text-slate-600">
                  Välj hur du vill få din beställning.
                </p>
              </div>

              {shippingOptions?.isMock && (
                <span className="rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-600">
                  Demoleverans
                </span>
              )}
            </div>

            {!postalCodeValid ? (
              <p className="mt-6 rounded-xl bg-slate-50 p-4 text-sm text-slate-600">
                Ange ditt svenska postnummer för att se tillgängliga
                leveransalternativ.
              </p>
            ) : shippingError && !shippingLoading ? (
              <div className="mt-6 rounded-xl bg-slate-50 p-4">
                <p role="status" className="text-sm text-slate-600">
                  {shippingError}
                </p>

                <button
                  type="button"
                  onClick={() => setShippingRetry((current) => current + 1)}
                  className="mt-3 text-sm font-medium text-slate-950 underline underline-offset-4"
                >
                  Försök igen
                </button>
              </div>
            ) : shippingLoading || !shippingReady ? (
              <div
                role="status"
                className="mt-6 flex items-center gap-3 rounded-xl bg-slate-50 p-4 text-sm text-slate-600"
              >
                <span
                  aria-hidden="true"
                  className="size-4 animate-spin rounded-full border-2 border-slate-300 border-t-slate-950 motion-reduce:animate-none"
                />
                Hämtar leveransalternativ...
              </div>
            ) : (
              <>
                <div className="mt-6 grid gap-3 sm:grid-cols-2">
                  {shippingOptions.methods.map((method) => {
                    const selected = shippingMethod === method.id;

                    const price = hasFreeShipping ? 0 : method.price;

                    return (
                      <label
                        key={method.id}
                        className={`cursor-pointer rounded-2xl border-2 p-4 transition ${
                          selected
                            ? "border-slate-950 bg-slate-50"
                            : "border-slate-200 hover:border-slate-400"
                        }`}
                      >
                        <div className="flex items-start gap-3">
                          <input
                            type="radio"
                            name="shippingMethod"
                            value={method.id}
                            checked={selected}
                            onChange={() => setShippingMethod(method.id)}
                            className="mt-1 accent-slate-950"
                          />

                          <div>
                            <p className="font-medium text-slate-950">
                              {method.name}
                            </p>

                            <p className="mt-2 font-semibold text-slate-950">
                              {price === 0 ? "Gratis" : formatPrice(price)}
                            </p>
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>

                {shippingMethod === "pickup" && (
                  <div className="mt-6">
                    <label htmlFor="pickupPoint" className={LABEL_CLASS}>
                      Utlämningsställe
                    </label>

                    <select
                      id="pickupPoint"
                      name="pickupPoint"
                      value={pickupPointId}
                      onChange={(event) => setPickupPointId(event.target.value)}
                      required
                      className={INPUT_CLASS}
                    >
                      <option value="">Välj ett utlämningsställe</option>

                      {shippingOptions.servicePoints.map((point) => (
                        <option key={point.id} value={point.id}>
                          {point.name} — {point.address}, {point.city}
                        </option>
                      ))}
                    </select>

                    {shippingOptions.isMock && (
                      <p className="mt-2 text-xs text-slate-500">
                        Simulerade utlämningsställen för testmiljön.
                      </p>
                    )}
                  </div>
                )}

                <div className="mt-5 rounded-xl bg-slate-50 p-4">
                  <p className="text-sm font-medium text-slate-800">
                    Beräknad leverans
                  </p>

                  <p className="mt-1 text-sm text-slate-600">
                    {shippingOptions.estimatedDelivery}
                  </p>

                  {shippingOptions.isMock && (
                    <p className="mt-1 text-xs text-slate-500">
                      Illustrativ leveranstid.
                    </p>
                  )}
                </div>
              </>
            )}

            <div className="mt-6 border-t border-slate-200 pt-5">
              {hasFreeShipping ? (
                <p className="text-sm font-medium text-emerald-700">
                  Du har fri frakt!
                </p>
              ) : (
                <>
                  <p className="text-sm text-slate-600">
                    Handla för ytterligare{" "}
                    <strong>{formatPrice(remainingForFreeShipping)}</strong> för
                    fri frakt.
                  </p>

                  <div
                    role="progressbar"
                    aria-label="Fri frakt"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.min(
                      100,
                      Math.round((totalPrice / freeShippingThreshold) * 100),
                    )}
                    className="mt-3 h-2 overflow-hidden rounded-full bg-slate-100"
                  >
                    <div
                      className="h-full rounded-full bg-slate-950 transition-all"
                      style={{
                        width: `${Math.min(
                          100,
                          (totalPrice / freeShippingThreshold) * 100,
                        )}%`,
                      }}
                    />
                  </div>
                </>
              )}
            </div>
          </section>
        </fieldset>

        {/* ORDER SUMMARY */}

        <aside className={`${SECTION_CLASS} h-fit lg:sticky lg:top-28`}>
          <h2 className="text-xl font-semibold text-slate-950">
            Din beställning
          </h2>

          <div className="mt-6 space-y-4">
            {items.map((item) => (
              <div
                key={item.product.id}
                className="flex items-center justify-between gap-4"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-950">
                    {item.product.name}
                  </p>

                  <p className="mt-1 text-xs text-slate-500">
                    {item.quantity} st
                  </p>
                </div>

                <p className="shrink-0 text-sm font-medium tabular-nums text-slate-950">
                  {formatPrice(item.product.price * item.quantity)}
                </p>
              </div>
            ))}
          </div>

          <dl className="mt-6 space-y-3 border-t border-slate-200 pt-5">
            <div className="flex justify-between text-sm text-slate-600">
              <dt>Varor</dt>

              <dd>{formatPrice(totalPrice)}</dd>
            </div>

            <div className="flex justify-between gap-4 text-sm text-slate-600">
              <dt>Frakt</dt>

              <dd className="text-right">
                {hasFreeShipping
                  ? "Gratis"
                  : shippingReady
                    ? formatPrice(shippingPrice)
                    : "Beräknas vid leveransval"}
              </dd>
            </div>

            <div className="flex items-center justify-between border-t border-slate-200 pt-5">
              <dt className="font-medium text-slate-950">Totalt</dt>

              <dd className="text-2xl font-semibold tabular-nums text-slate-950">
                {formatPrice(grandTotal)}
              </dd>
            </div>
          </dl>

          {synchronizationError && (
            <div role="alert" className="mt-5 rounded-xl bg-slate-50 p-4">
              <p className="text-sm leading-6 text-slate-600">
                Vi kunde inte uppdatera din varukorg just nu.
              </p>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => window.location.reload()}
                className="mt-3 text-sm font-medium text-slate-950 underline underline-offset-4"
              >
                Försök igen
              </button>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm leading-6 text-slate-700"
            >
              {submitError}
            </div>
          )}

          <button
            type="submit"
            disabled={isCheckoutDisabled}
            className="mt-6 inline-flex min-h-13 w-full items-center justify-center gap-3 rounded-xl bg-slate-950 px-5 py-3.5 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-slate-950 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {(isSubmitting || isSynchronizing) && (
              <span
                aria-hidden="true"
                className="size-5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
              />
            )}

            {buttonLabel}
          </button>

          <div className="mt-4 flex items-center justify-center gap-2 text-xs text-slate-500">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-4"
            >
              <rect x="5" y="10" width="14" height="11" rx="2" />

              <path d="M8 10V7a4 4 0 0 1 8 0v3" />
            </svg>
            Säker betalning via Stripe
          </div>
        </aside>
      </form>
    </main>
  );
}

export default CheckoutPage;
