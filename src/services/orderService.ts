import type { CartItem } from "../types/cart";

export type ShippingMethod = "pickup" | "home";

type CreateOrderInput = {
  customerName: string;
  customerEmail: string;
  customerAddress: string;
  postalCode: string;
  city: string;
  shippingMethod: ShippingMethod;
  pickupPointId?: string;
  items: CartItem[];
};

export type CreateOrderResult = {
  orderId: string;
  checkoutToken: string;
};

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:3001";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CHECKOUT_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

export async function createOrder(
  order: CreateOrderInput,
): Promise<CreateOrderResult> {
  const response = await fetch(`${API_URL}/api/checkout`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      customerAddress: order.customerAddress,
      postalCode: order.postalCode,
      city: order.city,
      shippingMethod: order.shippingMethod,
      pickupPointId: order.shippingMethod === "pickup"
        ? order.pickupPointId
        : undefined,
      items: order.items.map((item) => ({
        productId: item.product.id,
        quantity: item.quantity,
      })),
    }),
  });

  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("application/json")) {
    throw new Error(
      "Servern skickade ett oväntat svar. Kontrollera API-servern.",
    );
  }

  const result: unknown = await response.json();

  if (!isRecord(result)) {
    throw new Error(
      "Servern returnerade ett ogiltigt svar.",
    );
  }

  if (!response.ok) {
    throw new Error(
      typeof result.error === "string" && result.error
        ? result.error
        : "Kunde inte skapa ordern.",
    );
  }

  const { orderId, checkoutToken } = result;

  if (
    typeof orderId !== "string" ||
    !UUID_PATTERN.test(orderId)
  ) {
    throw new Error(
      "Servern returnerade inget giltigt order-ID.",
    );
  }

  if (
    typeof checkoutToken !== "string" ||
    !CHECKOUT_TOKEN_PATTERN.test(checkoutToken)
  ) {
    throw new Error(
      "Servern returnerade ingen giltig betalningstoken.",
    );
  }

  return {
    orderId,
    checkoutToken,
  };
}
