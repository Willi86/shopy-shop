import { z } from "zod";

// ============================================================
// 1. STORE CONFIGURATION
// ============================================================

export const STORE_CURRENCY = "EUR";

export const STORE_LOCALE = "es-ES";

export const STORE_COUNTRY = "ES";

// ============================================================
// 2. CURRENCY AND MONETARY VALIDATION
// ============================================================

export const currencySchema = z.literal(STORE_CURRENCY);

export const moneySchema = z
  .number()
  .finite()
  .nonnegative()
  .max(1_000_000)
  .refine(
    (value) => Math.abs(value * 100 - Math.round(value * 100)) < 0.000001,

    "Invalid monetary precision",
  );

// ============================================================
// 3. COMMERCE SETTINGS VALIDATION
// ============================================================

const commerceSettingsSchema = z.object({
  id: z.literal(1),

  store_currency: currencySchema,

  store_locale: z.literal(STORE_LOCALE),

  market_country: z.literal(STORE_COUNTRY),

  home_shipping_price: moneySchema,

  pickup_shipping_price: moneySchema,

  free_shipping_threshold: moneySchema.refine((value) => value > 0),

  home_shipping_enabled: z.boolean(),

  pickup_shipping_enabled: z.boolean(),

  shipping_carrier: z.string().trim().min(1).max(100).nullable(),
});

const shippingMethodSchema = z.enum(["home", "pickup"]);

const settingsColumns = [
  "id",
  "store_currency",
  "store_locale",
  "market_country",
  "home_shipping_price",
  "pickup_shipping_price",
  "free_shipping_threshold",
  "home_shipping_enabled",
  "pickup_shipping_enabled",
  "shipping_carrier",
].join(",");

// ============================================================
// 4. CONFIGURATION ERROR
// ============================================================

export class CommerceConfigurationError extends Error {
  constructor(message, options) {
    super(message, options);

    this.name = "CommerceConfigurationError";
  }
}

// ============================================================
// 5. STRIPE CURRENCY
// ============================================================

/**
 * Converts the store currency to Stripe's lowercase format.
 *
 * EUR -> eur
 */

export function toStripeCurrency(currency = STORE_CURRENCY) {
  return currencySchema.parse(currency).toLowerCase();
}

// ============================================================
// 6. MONETARY CONVERSION
// ============================================================

/**
 * Converts euros into integer cents.
 *
 * 29.95 EUR -> 2995 cents
 */

export function toMinorUnits(amount) {
  const validatedAmount = moneySchema.parse(amount);

  const minorUnits = Math.round(validatedAmount * 100);

  if (!Number.isSafeInteger(minorUnits)) {
    throw new RangeError("Invalid monetary amount");
  }

  return minorUnits;
}

/**
 * Converts integer cents into euros.
 *
 * 2995 cents -> 29.95 EUR
 */

export function fromMinorUnits(amount) {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError("Invalid minor unit amount");
  }

  return moneySchema.parse(amount / 100);
}

// ============================================================
// 7. LOCALIZED PRICE FORMATTING
// ============================================================

/**
 * Formats euro amounts using the requested locale.
 *
 * es-ES: 29,95 €
 * fr-FR: 29,95 €
 * en-IE: €29.95
 *
 * Currency and display language are independent.
 */

export function formatMoney(
  amount,
  currency = STORE_CURRENCY,
  locale = STORE_LOCALE,
) {
  const validatedCurrency = currencySchema.parse(currency);

  const validatedAmount = moneySchema.parse(amount);

  return new Intl.NumberFormat(locale, {
    style: "currency",

    currency: validatedCurrency,

    minimumFractionDigits: 2,

    maximumFractionDigits: 2,
  }).format(validatedAmount);
}

// ============================================================
// 8. EUROPEAN POSTAL CODE VALIDATION
// ============================================================

// Postal code format validation is independent
// of shipping availability.
//
// Adding a postal code format does not enable
// shipping to that country.
//
// Shipping coverage, zones, carriers and rates
// will be implemented separately in Phase 5.

const postalCodeSchemas = Object.freeze({
  // Spain
  ES: z
    .string()
    .regex(
      /^(?:0[1-9]|[1-4]\d|5[0-2])\d{3}$/,
      "Código postal español no válido",
    ),

  // France
  FR: z.string().regex(/^\d{5}$/, "Código postal francés no válido"),

  // Belgium
  BE: z.string().regex(/^\d{4}$/, "Código postal belga no válido"),

  // Germany
  DE: z.string().regex(/^\d{5}$/, "Código postal alemán no válido"),

  // Netherlands
  NL: z
    .string()
    .regex(/^[1-9]\d{3}\s?[A-Z]{2}$/, "Código postal neerlandés no válido")
    .transform((value) => `${value.slice(0, 4)} ${value.slice(-2)}`),

  // Portugal
  PT: z.string().regex(/^\d{4}-\d{3}$/, "Código postal portugués no válido"),

  // Italy
  IT: z.string().regex(/^\d{5}$/, "Código postal italiano no válido"),

  // Austria
  AT: z.string().regex(/^\d{4}$/, "Código postal austríaco no válido"),

  // Luxembourg
  LU: z.string().regex(/^\d{4}$/, "Código postal luxemburgués no válido"),
});

/**
 * Validates postal code format for a destination country.
 *
 * Does not verify whether an address exists or
 * whether a shipping carrier serves that destination.
 */

export function normalizeMarketPostalCode(
  postalCode,
  marketCountry = STORE_COUNTRY,
) {
  const country = z
    .string()
    .trim()
    .length(2)
    .regex(/^[A-Za-z]{2}$/)
    .parse(marketCountry)
    .toUpperCase();

  const value = z
    .string()
    .trim()
    .min(1)
    .max(10)
    .parse(postalCode)
    .toUpperCase();

  if (!Object.hasOwn(postalCodeSchemas, country)) {
    throw new CommerceConfigurationError("Unsupported postal code country");
  }

  return postalCodeSchemas[country].parse(value);
}

// ============================================================
// 9. CENTRALIZED COMMERCE SERVICE
// ============================================================

/**
 * Creates the centralized commerce configuration service.
 *
 * Supabase remains authoritative for shipping prices,
 * shipping methods and free shipping thresholds.
 */

export function createCommerceService({ paymentDb }) {
  if (typeof paymentDb !== "function") {
    throw new TypeError("paymentDb is required");
  }

  // ==========================================================
  // 9.1. LOAD STORE SETTINGS
  // ==========================================================

  async function getSettings() {
    try {
      const params = new URLSearchParams({
        id: "eq.1",

        select: settingsColumns,

        limit: "1",
      });

      const result = await paymentDb(`/rest/v1/commerce_settings?${params}`);

      const rows = z.array(commerceSettingsSchema).length(1).parse(result);

      const settings = rows[0];

      return Object.freeze({
        currency: settings.store_currency,

        stripeCurrency: toStripeCurrency(settings.store_currency),

        locale: settings.store_locale,

        marketCountry: settings.market_country,

        shipping: Object.freeze({
          carrier: settings.shipping_carrier,

          freeShippingThreshold: settings.free_shipping_threshold,

          methods: Object.freeze({
            home: Object.freeze({
              enabled: settings.home_shipping_enabled,

              price: settings.home_shipping_price,
            }),

            pickup: Object.freeze({
              enabled: settings.pickup_shipping_enabled,

              price: settings.pickup_shipping_price,
            }),
          }),
        }),
      });
    } catch (error) {
      throw new CommerceConfigurationError(
        "Unable to load commerce configuration",

        {
          cause: error,
        },
      );
    }
  }

  // ==========================================================
  // 9.2. CALCULATE SHIPPING PRICE
  // ==========================================================

  async function calculateShippingPrice(method, subtotal) {
    const validatedMethod = shippingMethodSchema.parse(method);

    const subtotalMinor = toMinorUnits(subtotal);

    const settings = await getSettings();

    const shippingMethod = settings.shipping.methods[validatedMethod];

    if (!shippingMethod.enabled) {
      throw new CommerceConfigurationError(
        "Selected shipping method is unavailable",
      );
    }

    const thresholdMinor = toMinorUnits(
      settings.shipping.freeShippingThreshold,
    );

    const shippingMinor =
      subtotalMinor >= thresholdMinor ? 0 : toMinorUnits(shippingMethod.price);

    return fromMinorUnits(shippingMinor);
  }

  // ==========================================================
  // 9.3. PUBLIC STORE CONFIGURATION
  // ==========================================================

  async function getPublicSettings() {
    const settings = await getSettings();

    return {
      currency: settings.currency,

      locale: settings.locale,

      marketCountry: settings.marketCountry,

      shipping: {
        carrier: settings.shipping.carrier,

        freeShippingThreshold: settings.shipping.freeShippingThreshold,

        methods: settings.shipping.methods,
      },
    };
  }

  // ==========================================================
  // 9.4. PUBLIC SERVICE INTERFACE
  // ==========================================================

  return Object.freeze({
    getSettings,

    getPublicSettings,

    calculateShippingPrice,
  });
}
