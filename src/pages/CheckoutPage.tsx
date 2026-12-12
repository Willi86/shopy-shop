import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";

import { useCart } from "../features/cart/useCart";

import {
  STORE_CURRENCY,
  STORE_COUNTRY,
  STORE_LOCALE,
  formatMoney,
  isMoney,
  toMinorUnits,
  fromMinorUnits,
  multiplyMoney,
} from "../lib/commerce";

import {
  getCommerceSettings,
  CommerceSettingsError,
} from "../services/commerceSettingsService";

import type { CommerceSettings } from "../types/commerce";

import {
  recoverCheckoutAttempt,
  CheckoutRecoveryError,
} from "../services/checkoutRecoveryService";

import {
  createOrder,
  OrderServiceError,
  type CreateOrderInput,
} from "../services/orderService";

import {
  CheckoutAttemptError,
  prepareCheckoutAttempt,
  adoptCheckoutRecovery,
  bindCheckoutAttemptToOrder,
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

const REQUEST_TIMEOUT_MS = 15_000;

const SHIPPING_DELAY_MS = 350;

const SHIPPING_METHOD = "home" as const;

type HomeShippingMethod = {
  id: typeof SHIPPING_METHOD;
  name: string;
  price: number;
};

type ShippingOptions = {
  postalCode: string;
  available: boolean;
  methods: HomeShippingMethod[];
  freeShippingThreshold: number;
  estimatedDelivery: string | null;
  isMock: boolean;
};

type ShippingRequestState =
  | {
      status: "loading";
      postalCode: string;
      retry: number;
    }
  | {
      status: "success";
      postalCode: string;
      retry: number;
      options: ShippingOptions;
    }
  | {
      status: "error";
      postalCode: string;
      retry: number;
      message: string;
    };

type CommerceRequestState =
  | {
      status: "loading";
      retry: number;
    }
  | {
      status: "success";
      retry: number;
      settings: CommerceSettings;
    }
  | {
      status: "error";
      retry: number;
      message: string;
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

const RETRY_CLASS =
  "mt-3 inline-flex min-h-11 items-center rounded-lg px-2 text-sm font-medium text-slate-950 underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-950";

// ============================================================
// 2. VALIDATION AND HELPERS
// ============================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePostalCode(value: string): string {
  return value.trim();
}

function isValidPostalCode(value: string): boolean {
  return /^(?:0[1-9]|[1-4]\d|5[0-2])\d{3}$/.test(normalizePostalCode(value));
}

function isMainlandPostalCode(value: string): boolean {
  if (!isValidPostalCode(value)) {
    return false;
  }

  const province = normalizePostalCode(value).slice(0, 2);

  return !["07", "35", "38", "51", "52"].includes(province);
}

function getCheckoutErrorMessage(error: unknown): string {
  if (
    error instanceof OrderServiceError ||
    error instanceof CheckoutAttemptError ||
    error instanceof CheckoutRecoveryError ||
    error instanceof CommerceSettingsError ||
    error instanceof StripeCheckoutError
  ) {
    return error.message;
  }

  return "No hemos podido continuar con tu pedido. Inténtalo de nuevo.";
}

// ============================================================
// 3. SHIPPING RESPONSE VALIDATION
// ============================================================

function parseShippingOptions(
  value: unknown,
  expectedPostalCode: string,
): ShippingOptions {
  if (!isRecord(value)) {
    throw new Error("Invalid shipping response");
  }

  const {
    postalCode,
    currency,
    locale,
    marketCountry,
    available,
    methods,
    freeShippingThreshold,
    servicePoints,
    estimatedDelivery,
    isMock,
  } = value;

  if (
    postalCode !== expectedPostalCode ||
    currency !== STORE_CURRENCY ||
    locale !== STORE_LOCALE ||
    marketCountry !== STORE_COUNTRY ||
    typeof available !== "boolean" ||
    typeof isMock !== "boolean" ||
    !Array.isArray(methods) ||
    !Array.isArray(servicePoints) ||
    servicePoints.length !== 0 ||
    typeof freeShippingThreshold !== "number" ||
    !isMoney(freeShippingThreshold) ||
    freeShippingThreshold <= 0 ||
    !(
      estimatedDelivery === null ||
      (typeof estimatedDelivery === "string" &&
        estimatedDelivery.trim().length > 0)
    )
  ) {
    throw new Error("Invalid shipping configuration");
  }

  const validatedMethods: HomeShippingMethod[] = [];

  for (const method of methods) {
    if (
      !isRecord(method) ||
      method.id !== SHIPPING_METHOD ||
      typeof method.name !== "string" ||
      method.name.trim().length === 0 ||
      typeof method.price !== "number" ||
      !isMoney(method.price)
    ) {
      throw new Error("Invalid shipping method");
    }

    validatedMethods.push({
      id: SHIPPING_METHOD,
      name: method.name,
      price: method.price,
    });
  }

  if (
    validatedMethods.length > 1 ||
    available !== (validatedMethods.length === 1)
  ) {
    throw new Error("Inconsistent shipping availability");
  }

  return {
    postalCode: expectedPostalCode,
    available,
    methods: validatedMethods,
    freeShippingThreshold,
    estimatedDelivery,
    isMock,
  };
}

// ============================================================
// 4. SHARED LOADING INDICATOR
// ============================================================

function LoadingIndicator() {
  return (
    <span
      aria-hidden="true"
      className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
    />
  );
}

// ============================================================
// 5. CHECKOUT PAGE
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

  // ==========================================================
  // 5.1. CUSTOMER INFORMATION
  // ==========================================================

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [city, setCity] = useState("");

  // ==========================================================
  // 5.2. COMMERCE CONFIGURATION
  // ==========================================================

  const [commerceRetry, setCommerceRetry] = useState(0);

  const [commerceRequest, setCommerceRequest] = useState<CommerceRequestState>({
    status: "loading",
    retry: 0,
  });

  const commerceSettings =
    commerceRequest.retry === commerceRetry &&
    commerceRequest.status === "success"
      ? commerceRequest.settings
      : null;

  const commerceError =
    commerceRequest.retry === commerceRetry &&
    commerceRequest.status === "error"
      ? commerceRequest.message
      : null;

  const commerceLoading = commerceSettings === null && commerceError === null;

  // ==========================================================
  // 5.3. SHIPPING CONFIGURATION
  // ==========================================================

  const [shippingRetry, setShippingRetry] = useState(0);

  const [shippingRequest, setShippingRequest] =
    useState<ShippingRequestState | null>(null);

  // ==========================================================
  // 5.4. CHECKOUT SUBMISSION
  // ==========================================================

  const [submissionStage, setSubmissionStage] =
    useState<SubmissionStage>("idle");

  const [submitError, setSubmitError] = useState<string | null>(null);

  const submissionLockRef = useRef(false);

  const isSubmitting = submissionStage !== "idle";

  // ==========================================================
  // 6. SHIPPING AVAILABILITY
  // ==========================================================

  const normalizedPostalCode = normalizePostalCode(postalCode);

  const postalCodeValid = isValidPostalCode(normalizedPostalCode);

  const mainlandPostalCode = isMainlandPostalCode(normalizedPostalCode);

  const homeShippingEnabled =
    commerceSettings?.shipping.methods.home.enabled === true;

  const canRequestShipping =
    postalCodeValid && mainlandPostalCode && homeShippingEnabled;

  const currentShippingRequest =
    shippingRequest?.postalCode === normalizedPostalCode &&
    shippingRequest.retry === shippingRetry
      ? shippingRequest
      : null;

  const shippingOptions =
    canRequestShipping && currentShippingRequest?.status === "success"
      ? currentShippingRequest.options
      : null;

  const shippingError =
    canRequestShipping && currentShippingRequest?.status === "error"
      ? currentShippingRequest.message
      : null;

  const shippingLoading =
    canRequestShipping && shippingOptions === null && shippingError === null;

  const selectedMethod = shippingOptions?.methods.find(
    (method) => method.id === SHIPPING_METHOD,
  );

  const shippingConfigurationMatches =
    commerceSettings !== null &&
    shippingOptions !== null &&
    selectedMethod !== undefined &&
    toMinorUnits(shippingOptions.freeShippingThreshold) ===
      toMinorUnits(commerceSettings.shipping.freeShippingThreshold) &&
    toMinorUnits(selectedMethod.price) ===
      toMinorUnits(commerceSettings.shipping.methods.home.price);

  const shippingReady =
    canRequestShipping &&
    shippingOptions?.available === true &&
    selectedMethod !== undefined &&
    shippingConfigurationMatches;

  // ==========================================================
  // 7. MONETARY CALCULATIONS
  // ==========================================================

  const freeShippingThreshold =
    commerceSettings?.shipping.freeShippingThreshold ?? null;

  const subtotalValid = isMoney(totalPrice);

  const subtotalMinor = subtotalValid ? toMinorUnits(totalPrice) : 0;

  const thresholdMinor =
    freeShippingThreshold !== null ? toMinorUnits(freeShippingThreshold) : null;

  const qualifiesForFreeShipping =
    subtotalValid && thresholdMinor !== null && subtotalMinor >= thresholdMinor;

  const hasFreeShipping = shippingReady && qualifiesForFreeShipping;

  const remainingForFreeShipping =
    thresholdMinor !== null && subtotalValid
      ? fromMinorUnits(Math.max(0, thresholdMinor - subtotalMinor))
      : null;

  const freeShippingProgress =
    thresholdMinor !== null && thresholdMinor > 0 && subtotalValid
      ? Math.min(100, (subtotalMinor / thresholdMinor) * 100)
      : 0;

  const shippingMinor =
    shippingReady && selectedMethod
      ? hasFreeShipping
        ? 0
        : toMinorUnits(selectedMethod.price)
      : null;

  const shippingPrice =
    shippingMinor !== null ? fromMinorUnits(shippingMinor) : null;

  const grandTotalMinor =
    shippingMinor !== null && subtotalValid
      ? subtotalMinor + shippingMinor
      : null;

  const grandTotal =
    grandTotalMinor !== null && isMoney(grandTotalMinor / 100)
      ? fromMinorUnits(grandTotalMinor)
      : null;

  const monetaryError =
    !subtotalValid || (shippingReady && grandTotal === null);

  const isCheckoutDisabled =
    !isHydrated ||
    isSynchronizing ||
    synchronizationError !== null ||
    items.length === 0 ||
    isSubmitting ||
    commerceLoading ||
    commerceError !== null ||
    shippingLoading ||
    !shippingReady ||
    monetaryError ||
    grandTotal === null;

  // ==========================================================
  // 8. PAYMENT BUTTON LABEL
  // ==========================================================

  const buttonLabel = (() => {
    switch (submissionStage) {
      case "verifying-cart":
        return "Comprobando tu carrito...";

      case "creating-order":
        return "Preparando tu pedido...";

      case "creating-payment":
        return "Preparando el pago...";

      case "recovering-order":
        return "Recuperando tu pedido...";

      case "redirecting":
        return "Redirigiendo al pago seguro...";

      default:
        if (isSynchronizing) {
          return "Actualizando el carrito...";
        }

        if (commerceLoading || shippingLoading) {
          return "Calculando el envío...";
        }

        if (!shippingReady || grandTotal === null) {
          return "Continuar al pago";
        }

        return `Pagar ${formatMoney(grandTotal)}`;
    }
  })();

  // ==========================================================
  // 9. LOAD COMMERCE SETTINGS
  // ==========================================================

  useEffect(() => {
    const controller = new AbortController();

    async function loadSettings() {
      try {
        const settings = await getCommerceSettings(controller.signal);

        if (controller.signal.aborted) {
          return;
        }

        setCommerceRequest({
          status: "success",
          retry: commerceRetry,
          settings,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }

        setCommerceRequest({
          status: "error",
          retry: commerceRetry,
          message:
            error instanceof CommerceSettingsError
              ? error.message
              : "No hemos podido cargar la configuración de la tienda.",
        });
      }
    }

    void loadSettings();

    return () => {
      controller.abort();
    };
  }, [commerceRetry]);

  // ==========================================================
  // 10. LOAD SHIPPING OPTIONS
  // ==========================================================

  useEffect(() => {
    if (!canRequestShipping) {
      return;
    }

    const controller = new AbortController();

    async function loadShippingOptions() {
      setShippingRequest({
        status: "loading",
        postalCode: normalizedPostalCode,
        retry: shippingRetry,
      });

      try {
        const params = new URLSearchParams({
          postalCode: normalizedPostalCode,
        });

        const response = await fetch(
          `${API_URL}/api/shipping/options?${params}`,
          {
            method: "GET",

            headers: {
              Accept: "application/json",
            },

            credentials: "omit",

            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ]),

            cache: "no-store",
          },
        );

        if (!response.ok) {
          throw new Error("Shipping options unavailable");
        }

        const payload: unknown = await response.json();

        const options = parseShippingOptions(payload, normalizedPostalCode);

        if (controller.signal.aborted) {
          return;
        }

        setShippingRequest({
          status: "success",
          postalCode: normalizedPostalCode,
          retry: shippingRetry,
          options,
        });
      } catch {
        if (controller.signal.aborted) {
          return;
        }

        setShippingRequest({
          status: "error",
          postalCode: normalizedPostalCode,
          retry: shippingRetry,
          message:
            "No hemos podido consultar las opciones de envío. Inténtalo de nuevo.",
        });
      }
    }

    const timeout = window.setTimeout(() => {
      void loadShippingOptions();
    }, SHIPPING_DELAY_MS);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [normalizedPostalCode, canRequestShipping, shippingRetry]);

  // ==========================================================
  // 11. RETRY CONFIGURATION
  // ==========================================================

  function retryCommerceConfiguration() {
    setCommerceRetry((current) => current + 1);

    setShippingRetry((current) => current + 1);

    setSubmitError(null);
  }

  function retryShipping() {
    setShippingRetry((current) => current + 1);

    setSubmitError(null);
  }

  // ==========================================================
  // 12. IDEMPOTENT CHECKOUT SUBMISSION
  // ==========================================================

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();

    if (submissionLockRef.current) {
      return;
    }

    setSubmitError(null);

    if (isCheckoutDisabled) {
      return;
    }

    // --------------------------------------------------------
    // A. Validate customer information
    // --------------------------------------------------------

    if (
      !firstName.trim() ||
      !lastName.trim() ||
      !email.trim() ||
      !address.trim() ||
      !city.trim()
    ) {
      setSubmitError(
        "Completa los datos obligatorios.",
      );

      return;
    }

    if (
      !isMainlandPostalCode(normalizedPostalCode)
    ) {
      setSubmitError(
        "Solo realizamos envíos a España peninsular.",
      );

      return;
    }

    submissionLockRef.current = true;

    try {
      // ------------------------------------------------------
      // B. Verify persisted cart
      // ------------------------------------------------------

      setSubmissionStage("verifying-cart");

      const verifiedItems =
        await prepareCheckout();

      if (verifiedItems.length === 0) {
        throw new OrderServiceError(
          "INVALID_CART",
          400,
        );
      }

      // ------------------------------------------------------
      // C. Build normalized checkout request
      // ------------------------------------------------------

      const orderInput: CreateOrderInput = {
        customerName:
          `${firstName.trim()} ${lastName.trim()}`.trim(),

        customerEmail: email.trim(),

        customerAddress: address.trim(),

        postalCode: normalizedPostalCode,

        city: city.trim(),

        shippingMethod: SHIPPING_METHOD,

        items: verifiedItems,
      };

      // ------------------------------------------------------
      // D. Prepare persistent checkout attempt
      // ------------------------------------------------------

      const preparation =
        await prepareCheckoutAttempt(orderInput);

      let checkoutAttempt = preparation.attempt;

      const MAX_RECOVERIES = 2;

      let recoveryCount = 0;

      // ------------------------------------------------------
      // E. Open existing confirmed order
      // ------------------------------------------------------
      //
      // Never create another payment when recovery
      // discovers a paid or refunded order.
      //
      // ------------------------------------------------------

      async function openExistingOrder(
        orderId: string,
        checkoutToken?: string,
      ): Promise<void> {
        setSubmissionStage("recovering-order");

        bindCheckoutAttemptToOrder(
          checkoutAttempt.attemptId,
          orderId,
        );

        let confirmation;

        try {
          confirmation =
            await getOrderConfirmation(orderId);
        } catch (error) {
          // Refunded recovery responses do not
          // contain a checkout authorization token.
          //
          // Existing order access is required
          // in that case.

          if (!checkoutToken) {
            throw error;
          }

          await createOrderAccess(
            orderId,
            checkoutToken,
          );

          confirmation =
            await getOrderConfirmation(orderId);
        }

        if (
          confirmation.orderId.toLowerCase() !==
          orderId.toLowerCase()
        ) {
          throw new CheckoutAttemptError(
            "ORDER_CONFLICT",
          );
        }

        setSubmissionStage("redirecting");

        await navigate(
          `/checkout/success?order_id=${encodeURIComponent(
            orderId,
          )}`,
          {
            replace: true,
          },
        );
      }

      // ------------------------------------------------------
      // F. Resolve previous checkout attempt
      // ------------------------------------------------------

      async function recoverCurrentAttempt():
        Promise<"continue" | "finished"> {
        if (recoveryCount >= MAX_RECOVERIES) {
          throw new CheckoutRecoveryError(
            "CHECKOUT_RECOVERY_PENDING",
            409,
          );
        }

        recoveryCount += 1;

        setSubmissionStage("recovering-order");

        const recovery =
          await recoverCheckoutAttempt(
            checkoutAttempt.attemptId,
          );

        if (
          recovery.originalAttemptId !==
          checkoutAttempt.attemptId.toLowerCase()
        ) {
          throw new CheckoutAttemptError(
            "REPLACEMENT_CONFLICT",
          );
        }

        // ----------------------------------------------------
        // F.1 Adopt restricted checkout replacement
        // ----------------------------------------------------
        //
        // Retired:
        // The original attempt never created an order.
        //
        // Stale replaced:
        // The original order was conclusively cancelled
        // and its Stripe expiration independently verified.
        //
        // Neither response grants access to an old order.
        //
        // ----------------------------------------------------

        if (
          recovery.status === "retired" ||
          recovery.status === "stale_replaced" ||
          recovery.status === "guest_replaced"
        ) {
          checkoutAttempt =
            await adoptCheckoutRecovery(
              recovery,
              orderInput,
            );

          return "continue";
        }

        // ----------------------------------------------------
        // F.2 Verify known original order
        // ----------------------------------------------------

        if (
          checkoutAttempt.orderId &&
          recovery.originalOrderId !==
            checkoutAttempt.orderId.toLowerCase()
        ) {
          throw new CheckoutAttemptError(
            "ORDER_CONFLICT",
          );
        }

        // ----------------------------------------------------
        // F.3 Previous order safely cancelled
        // ----------------------------------------------------

        if (recovery.status === "recovered") {
          checkoutAttempt =
            await adoptCheckoutRecovery(
              recovery,
              orderInput,
            );

          return "continue";
        }

        // ----------------------------------------------------
        // F.4 Previous payment succeeded
        // ----------------------------------------------------

        if (recovery.status === "paid") {
          await openExistingOrder(
            recovery.originalOrderId,
            recovery.checkoutToken,
          );

          return "finished";
        }

        // ----------------------------------------------------
        // F.5 Previous payment refunded
        // ----------------------------------------------------

        if (
          recovery.status === "refunded" ||
          recovery.status === "partially_refunded"
        ) {
          await openExistingOrder(
            recovery.originalOrderId,
          );

          return "finished";
        }

        throw new CheckoutRecoveryError(
          "INVALID_RECOVERY_RESPONSE",
          502,
        );
      }

      // ------------------------------------------------------
      // G. Recover changed checkout details
      // ------------------------------------------------------
      //
      // A changed fingerprint no longer permanently
      // blocks the customer.
      //
      // The backend must confirm a safe replacement
      // before another order can be created.
      //
      // ------------------------------------------------------

      if (
        preparation.status === "recovery_required"
      ) {
        const outcome =
          await recoverCurrentAttempt();

        if (outcome === "finished") {
          return;
        }
      }

      // ------------------------------------------------------
      // H. Create or resume checkout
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
          const canRecover =
            error instanceof OrderServiceError &&
            (
              error.code ===
                "CHECKOUT_ATTEMPT_EXPIRED" ||
              error.code ===
                "CHECKOUT_ATTEMPT_RETIRED" ||
              error.code ===
                "CHECKOUT_ATTEMPT_CONFLICT"
            ) &&
            recoveryCount < MAX_RECOVERIES;

          if (!canRecover) {
            throw error;
          }

          const outcome =
            await recoverCurrentAttempt();

          if (outcome === "finished") {
            return;
          }

          continue;
        }

        // ----------------------------------------------------
        // I. Bind order to the active attempt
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
        // J. Previously confirmed payment
        // ----------------------------------------------------

        if (
          currentOrder.paymentStatus === "paid" ||
          currentOrder.paymentStatus === "refunded" ||
          currentOrder.paymentStatus ===
            "partially_refunded"
        ) {
          await openExistingOrder(
            currentOrder.orderId,
            currentOrder.checkoutToken,
          );

          return;
        }

        // ----------------------------------------------------
        // K. Resume cancelled or failed checkout
        // ----------------------------------------------------

        if (
          (
            currentOrder.paymentStatus === "pending" &&
            currentOrder.orderStatus === "cancelled"
          ) ||
          currentOrder.paymentStatus === "failed"
        ) {
          const outcome =
            await recoverCurrentAttempt();

          if (outcome === "finished") {
            return;
          }

          continue;
        }

        // ----------------------------------------------------
        // L. Verify order remains payable
        // ----------------------------------------------------

        if (
          currentOrder.paymentStatus !== "pending" ||
          currentOrder.orderStatus !== "active"
        ) {
          throw new CheckoutRecoveryError(
            "CHECKOUT_NOT_RECOVERABLE",
            409,
          );
        }

        // ----------------------------------------------------
        // M. Create or reuse Stripe payment session
        // ----------------------------------------------------

        setSubmissionStage("creating-payment");

        let checkout;

        try {
          checkout =
            await createStripeCheckout(currentOrder);
        } catch (error) {
          if (
            error instanceof StripeCheckoutError &&
            error.statusCode === 409 &&
            recoveryCount < MAX_RECOVERIES
          ) {
            const outcome =
              await recoverCurrentAttempt();

            if (outcome === "finished") {
              return;
            }

            continue;
          }

          throw error;
        }

        // ----------------------------------------------------
        // N. Preserve checkout authorization
        // ----------------------------------------------------

        saveCheckoutAuthorization({
          orderId: currentOrder.orderId,

          checkoutToken: currentOrder.checkoutToken,

          sessionId: checkout.sessionId,
        });

        // ----------------------------------------------------
        // O. Redirect to Stripe Checkout
        // ----------------------------------------------------

        setSubmissionStage("redirecting");

        window.location.assign(checkout.url);

        return;
      }
    } catch (error) {
      setSubmitError(
        getCheckoutErrorMessage(error),
      );

      submissionLockRef.current = false;

      setSubmissionStage("idle");
    }
  }

  // ==========================================================
  // 13. CART ERROR STATE
  // ==========================================================

  if (!isHydrated && synchronizationError) {
    return (
      <main className="mx-auto max-w-7xl px-6 py-16">
        <div
          role="alert"
          className={`${SECTION_CLASS} mx-auto max-w-xl text-center`}
        >
          <h1 className="text-2xl font-semibold text-slate-950">
            No hemos podido cargar tu carrito
          </h1>

          <p className="mt-4 text-sm leading-7 text-slate-600">
            Inténtalo de nuevo para continuar con tu pedido.
          </p>

          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-6 min-h-12 rounded-xl bg-slate-950 px-6 py-3 font-medium text-white hover:bg-slate-800"
          >
            Volver a intentar
          </button>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 14. CART HYDRATION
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
            Preparando tu carrito
          </h1>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 15. EMPTY CART
  // ==========================================================

  if (items.length === 0 && !isSubmitting) {
    return (
      <main className="mx-auto max-w-7xl px-6 py-16">
        <div className={`${SECTION_CLASS} mx-auto max-w-xl text-center`}>
          <h1 className="text-3xl font-semibold text-slate-950">
            Tu carrito está vacío
          </h1>

          <p className="mt-4 text-sm leading-7 text-slate-600">
            Descubre nuestra colección y encuentra algo especial para ti.
          </p>

          <Link
            to="/products"
            className="mt-7 inline-flex min-h-12 items-center rounded-xl bg-slate-950 px-6 py-3 font-medium text-white hover:bg-slate-800"
          >
            Descubrir productos
          </Link>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 16. CHECKOUT INTERFACE
  // ==========================================================

  return (
    <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-12">
      <header className="mb-8">
        <Link
          to="/cart"
          className="inline-flex min-h-11 items-center gap-2 rounded text-sm text-slate-600 transition hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-4"
        >
          <span aria-hidden="true">←</span>
          Volver al carrito
        </Link>

        <p className="mt-5 text-xs font-semibold uppercase tracking-[0.2em] text-slate-500">
          SururHome
        </p>

        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">
          Finalizar pedido
        </h1>

        <p className="mt-3 text-sm leading-6 text-slate-600">
          Completa tus datos de envío y continúa al pago seguro.
        </p>

        {import.meta.env.DEV && (
          <p className="mt-3 inline-flex rounded-full bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800">
            Modo de prueba · Sin pagos reales
          </p>
        )}
      </header>

      <form
        onSubmit={handleSubmit}
        aria-busy={isSubmitting}
        className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_380px]"
      >
        <fieldset disabled={isSubmitting} className="min-w-0 space-y-6">
          <legend className="sr-only">Datos del pedido</legend>

          {/* CUSTOMER INFORMATION */}

          <section className={SECTION_CLASS}>
            <div className="flex items-center gap-3">
              <span
                aria-hidden="true"
                className="flex size-8 items-center justify-center rounded-full bg-slate-100 text-sm font-semibold text-slate-700"
              >
                1
              </span>

              <h2 className="text-xl font-semibold text-slate-950">
                Datos de contacto
              </h2>
            </div>

            <div className="mt-6 grid gap-5 sm:grid-cols-2">
              <div>
                <label htmlFor="firstName" className={LABEL_CLASS}>
                  Nombre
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
                  Apellidos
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
                  Correo electrónico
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
                  aria-describedby="email-description"
                  className={INPUT_CLASS}
                />

                <p
                  id="email-description"
                  className="mt-2 text-xs leading-5 text-slate-500"
                >
                  Recibirás aquí la confirmación de tu pedido.
                </p>
              </div>
            </div>
          </section>

          {/* DELIVERY ADDRESS */}

          <section className={SECTION_CLASS}>
            <div className="flex items-center gap-3">
              <span
                aria-hidden="true"
                className="flex size-8 items-center justify-center rounded-full bg-slate-100 text-sm font-semibold text-slate-700"
              >
                2
              </span>

              <h2 className="text-xl font-semibold text-slate-950">
                Dirección de envío
              </h2>
            </div>

            <div className="mt-6 grid gap-5 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label htmlFor="country" className={LABEL_CLASS}>
                  País
                </label>

                <input
                  id="country"
                  name="country"
                  type="text"
                  value="España"
                  readOnly
                  autoComplete="country-name"
                  className={`${INPUT_CLASS} bg-slate-50`}
                />

                <p className="mt-2 text-xs text-slate-500">
                  Actualmente enviamos a España peninsular.
                </p>
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="address" className={LABEL_CLASS}>
                  Dirección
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
                  placeholder="Calle, número, piso y puerta"
                  className={INPUT_CLASS}
                />
              </div>

              <div>
                <label htmlFor="postalCode" className={LABEL_CLASS}>
                  Código postal
                </label>

                <input
                  id="postalCode"
                  name="postalCode"
                  type="text"
                  value={postalCode}
                  onChange={(event) => {
                    setPostalCode(
                      event.target.value.replace(/\D/g, "").slice(0, 5),
                    );

                    setShippingRequest(null);
                    setSubmitError(null);
                  }}
                  required
                  autoComplete="postal-code"
                  inputMode="numeric"
                  maxLength={5}
                  pattern="[0-9]{5}"
                  placeholder="46001"
                  aria-describedby="postal-description"
                  aria-invalid={postalCode.length === 5 && !postalCodeValid}
                  className={INPUT_CLASS}
                />

                <p
                  id="postal-description"
                  className="mt-2 text-xs leading-5 text-slate-500"
                >
                  Introduce los cinco dígitos de tu código postal.
                </p>
              </div>

              <div>
                <label htmlFor="city" className={LABEL_CLASS}>
                  Localidad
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
                <div className="flex items-center gap-3">
                  <span
                    aria-hidden="true"
                    className="flex size-8 items-center justify-center rounded-full bg-slate-100 text-sm font-semibold text-slate-700"
                  >
                    3
                  </span>

                  <h2 className="text-xl font-semibold text-slate-950">
                    Método de envío
                  </h2>
                </div>

                <p className="mt-3 text-sm leading-6 text-slate-600">
                  Recibe tu pedido directamente en tu domicilio.
                </p>
              </div>

              {shippingOptions?.isMock && (
                <span className="shrink-0 rounded-full bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800">
                  Envío de prueba
                </span>
              )}
            </div>

            {commerceLoading ? (
              <div
                role="status"
                className="mt-6 flex items-center gap-3 rounded-xl bg-slate-50 p-4 text-sm text-slate-600"
              >
                <LoadingIndicator />
                Cargando las condiciones de envío...
              </div>
            ) : commerceError ? (
              <div
                role="alert"
                className="mt-6 rounded-xl border border-red-100 bg-red-50 p-4"
              >
                <p className="text-sm leading-6 text-red-800">
                  {commerceError}
                </p>

                <button
                  type="button"
                  onClick={retryCommerceConfiguration}
                  className={RETRY_CLASS}
                >
                  Volver a intentar
                </button>
              </div>
            ) : !homeShippingEnabled ? (
              <div
                role="alert"
                className="mt-6 rounded-xl bg-amber-50 p-4 text-sm leading-6 text-amber-900"
              >
                El envío a domicilio no está disponible temporalmente.
              </div>
            ) : !postalCodeValid ? (
              <div className="mt-6 rounded-xl bg-slate-50 p-4 text-sm leading-6 text-slate-600">
                {postalCode.length === 5
                  ? "Introduce un código postal español válido."
                  : "Introduce tu código postal para calcular el envío."}
              </div>
            ) : !mainlandPostalCode ? (
              <div role="alert" className="mt-6 rounded-xl bg-amber-50 p-4">
                <p className="text-sm font-semibold text-amber-900">
                  Destino no disponible
                </p>

                <p className="mt-2 text-sm leading-6 text-amber-800">
                  Actualmente solo realizamos envíos a España peninsular.
                  Todavía no enviamos a Baleares, Canarias, Ceuta ni Melilla.
                </p>
              </div>
            ) : shippingError ? (
              <div role="alert" className="mt-6 rounded-xl bg-red-50 p-4">
                <p className="text-sm leading-6 text-red-800">
                  {shippingError}
                </p>

                <button
                  type="button"
                  onClick={retryShipping}
                  className={RETRY_CLASS}
                >
                  Volver a intentar
                </button>
              </div>
            ) : shippingLoading ? (
              <div
                role="status"
                className="mt-6 flex items-center gap-3 rounded-xl bg-slate-50 p-4 text-sm text-slate-600"
              >
                <LoadingIndicator />
                Comprobando disponibilidad de envío...
              </div>
            ) : shippingOptions && !shippingOptions.available ? (
              <div
                role="alert"
                className="mt-6 rounded-xl bg-amber-50 p-4 text-sm leading-6 text-amber-900"
              >
                No hay métodos de envío disponibles para este código postal.
              </div>
            ) : !shippingConfigurationMatches ? (
              <div role="alert" className="mt-6 rounded-xl bg-amber-50 p-4">
                <p className="text-sm leading-6 text-amber-900">
                  Las condiciones de envío han cambiado. Actualízalas antes de
                  continuar.
                </p>

                <button
                  type="button"
                  onClick={retryCommerceConfiguration}
                  className={RETRY_CLASS}
                >
                  Actualizar condiciones de envío
                </button>
              </div>
            ) : shippingReady && selectedMethod ? (
              <>
                <div className="mt-6 rounded-2xl border-2 border-slate-950 bg-slate-50 p-5">
                  <div className="flex items-start gap-4">
                    <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white">
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="size-6 text-slate-700"
                      >
                        <path d="M1 3h15v13H1z" />
                        <path d="M16 8h4l3 4v4h-7z" />
                        <circle cx="5.5" cy="18.5" r="2.5" />
                        <circle cx="18.5" cy="18.5" r="2.5" />
                      </svg>
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-slate-950">
                        Entrega a domicilio
                      </p>

                      <p className="mt-1 text-xs leading-5 text-slate-500">
                        España peninsular
                      </p>

                      <p className="mt-2 text-xs font-medium text-emerald-700">
                        Disponible para tu dirección
                      </p>
                    </div>

                    <p className="shrink-0 font-semibold tabular-nums text-slate-950">
                      {shippingPrice === 0
                        ? "Gratis"
                        : shippingPrice !== null
                          ? formatMoney(shippingPrice)
                          : "Pendiente"}
                    </p>
                  </div>
                </div>

                {shippingOptions?.estimatedDelivery && (
                  <div className="mt-4 rounded-xl bg-slate-50 p-4">
                    <p className="text-sm font-medium text-slate-800">
                      Entrega estimada
                    </p>

                    <p className="mt-1 text-sm text-slate-600">
                      {shippingOptions.estimatedDelivery}
                    </p>

                    {shippingOptions.isMock && (
                      <p className="mt-2 text-xs text-slate-500">
                        Fecha orientativa de prueba, no confirmada por un
                        transportista.
                      </p>
                    )}
                  </div>
                )}
              </>
            ) : null}

            {/* FREE SHIPPING PROGRESS */}

            {homeShippingEnabled &&
              mainlandPostalCode &&
              remainingForFreeShipping !== null && (
                <div className="mt-6 border-t border-slate-200 pt-5">
                  {qualifiesForFreeShipping ? (
                    <p className="text-sm font-medium leading-6 text-emerald-700">
                      {hasFreeShipping
                        ? "¡Tu pedido tiene envío gratuito!"
                        : "Tu pedido alcanza el importe mínimo para el envío gratuito."}
                    </p>
                  ) : (
                    <>
                      <p className="text-sm leading-6 text-slate-600">
                        Añade{" "}
                        <strong className="font-semibold text-slate-950">
                          {formatMoney(remainingForFreeShipping)}
                        </strong>{" "}
                        más para conseguir el envío gratuito.
                      </p>

                      <div
                        role="progressbar"
                        aria-label="Progreso para conseguir envío gratuito"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(freeShippingProgress)}
                        className="mt-3 h-2 overflow-hidden rounded-full bg-slate-100"
                      >
                        <div
                          className="h-full rounded-full bg-slate-950 transition-all motion-reduce:transition-none"
                          style={{
                            width: `${freeShippingProgress}%`,
                          }}
                        />
                      </div>
                    </>
                  )}
                </div>
              )}
          </section>
        </fieldset>

        {/* ORDER SUMMARY */}

        <aside
          className={`${SECTION_CLASS} h-fit lg:sticky lg:top-28`}
          aria-label="Resumen del pedido"
        >
          <h2 className="text-xl font-semibold text-slate-950">Tu pedido</h2>

          <div className="mt-6 space-y-5">
            {items.map((item) => {
              const lineTotal = item.product.price * item.quantity;

              const lineTotalValid =
                Number.isSafeInteger(item.quantity) &&
                item.quantity > 0 &&
                isMoney(item.product.price) &&
                isMoney(lineTotal);

              return (
                <div key={item.product.id} className="flex items-center gap-3">
                  <div className="relative size-16 shrink-0">
                    {item.product.imageUrl ? (
                      <img
                        src={item.product.imageUrl}
                        alt={item.product.name}
                        loading="lazy"
                        decoding="async"
                        className="size-full rounded-xl bg-slate-100 object-cover"
                      />
                    ) : (
                      <div
                        aria-hidden="true"
                        className="size-full rounded-xl bg-slate-100"
                      />
                    )}

                    <span className="absolute -right-1 -top-1 flex min-h-5 min-w-5 items-center justify-center rounded-full bg-slate-800 px-1 text-xs font-medium text-white">
                      {item.quantity}
                    </span>
                  </div>

                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium leading-5 text-slate-950">
                      {item.product.name}
                    </p>

                    <p className="mt-1 text-xs text-slate-500">
                      Cantidad: {item.quantity}
                    </p>
                  </div>

                  <p className="shrink-0 text-sm font-medium tabular-nums text-slate-950">
                    {lineTotalValid
                      ? formatMoney(
                          multiplyMoney(item.product.price, item.quantity),
                          item.product.currency,
                        )
                      : "—"}
                  </p>
                </div>
              );
            })}
          </div>

          <dl className="mt-6 space-y-4 border-t border-slate-200 pt-5">
            <div className="flex justify-between gap-4 text-sm text-slate-600">
              <dt>Subtotal</dt>

              <dd className="tabular-nums">
                {subtotalValid ? formatMoney(totalPrice) : "—"}
              </dd>
            </div>

            <div className="flex justify-between gap-4 text-sm text-slate-600">
              <dt>Envío</dt>

              <dd className="text-right tabular-nums">
                {!shippingReady || shippingPrice === null ? (
                  "Pendiente de calcular"
                ) : hasFreeShipping ? (
                  <span className="font-medium text-emerald-700">Gratis</span>
                ) : (
                  formatMoney(shippingPrice)
                )}
              </dd>
            </div>

            <div className="flex items-center justify-between gap-4 border-t border-slate-200 pt-5">
              <div>
                <dt className="font-medium text-slate-950">Total</dt>

                <p className="mt-1 text-xs text-slate-500">EUR</p>
              </div>

              <dd className="text-right">
                {grandTotal !== null ? (
                  <span className="text-2xl font-semibold tabular-nums tracking-tight text-slate-950">
                    {formatMoney(grandTotal)}
                  </span>
                ) : (
                  <span className="text-sm font-medium text-slate-500">
                    Pendiente de envío
                  </span>
                )}
              </dd>
            </div>
          </dl>

          {monetaryError && (
            <div
              role="alert"
              className="mt-5 rounded-xl border border-red-100 bg-red-50 p-4"
            >
              <p className="text-sm leading-6 text-red-800">
                No se ha podido calcular un importe válido para este pedido.
                Revisa tu carrito antes de continuar.
              </p>

              <Link
                to="/cart"
                className="mt-3 inline-flex text-sm font-semibold text-red-900 underline underline-offset-4"
              >
                Revisar carrito
              </Link>
            </div>
          )}

          {synchronizationError && (
            <div role="alert" className="mt-5 rounded-xl bg-red-50 p-4">
              <p className="text-sm leading-6 text-red-800">
                No hemos podido actualizar tu carrito.
              </p>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => window.location.reload()}
                className={RETRY_CLASS}
              >
                Volver a intentar
              </button>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="mt-5 rounded-xl border border-red-100 bg-red-50 p-4 text-sm leading-6 text-red-800"
            >
              {submitError}
            </div>
          )}

          <button
            type="submit"
            disabled={isCheckoutDisabled}
            className="mt-6 inline-flex min-h-14 w-full items-center justify-center gap-3 rounded-xl bg-slate-950 px-5 py-3.5 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-slate-950 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {(isSubmitting ||
              isSynchronizing ||
              commerceLoading ||
              shippingLoading) && <LoadingIndicator />}

            {buttonLabel}
          </button>

          {isSubmitting && (
            <p
              role="status"
              className="mt-3 text-center text-xs leading-5 text-slate-500"
            >
              Estamos preparando tu pedido. No cierres esta página.
            </p>
          )}

          <div className="mt-5 flex items-center justify-center gap-2 text-xs text-slate-500">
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
            Pago seguro a través de Stripe
          </div>

          <p className="mt-3 text-center text-xs leading-5 text-slate-500">
            Los datos de tu tarjeta se introducen directamente en la plataforma
            de pago de Stripe.
          </p>
        </aside>
      </form>
    </main>
  );
}

export default CheckoutPage;
