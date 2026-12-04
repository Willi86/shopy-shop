// ============================================================
// 1. STORE CONFIGURATION
// ============================================================

export const STORE_CURRENCY = "EUR" as const;

export const STORE_LOCALE = "es-ES" as const;

export const STORE_COUNTRY = "ES" as const;

export type Currency = typeof STORE_CURRENCY;

export type StripeCurrency = Lowercase<Currency>;

export type StoreLocale = typeof STORE_LOCALE;

export type StoreCountry = typeof STORE_COUNTRY;

// ============================================================
// 2. MONETARY CONFIGURATION
// ============================================================

export const MAX_MONEY_AMOUNT = 1_000_000;

const MINOR_UNIT_FACTOR = 100;

const moneyFormatter = new Intl.NumberFormat(
  STORE_LOCALE,
  {
    style: "currency",

    currency: STORE_CURRENCY,

    minimumFractionDigits: 2,

    maximumFractionDigits: 2,
  },
);

// ============================================================
// 3. CURRENCY VALIDATION
// ============================================================

export function isCurrency(
  value: unknown,
): value is Currency {
  return value === STORE_CURRENCY;
}

export function isStripeCurrency(
  value: unknown,
): value is StripeCurrency {
  return value === "eur";
}

// ============================================================
// 4. MONETARY VALIDATION
// ============================================================

export function isMoney(
  value: unknown,
): value is number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_MONEY_AMOUNT
  ) {
    return false;
  }

  const scaled = value * MINOR_UNIT_FACTOR;

  return (
    Number.isSafeInteger(Math.round(scaled)) &&
    Math.abs(scaled - Math.round(scaled)) < 0.000001
  );
}

// ============================================================
// 5. MINOR UNIT CONVERSION
// ============================================================

export function toMinorUnits(
  amount: number,
): number {
  if (!isMoney(amount)) {
    throw new RangeError(
      "Invalid monetary amount",
    );
  }

  return Math.round(
    amount * MINOR_UNIT_FACTOR,
  );
}

export function fromMinorUnits(
  amount: number,
): number {
  if (
    !Number.isSafeInteger(amount) ||
    amount < 0 ||
    amount >
      MAX_MONEY_AMOUNT * MINOR_UNIT_FACTOR
  ) {
    throw new RangeError(
      "Invalid minor unit amount",
    );
  }

  return amount / MINOR_UNIT_FACTOR;
}

// ============================================================
// 6. MONEY FORMATTING
// ============================================================

export function formatMoney(
  amount: number,
  currency: Currency = STORE_CURRENCY,
): string {
  if (!isCurrency(currency)) {
    throw new RangeError(
      "Unsupported currency",
    );
  }

  if (!isMoney(amount)) {
    throw new RangeError(
      "Invalid monetary amount",
    );
  }

  return moneyFormatter.format(amount);
}

// ============================================================
// 7. SAFE MONETARY CALCULATIONS
// ============================================================

export function addMoney(
  ...amounts: number[]
): number {
  const total = amounts.reduce(
    (sum, amount) => sum + toMinorUnits(amount),
    0,
  );

  return fromMinorUnits(total);
}

export function multiplyMoney(
  amount: number,
  quantity: number,
): number {
  if (
    !Number.isSafeInteger(quantity) ||
    quantity < 0
  ) {
    throw new RangeError(
      "Invalid quantity",
    );
  }

  const total = toMinorUnits(amount) * quantity;

  return fromMinorUnits(total);
}
