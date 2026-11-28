import type { CreateOrderResult } from "./orderService";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:3001";

export type StripeCheckoutResponse = {
  sessionId: string;
  url: string;
};

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

export async function createStripeCheckout({
  orderId,
  checkoutToken,
}: CreateOrderResult): Promise<StripeCheckoutResponse> {
  const response = await fetch(
    `${API_URL}/api/stripe/checkout`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        orderId,
        checkoutToken,
      }),
    },
  );

  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    throw new Error(
      "Servern skickade ett oväntat svar. Kontrollera API-servern.",
    );
  }

  const result: unknown = await response.json();

  if (!isRecord(result)) {
    throw new Error(
      "Servern returnerade ett ogiltigt betalningssvar.",
    );
  }

  if (!response.ok) {
    throw new Error(
      typeof result.error === "string" && result.error
        ? result.error
        : "Kunde inte starta Stripe-betalningen.",
    );
  }

  const { sessionId, url } = result;

  if (
    typeof sessionId !== "string" ||
    !sessionId.startsWith("cs_") ||
    typeof url !== "string"
  ) {
    throw new Error(
      "Stripe Checkout-svaret saknar sessionsinformation.",
    );
  }

  const checkoutUrl = new URL(url);

  if (
    checkoutUrl.protocol !== "https:" ||
    checkoutUrl.hostname !== "checkout.stripe.com" ||
    checkoutUrl.username ||
    checkoutUrl.password ||
    checkoutUrl.port
  ) {
    throw new Error(
      "Servern returnerade en ogiltig Stripe Checkout-adress.",
    );
  }

  return {
    sessionId,
    url: checkoutUrl.href,
  };
}
