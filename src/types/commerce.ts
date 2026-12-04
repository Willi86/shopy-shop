import type { Currency, StoreCountry, StoreLocale } from "../lib/commerce";

// ============================================================
// SURURHOME
// Commerce configuration types
// ============================================================

export type ShippingMethod = "home" | "pickup";

export type ShippingMethodSettings = Readonly<{
  enabled: boolean;
  price: number;
}>;

export type CommerceShippingSettings = Readonly<{
  carrier: string | null;

  freeShippingThreshold: number;

  methods: Readonly<
    Record<ShippingMethod, ShippingMethodSettings>
  >;
}>;

export type CommerceSettings = Readonly<{
  currency: Currency;

  locale: StoreLocale;

  marketCountry: StoreCountry;

  shipping: CommerceShippingSettings;
}>;
