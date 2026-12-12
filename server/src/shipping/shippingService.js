import { z } from "zod";

import {
  createCommerceService,
  normalizeMarketPostalCode,
  CommerceConfigurationError,
} from "../commerce/commerceService.js";

// ============================================================
// 1. VALIDATION
// ============================================================

const shippingMethodSchema = z.enum(["home", "pickup"]);

// ============================================================
// 2. SIMULATED SHIPPING PROTECTION
// ============================================================

function isProductionEnvironment() {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    Boolean(process.env.VERCEL)
  );
}

function isStripeTestMode() {
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY?.trim() ?? "";

  return /^(?:sk|rk)_test_[a-zA-Z0-9]+$/.test(stripeSecretKey);
}

function isMockShippingExplicitlyEnabled() {
  return process.env.ALLOW_MOCK_SHIPPING === "true";
}

function assertDevelopmentShipping() {
  // Local development retains its existing shipping behaviour.

  if (!isProductionEnvironment()) {
    return;
  }

  // Deployed environments must explicitly enable mock shipping.

  if (!isMockShippingExplicitlyEnabled()) {
    throw new CommerceConfigurationError(
      "Mock shipping is not enabled in this environment",
    );
  }

  // Never allow simulated shipping with live Stripe payments.

  if (!isStripeTestMode()) {
    throw new CommerceConfigurationError(
      "Mock shipping requires Stripe test mode",
    );
  }
}

// ============================================================
// 3. SPANISH DELIVERY ZONES
// ============================================================

export function getSpanishDeliveryZone(postalCode) {
  const normalized = normalizeMarketPostalCode(postalCode, "ES");

  const provinceCode = normalized.slice(0, 2);

  switch (provinceCode) {
    case "07":
      return "balearic_islands";

    case "35":
    case "38":
      return "canary_islands";

    case "51":
      return "ceuta";

    case "52":
      return "melilla";

    default:
      return "mainland";
  }
}

// ============================================================
// 4. SIMULATED DELIVERY ESTIMATE
// ============================================================

function createMockDeliveryEstimate() {
  assertDevelopmentShipping();

  const date = new Date();

  date.setUTCDate(date.getUTCDate() + 3);

  return date.toISOString().slice(0, 10);
}

// ============================================================
// 5. CENTRALIZED SHIPPING SERVICE
// ============================================================

export function createShippingService({ paymentDb }) {
  const commerce = createCommerceService({
    paymentDb,
  });

  // ==========================================================
  // 5.1. POSTAL CODE NORMALIZATION
  // ==========================================================

  async function normalizePostalCode(postalCode) {
    const settings = await commerce.getSettings();

    return normalizeMarketPostalCode(postalCode, settings.marketCountry);
  }

  // ==========================================================
  // 5.2. SHIPPING PRICE CALCULATION
  // ==========================================================

  async function calculateShippingPrice(method, subtotal) {
    assertDevelopmentShipping();

    const validatedMethod = shippingMethodSchema.parse(method);

    if (validatedMethod !== "home") {
      throw new CommerceConfigurationError(
        "Selected shipping method is unavailable",
      );
    }

    return commerce.calculateShippingPrice(validatedMethod, subtotal);
  }

  // ==========================================================
  // 5.3. DELIVERY ZONE RESOLUTION
  // ==========================================================

  function getDeliveryZone(postalCode, marketCountry) {
    if (marketCountry === "ES") {
      return getSpanishDeliveryZone(postalCode);
    }

    throw new CommerceConfigurationError(
      "Shipping destination is not configured",
    );
  }

  // ==========================================================
  // 5.4. AVAILABLE SHIPPING METHODS
  // ==========================================================

  function getAvailableMethods(settings, zone) {
    // Simulated shipping currently supports mainland Spain only.

    if (settings.marketCountry !== "ES" || zone !== "mainland") {
      return [];
    }

    const methods = [];

    if (settings.shipping.methods.home.enabled) {
      methods.push({
        id: "home",

        name: "Entrega a domicilio",

        price: settings.shipping.methods.home.price,
      });
    }

    // Pickup delivery will become available when
    // real carrier integrations are implemented.

    return methods;
  }

  // ==========================================================
  // 5.5. PICKUP POINTS
  // ==========================================================

  async function getServicePoints(postalCode) {
    assertDevelopmentShipping();

    await normalizePostalCode(postalCode);

    // No fabricated pickup locations.
    //
    // This interface is preserved for future
    // carrier integrations.

    return [];
  }

  async function validateServicePoint(postalCode, servicePointId) {
    if (
      typeof servicePointId !== "string" ||
      servicePointId.length === 0 ||
      servicePointId.length > 200
    ) {
      return null;
    }

    const points = await getServicePoints(postalCode);

    return points.find((point) => point.id === servicePointId) ?? null;
  }

  // ==========================================================
  // 5.6. COMPLETE SHIPPING OPTIONS
  // ==========================================================

  async function getShippingOptions(postalCode) {
    assertDevelopmentShipping();

    // Load one consistent configuration for the
    // complete shipping response.

    const settings = await commerce.getSettings();

    const normalized = normalizeMarketPostalCode(
      postalCode,
      settings.marketCountry,
    );

    const zone = getDeliveryZone(normalized, settings.marketCountry);

    const methods = getAvailableMethods(settings, zone);

    const available = methods.length > 0;

    return {
      provider: "mock",

      isMock: true,

      carrier: settings.shipping.carrier,

      currency: settings.currency,

      locale: settings.locale,

      marketCountry: settings.marketCountry,

      postalCode: normalized,

      deliveryZone: zone,

      available,

      methods,

      freeShippingThreshold: settings.shipping.freeShippingThreshold,

      servicePoints: [],

      estimatedDelivery: available ? createMockDeliveryEstimate() : null,
    };
  }

  // ==========================================================
  // 5.7. ESTIMATED DELIVERY
  // ==========================================================

  async function getEstimatedDelivery(postalCode) {
    const options = await getShippingOptions(postalCode);

    return options.estimatedDelivery;
  }

  // ==========================================================
  // 5.8. CHECKOUT SHIPPING VALIDATION
  // ==========================================================

  async function validateShippingSelection({
    postalCode,
    method,
    pickupPointId,
  }) {
    const parsedMethod = shippingMethodSchema.parse(method);

    const options = await getShippingOptions(postalCode);

    const availableMethod = options.methods.find(
      (item) => item.id === parsedMethod,
    );

    if (!availableMethod) {
      throw new Error("Selected shipping method is unavailable");
    }

    let pickupPoint = null;

    if (parsedMethod === "pickup") {
      pickupPoint =
        options.servicePoints.find((point) => point.id === pickupPointId) ??
        null;

      if (!pickupPoint) {
        throw new Error("Invalid pickup point");
      }
    } else if (pickupPointId != null) {
      throw new Error("Home delivery cannot have a pickup point");
    }

    return {
      postalCode: options.postalCode,

      currency: options.currency,

      marketCountry: options.marketCountry,

      deliveryZone: options.deliveryZone,

      method: parsedMethod,

      pickupPoint,

      estimatedDelivery: options.estimatedDelivery,
    };
  }

  // ==========================================================
  // 6. PUBLIC SERVICE INTERFACE
  // ==========================================================

  return Object.freeze({
    normalizePostalCode,

    calculateShippingPrice,

    getServicePoints,

    validateServicePoint,

    getEstimatedDelivery,

    getShippingOptions,

    validateShippingSelection,
  });
}
