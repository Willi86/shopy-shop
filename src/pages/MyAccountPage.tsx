import { useCallback, useEffect, useState } from "react";

import { Link, useNavigate } from "react-router";

import {
  formatMoney,
  isCurrency,
  isMoney,
  STORE_LOCALE,
  type Currency,
} from "../lib/commerce";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const API_BASE_URL = import.meta.env.DEV
  ? (import.meta.env.VITE_API_URL ?? "http://localhost:3001").replace(
      /\/+$/,
      "",
    )
  : "";

const REQUEST_TIMEOUT_MS = 15_000;

const dateFormatter = new Intl.DateTimeFormat(STORE_LOCALE, {
  dateStyle: "medium",
  timeZone: "Europe/Madrid",
});

const PRIMARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center rounded-xl bg-[#3A3531] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#514943] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531] disabled:cursor-not-allowed disabled:opacity-60";

const SECONDARY_BUTTON =
  "inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-[#D8CCC4] bg-white px-5 py-3 text-sm font-semibold text-[#3A3531] transition-colors hover:bg-[#FAF5F2] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531] disabled:cursor-not-allowed disabled:opacity-60";

const SECTION_CLASS =
  "rounded-2xl border border-[#E8DDD6] bg-white p-5 shadow-sm sm:p-8";

// ============================================================
// 2. TYPES
// ============================================================

type Customer = {
  id: string;
  email: string;
  name: string;
};

type AccountStatus = "loading" | "authenticated" | "unauthenticated" | "error";

type CustomerOrder = {
  id: string;
  createdAt: string;
  totalPrice: number;
  currency: Currency;
  orderStatus: string;
  paymentStatus: string;
  fulfillmentStatus: string | null;
};

type OrdersStatus = "loading" | "success" | "error";

// ============================================================
// 3. API RESPONSE VALIDATION
// ============================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCustomer(value: unknown): value is Customer {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    typeof value.email === "string" &&
    value.email.trim().length > 0 &&
    typeof value.name === "string"
  );
}

function isCustomerOrder(value: unknown): value is CustomerOrder {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    isMoney(value.totalPrice) &&
    isCurrency(value.currency) &&
    typeof value.orderStatus === "string" &&
    typeof value.paymentStatus === "string" &&
    (value.fulfillmentStatus === null ||
      typeof value.fulfillmentStatus === "string")
  );
}

function parseOrderHistory(value: unknown): CustomerOrder[] {
  if (!isRecord(value) || !Array.isArray(value.orders)) {
    throw new Error("Invalid order history response");
  }

  const orders: CustomerOrder[] = [];

  const seenOrderIds = new Set<string>();

  for (const order of value.orders) {
    if (!isCustomerOrder(order) || seenOrderIds.has(order.id)) {
      throw new Error("Invalid customer order");
    }

    seenOrderIds.add(order.id);

    orders.push(order);
  }

  return orders;
}

async function readJson(response: Response): Promise<unknown> {
  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();

  if (!contentType.includes("application/json")) {
    throw new Error("Invalid API response");
  }

  const data: unknown = await response.json();

  return data;
}

// ============================================================
// 4. SPANISH MARKET FORMATTING
// ============================================================

function formatOrderDate(value: string): string {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "Fecha no disponible";
  }

  return dateFormatter.format(date);
}

// ============================================================
// 5. CUSTOMER-FRIENDLY STATUS LABELS
// ============================================================

function getPaymentLabel(status: string): string {
  switch (status) {
    case "paid":
      return "Pagado";

    case "pending":
      return "Pendiente de pago";

    case "processing":
      return "Pago en proceso";

    case "failed":
      return "Pago no completado";

    case "expired":
      return "Pago caducado";

    case "cancelled":
      return "Pago cancelado";

    case "refunded":
      return "Reembolsado";

    case "partially_refunded":
      return "Reembolso parcial";

    default:
      return "Estado no disponible";
  }
}

function getOrderStatusLabel(status: string): string {
  switch (status) {
    case "active":
      return "Activo";

    case "pending":
      return "Recibido";

    case "processing":
      return "En preparación";

    case "completed":
      return "Completado";

    case "cancelled":
      return "Cancelado";

    default:
      return "Estado no disponible";
  }
}

function getFulfillmentLabel(status: string | null): string {
  switch (status) {
    case null:
    case "unfulfilled":
    case "pending":
      return "Pendiente de preparación";

    case "processing":
      return "En preparación";

    case "packed":
      return "Preparado";

    case "shipped":
      return "Enviado";

    case "out_for_delivery":
      return "En reparto";

    case "delivered":
      return "Entregado";

    default:
      return "Estado no disponible";
  }
}

function getPaymentStatusClass(status: string): string {
  switch (status) {
    case "paid":
      return "bg-[#E8EFE6] text-[#42634A]";

    case "pending":
    case "processing":
      return "bg-amber-50 text-amber-800";

    case "failed":
    case "expired":
    case "cancelled":
      return "bg-red-50 text-red-700";

    case "refunded":
    case "partially_refunded":
      return "bg-[#EEE8E5] text-[#625650]";

    default:
      return "bg-[#F2EEEB] text-[#625650]";
  }
}

// ============================================================
// 6. LOADING COMPONENT
// ============================================================

function AccountSkeleton() {
  return (
    <main className="min-h-[70vh] bg-[#FAF5F2] px-4 py-12 sm:px-6 sm:py-16">
      <div
        role="status"
        aria-busy="true"
        className="mx-auto max-w-5xl space-y-6"
      >
        <div className="h-5 w-28 animate-pulse rounded-lg bg-[#E8DDD6] motion-reduce:animate-none" />

        <div className="h-10 w-64 max-w-full animate-pulse rounded-lg bg-[#E8DDD6] motion-reduce:animate-none" />

        <div className="h-5 w-80 max-w-full animate-pulse rounded-lg bg-[#E8DDD6] motion-reduce:animate-none" />

        <div className="h-40 animate-pulse rounded-2xl border border-[#E8DDD6] bg-white motion-reduce:animate-none" />

        <div className="h-72 animate-pulse rounded-2xl border border-[#E8DDD6] bg-white motion-reduce:animate-none" />

        <span className="sr-only">Cargando tu cuenta...</span>
      </div>
    </main>
  );
}

// ============================================================
// 7. ACCOUNT NOTICE COMPONENT
// ============================================================

function AccountNotice({ status }: { status: "unauthenticated" | "error" }) {
  const isError = status === "error";

  return (
    <main className="min-h-[70vh] bg-[#FAF5F2] px-4 py-12 sm:px-6 sm:py-20">
      <section className="mx-auto max-w-lg rounded-3xl border border-[#E8DDD6] bg-white px-6 py-10 text-center sm:px-10 sm:py-14">
        <p className="text-xs font-medium tracking-[0.3em] text-[#756B65]">
          SURURHOME
        </p>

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
            {isError ? (
              <>
                <circle cx="12" cy="12" r="9" />

                <path d="M12 8v4" />

                <path d="M12 16h.01" />
              </>
            ) : (
              <>
                <circle cx="12" cy="8" r="4" />

                <path d="M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2" />
              </>
            )}
          </svg>
        </div>

        <h1 className="mt-6 text-3xl font-medium tracking-tight text-[#3A3531]">
          Mi cuenta
        </h1>

        <p
          role={isError ? "alert" : undefined}
          className="mx-auto mt-4 max-w-sm text-sm leading-7 text-[#756B65]"
        >
          {isError
            ? "No hemos podido cargar tu cuenta. Inténtalo de nuevo en unos instantes."
            : "Inicia sesión para consultar tus datos y el historial de tus pedidos."}
        </p>

        <div className="mt-7">
          {isError ? (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className={`${PRIMARY_BUTTON} w-full`}
            >
              Volver a intentarlo
            </button>
          ) : (
            <Link to="/login" className={`${PRIMARY_BUTTON} w-full`}>
              Iniciar sesión
            </Link>
          )}
        </div>

        <Link
          to="/products"
          className="mt-5 inline-block rounded-sm text-sm text-[#756B65] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4"
        >
          Seguir comprando
        </Link>
      </section>
    </main>
  );
}

// ============================================================
// 8. CUSTOMER ORDER CARD
// ============================================================

function CustomerOrderCard({ order }: { order: CustomerOrder }) {
  return (
    <li className="rounded-2xl border border-[#E8DDD6] p-5 transition-colors hover:border-[#CDB5B1] sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wider text-[#756B65]">
            Referencia del pedido
          </p>

          <p className="mt-2 break-all text-sm font-medium leading-6 text-[#3A3531]">
            {order.id}
          </p>

          <time
            dateTime={order.createdAt}
            className="mt-2 block text-sm text-[#756B65]"
          >
            {formatOrderDate(order.createdAt)}
          </time>
        </div>

        <div className="shrink-0">
          <p className="text-xs text-[#756B65]">Importe total</p>

          <p className="mt-1 whitespace-nowrap text-xl font-semibold tabular-nums text-[#3A3531]">
            {formatMoney(order.totalPrice, order.currency)}
          </p>
        </div>
      </div>

      <dl className="mt-5 grid gap-4 border-t border-[#E8DDD6] pt-5 sm:grid-cols-3">
        <div>
          <dt className="text-xs text-[#756B65]">Estado del pedido</dt>

          <dd className="mt-1 text-sm font-medium text-[#3A3531]">
            {getOrderStatusLabel(order.orderStatus)}
          </dd>
        </div>

        <div>
          <dt className="text-xs text-[#756B65]">Pago</dt>

          <dd className="mt-1">
            <span
              className={`inline-flex rounded-full px-3 py-1 text-xs font-medium ${getPaymentStatusClass(
                order.paymentStatus,
              )}`}
            >
              {getPaymentLabel(order.paymentStatus)}
            </span>
          </dd>
        </div>

        <div>
          <dt className="text-xs text-[#756B65]">Preparación y envío</dt>

          <dd className="mt-1 text-sm font-medium text-[#3A3531]">
            {getFulfillmentLabel(order.fulfillmentStatus)}
          </dd>
        </div>
      </dl>
    </li>
  );
}

// ============================================================
// 9. CUSTOMER ACCOUNT PAGE
// ============================================================

function MyAccountPage() {
  const navigate = useNavigate();

  const [customer, setCustomer] = useState<Customer | null>(null);

  const [status, setStatus] = useState<AccountStatus>("loading");

  const [orders, setOrders] = useState<CustomerOrder[]>([]);

  const [ordersStatus, setOrdersStatus] = useState<OrdersStatus>("loading");

  const [reloadKey, setReloadKey] = useState(0);

  const [isLoggingOut, setIsLoggingOut] = useState(false);

  const [logoutError, setLogoutError] = useState<string | null>(null);

  const customerId = customer?.id;

  // ----------------------------------------------------------
  // A. Retry order history
  // ----------------------------------------------------------

  const retryOrders = useCallback(() => {
    setOrdersStatus("loading");

    setReloadKey((current) => current + 1);
  }, []);

  // ----------------------------------------------------------
  // B. Load authenticated customer
  // ----------------------------------------------------------

  useEffect(() => {
    const controller = new AbortController();

    const { signal } = controller;

    async function loadCustomer() {
      try {
        const response = await fetch(`${API_BASE_URL}/api/auth/me`, {
          method: "GET",

          credentials: "include",

          cache: "no-store",

          headers: {
            Accept: "application/json",
          },

          signal: AbortSignal.any([
            signal,

            AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ]),
        });

        if (signal.aborted) {
          return;
        }

        if (response.status === 401) {
          setCustomer(null);

          setStatus("unauthenticated");

          return;
        }

        if (!response.ok) {
          throw new Error("Customer account unavailable");
        }

        const data = await readJson(response);

        if (signal.aborted) {
          return;
        }

        if (!isCustomer(data)) {
          throw new Error("Invalid customer response");
        }

        setCustomer(data);

        setStatus("authenticated");
      } catch {
        if (signal.aborted) {
          return;
        }

        setCustomer(null);

        setOrders([]);

        setStatus("error");
      }
    }

    void loadCustomer();

    return () => {
      controller.abort();
    };
  }, []);

  // ----------------------------------------------------------
  // C. Load authenticated customer orders
  // ----------------------------------------------------------

  useEffect(() => {
    if (status !== "authenticated" || !customerId || isLoggingOut) {
      return;
    }

    const controller = new AbortController();

    const { signal } = controller;

    async function loadOrders() {
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/customers/me/orders`,
          {
            method: "GET",

            credentials: "include",

            cache: "no-store",

            headers: {
              Accept: "application/json",
            },

            signal: AbortSignal.any([
              signal,

              AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ]),
          },
        );

        if (signal.aborted) {
          return;
        }

        if (response.status === 401) {
          setCustomer(null);

          setOrders([]);

          setStatus("unauthenticated");

          return;
        }

        if (!response.ok) {
          throw new Error("Customer orders unavailable");
        }

        const data = await readJson(response);

        if (signal.aborted) {
          return;
        }

        const validatedOrders = parseOrderHistory(data);

        setOrders(validatedOrders);

        setOrdersStatus("success");
      } catch {
        if (signal.aborted) {
          return;
        }

        setOrders([]);

        setOrdersStatus("error");
      }
    }

    void loadOrders();

    return () => {
      controller.abort();
    };
  }, [status, customerId, reloadKey, isLoggingOut]);

  // ----------------------------------------------------------
  // D. Secure customer logout
  // ----------------------------------------------------------

  async function handleLogout() {
    if (isLoggingOut) {
      return;
    }

    setIsLoggingOut(true);

    setLogoutError(null);

    try {
      const response = await fetch(`${API_BASE_URL}/api/auth/logout`, {
        method: "POST",

        credentials: "include",

        cache: "no-store",

        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok && response.status !== 401) {
        throw new Error("Customer logout failed");
      }

      // Clear customer data only after the backend
      // confirms logout or reports no active session.

      setCustomer(null);

      setOrders([]);

      setOrdersStatus("loading");

      setStatus("unauthenticated");

      await navigate("/login", {
        replace: true,
      });
    } catch {
      setLogoutError("No hemos podido cerrar tu sesión. Inténtalo de nuevo.");
    } finally {
      setIsLoggingOut(false);
    }
  }

  // ==========================================================
  // 10. ACCOUNT STATES
  // ==========================================================

  if (status === "loading") {
    return <AccountSkeleton />;
  }

  if (status === "unauthenticated") {
    return <AccountNotice status="unauthenticated" />;
  }

  if (status === "error" || !customer) {
    return <AccountNotice status="error" />;
  }

  // ==========================================================
  // 11. AUTHENTICATED ACCOUNT
  // ==========================================================

  return (
    <main className="min-h-[70vh] bg-[#FAF5F2] px-4 py-10 sm:px-6 sm:py-14">
      <div className="mx-auto w-full max-w-5xl">
        {/* Account header */}

        <header className="mb-8 sm:mb-10">
          <p className="text-xs font-medium uppercase tracking-[0.2em] text-[#756B65]">
            Mi cuenta
          </p>

          <div className="mt-3 flex flex-wrap items-start justify-between gap-5">
            <div className="min-w-0">
              <h1 className="wrap-break-word text-3xl font-medium tracking-tight text-[#3A3531] sm:text-4xl">
                {customer.name.trim()
                  ? `¡Hola, ${customer.name}!`
                  : "¡Bienvenido!"}
              </h1>

              <p className="mt-3 max-w-xl text-sm leading-7 text-[#756B65] sm:text-base">
                Consulta tus datos y mantente al día con tus pedidos de
                SururHome.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void handleLogout()}
              disabled={isLoggingOut}
              className={SECONDARY_BUTTON}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-5"
              >
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />

                <path d="m16 17 5-5-5-5" />

                <path d="M21 12H9" />
              </svg>

              {isLoggingOut ? "Cerrando sesión..." : "Cerrar sesión"}
            </button>
          </div>

          {logoutError && (
            <div
              role="alert"
              className="mt-5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700"
            >
              {logoutError}
            </div>
          )}
        </header>

        <div className="space-y-6">
          {/* Personal details */}

          <section
            aria-labelledby="account-details-heading"
            className={SECTION_CLASS}
          >
            <div className="flex items-center gap-3">
              <div
                aria-hidden="true"
                className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#FAF5F2] text-[#756B65]"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-6"
                >
                  <circle cx="12" cy="8" r="4" />

                  <path d="M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2" />
                </svg>
              </div>

              <div>
                <h2
                  id="account-details-heading"
                  className="text-xl font-medium text-[#3A3531]"
                >
                  Mis datos
                </h2>

                <p className="mt-1 text-sm text-[#756B65]">
                  Información de tu cuenta.
                </p>
              </div>
            </div>

            <dl className="mt-6 grid gap-6 border-t border-[#E8DDD6] pt-6 sm:grid-cols-2">
              <div>
                <dt className="text-sm text-[#756B65]">Nombre</dt>

                <dd className="mt-2 wrap-break-word font-medium text-[#3A3531]">
                  {customer.name || "No disponible"}
                </dd>
              </div>

              <div>
                <dt className="text-sm text-[#756B65]">Correo electrónico</dt>

                <dd className="mt-2 break-all font-medium text-[#3A3531]">
                  {customer.email}
                </dd>
              </div>
            </dl>
          </section>

          {/* Order history */}

          <section
            aria-labelledby="orders-heading"
            aria-busy={ordersStatus === "loading"}
            className={SECTION_CLASS}
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div
                  aria-hidden="true"
                  className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#FAF5F2] text-[#756B65]"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="size-6"
                  >
                    <rect x="3" y="5" width="18" height="16" rx="2" />

                    <path d="M3 9h18" />

                    <path d="M9 13h6" />
                  </svg>
                </div>

                <div>
                  <h2
                    id="orders-heading"
                    className="text-xl font-medium text-[#3A3531]"
                  >
                    Mis pedidos
                  </h2>

                  <p className="mt-1 text-sm text-[#756B65]">
                    Tus pedidos más recientes.
                  </p>
                </div>
              </div>

              {ordersStatus === "success" && (
                <span className="text-sm font-medium text-[#756B65]">
                  {orders.length} {orders.length === 1 ? "pedido" : "pedidos"}
                </span>
              )}
            </div>

            {/* Loading state */}

            {ordersStatus === "loading" && (
              <div role="status" className="mt-6 space-y-4">
                {[1, 2, 3].map((item) => (
                  <div
                    key={item}
                    className="h-32 animate-pulse rounded-xl bg-[#FAF5F2] motion-reduce:animate-none"
                  />
                ))}

                <span className="sr-only">Cargando tus pedidos...</span>
              </div>
            )}

            {/* Error state */}

            {ordersStatus === "error" && (
              <div
                role="alert"
                className="mt-6 rounded-xl border border-red-200 bg-red-50 p-5"
              >
                <p className="text-sm font-medium text-red-800">
                  No hemos podido cargar tus pedidos.
                </p>

                <button
                  type="button"
                  onClick={retryOrders}
                  disabled={isLoggingOut}
                  className="mt-4 inline-flex min-h-11 items-center justify-center rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-medium text-red-700 transition-colors hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-4 disabled:opacity-60"
                >
                  Volver a intentarlo
                </button>
              </div>
            )}

            {/* Empty state */}

            {ordersStatus === "success" && orders.length === 0 && (
              <div className="mt-6 rounded-2xl border border-dashed border-[#D8CCC4] bg-[#FAF5F2]/60 px-5 py-10 text-center">
                <div
                  aria-hidden="true"
                  className="mx-auto flex size-16 items-center justify-center rounded-full bg-[#E8DDD6] text-[#756B65]"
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
                    <path d="M5 8h14l2 13H3L5 8Z" />

                    <path d="M9 9V6a3 3 0 0 1 6 0v3" />
                  </svg>
                </div>

                <h3 className="mt-5 text-lg font-medium text-[#3A3531]">
                  Todavía no tienes pedidos
                </h3>

                <p className="mx-auto mt-3 max-w-md text-sm leading-7 text-[#756B65]">
                  Los pedidos asociados a tu cuenta aparecerán aquí. Descubre
                  nuestra colección y encuentra algo especial para tu hogar.
                </p>

                <Link to="/products" className={`${PRIMARY_BUTTON} mt-6`}>
                  Explorar productos
                </Link>
              </div>
            )}

            {/* Order cards */}

            {ordersStatus === "success" && orders.length > 0 && (
              <ul className="mt-6 space-y-4">
                {orders.map((order) => (
                  <CustomerOrderCard key={order.id} order={order} />
                ))}
              </ul>
            )}
          </section>

          {/* Customer support */}

          <section
            aria-labelledby="account-support-heading"
            className={SECTION_CLASS}
          >
            <div className="flex flex-wrap items-center justify-between gap-5">
              <div>
                <h2
                  id="account-support-heading"
                  className="text-xl font-medium text-[#3A3531]"
                >
                  Estamos aquí para ayudarte
                </h2>

                <p className="mt-2 text-sm leading-6 text-[#756B65]">
                  ¿Tienes alguna pregunta sobre tu cuenta o tus pedidos?
                </p>
              </div>

              <Link to="/contact" className={SECONDARY_BUTTON}>
                Contactar con nosotros
              </Link>
            </div>
          </section>
        </div>

        <p className="mt-10 text-center text-xs tracking-wide text-[#756B65]">
          Gracias por formar parte de SururHome.
        </p>
      </div>
    </main>
  );
}

export default MyAccountPage;
