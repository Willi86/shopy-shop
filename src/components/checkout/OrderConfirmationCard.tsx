import { useState } from "react";
import { Link } from "react-router";

import { formatMoney, STORE_CURRENCY } from "../../lib/commerce";

import type {
  OrderConfirmation,
  OrderFulfillmentStatus,
} from "../../services/orderConfirmationService";

// ============================================================
// 1. TYPES
// ============================================================

interface OrderConfirmationCardProps {
  order: OrderConfirmation;
}

type CopyStatus = "idle" | "copied" | "unavailable";

type IconName =
  | "check"
  | "package"
  | "truck"
  | "home"
  | "receipt"
  | "copy"
  | "arrow"
  | "close";

// ============================================================
// 2. CONFIGURATION
// ============================================================

const fulfillmentSteps = [
  {
    label: "Confirmado",
    icon: "check",
  },
  {
    label: "Preparación",
    icon: "package",
  },
  {
    label: "En camino",
    icon: "truck",
  },
  {
    label: "Entregado",
    icon: "home",
  },
] as const;

const fulfillmentPositions: Record<OrderFulfillmentStatus, number> = {
  unfulfilled: 0,
  processing: 1,
  packed: 1,
  shipped: 2,
  out_for_delivery: 2,
  delivered: 3,
};

const fulfillmentLabels: Record<OrderFulfillmentStatus, string> = {
  unfulfilled: "Pendiente de preparación",
  processing: "En preparación",
  packed: "Preparado para el envío",
  shipped: "Enviado",
  out_for_delivery: "En reparto",
  delivered: "Entregado",
};

const dateFormatter = new Intl.DateTimeFormat("es-ES", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Madrid",
});

// ============================================================
// 3. SHARED ICON COMPONENT
// ============================================================

function ConfirmationIcon({
  name,
  className = "size-5",
}: {
  name: IconName;
  className?: string;
}) {
  const paths = {
    check: <path d="m5 12 4 4L19 6" />,

    package: (
      <>
        <path d="m12 3 9 5-9 5-9-5 9-5Z" />
        <path d="M3 8v9l9 5 9-5V8" />
        <path d="M12 13v9M7.5 5.5l9 5" />
      </>
    ),

    truck: (
      <>
        <path d="M3 5h12v12H3z" />
        <path d="M15 9h4l3 4v4h-7" />
        <circle cx="7" cy="18" r="2" />
        <circle cx="18" cy="18" r="2" />
      </>
    ),

    home: (
      <>
        <path d="m3 10 9-7 9 7" />
        <path d="M5 9v12h14V9" />
        <path d="M9 21v-8h6v8" />
      </>
    ),

    receipt: (
      <>
        <rect x="4" y="3" width="16" height="18" rx="3" />
        <path d="M8 8h8M8 12h8M8 16h5" />
      </>
    ),

    copy: (
      <>
        <rect x="8" y="8" width="12" height="12" rx="2" />
        <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
      </>
    ),

    arrow: (
      <>
        <path d="M5 12h14" />
        <path d="m12 5 7 7-7 7" />
      </>
    ),

    close: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="m9 9 6 6m0-6-6 6" />
      </>
    ),
  };

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {paths[name]}
    </svg>
  );
}

// ============================================================
// 4. COPYABLE ORDER REFERENCE
// ============================================================

function OrderReference({ orderId }: { orderId: string }) {
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");

  async function copyReference() {
    try {
      if (!navigator.clipboard?.writeText) {
        setCopyStatus("unavailable");
        return;
      }

      await navigator.clipboard.writeText(orderId);

      setCopyStatus("copied");
    } catch {
      setCopyStatus("unavailable");
    }
  }

  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wider text-[#756B65]">
        Referencia del pedido
      </dt>

      <dd className="mt-2 flex items-center gap-3">
        <span className="min-w-0 flex-1 select-all break-all font-mono text-xs leading-6 text-[#3A3531] sm:text-sm">
          {orderId}
        </span>

        <button
          type="button"
          onClick={() => void copyReference()}
          aria-label="Copiar referencia del pedido"
          className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-[#E8DDD6] bg-white text-[#756B65] transition-colors hover:bg-[#F4ECE6] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3A3531]"
        >
          <ConfirmationIcon name={copyStatus === "copied" ? "check" : "copy"} />
        </button>
      </dd>

      <dd
        role="status"
        aria-live="polite"
        className="mt-1 text-xs leading-5 text-[#756B65]"
      >
        {copyStatus === "copied" && "Referencia copiada."}

        {copyStatus === "unavailable" &&
          "Selecciona la referencia para copiarla."}
      </dd>
    </div>
  );
}

// ============================================================
// 5. FULFILLMENT PROGRESS
// ============================================================

function FulfillmentProgress({ status }: { status: OrderFulfillmentStatus }) {
  const currentPosition = fulfillmentPositions[status];

  return (
    <section
      aria-labelledby="fulfillment-heading"
      className="rounded-2xl border border-[#E8DDD6] bg-white p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2
          id="fulfillment-heading"
          className="text-base font-semibold text-[#3A3531]"
        >
          Estado de tu pedido
        </h2>

        <span className="rounded-full bg-[#E4EBE2] px-3 py-1.5 text-xs font-medium text-[#42604A]">
          {fulfillmentLabels[status]}
        </span>
      </div>

      <ol aria-label="Progreso del pedido" className="mt-7 grid grid-cols-4">
        {fulfillmentSteps.map((step, index) => {
          const reached = index <= currentPosition;

          const current = index === currentPosition;

          return (
            <li
              key={step.label}
              aria-current={current ? "step" : undefined}
              className="relative flex min-w-0 flex-col items-center"
            >
              {index > 0 && (
                <div
                  aria-hidden="true"
                  className={`absolute right-1/2 top-5 h-0.5 w-full ${
                    reached ? "bg-[#8DA48D]" : "bg-[#E8DDD6]"
                  }`}
                />
              )}

              <div
                className={`relative z-10 flex size-10 items-center justify-center rounded-full border ${
                  reached
                    ? "border-[#C7D6C5] bg-[#E4EBE2] text-[#42604A]"
                    : "border-[#E8DDD6] bg-[#FAF5F2] text-[#756B65]"
                } ${current ? "ring-4 ring-[#E4EBE2]/60" : ""}`}
              >
                <ConfirmationIcon name={step.icon} className="size-5" />
              </div>

              <span
                className={`mt-3 px-0.5 text-center text-[10px] leading-4 sm:text-xs ${
                  current ? "font-semibold text-[#3A3531]" : "text-[#756B65]"
                }`}
              >
                {step.label}
              </span>

              <span className="sr-only">
                {current
                  ? "Estado actual"
                  : reached
                    ? "Completado"
                    : "Pendiente"}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// ============================================================
// 6. CONFIRMATION CONTENT
// ============================================================

function getConfirmationContent(order: OrderConfirmation) {
  if (order.paymentStatus === "refunded") {
    return {
      title: "Tu pedido ha sido reembolsado",
      description: "Se ha reembolsado el importe de tu pedido.",
      paymentLabel: "Reembolsado",
      icon: "receipt" as const,
    };
  }

  if (order.orderStatus === "cancelled") {
    return {
      title: "Tu pedido ha sido cancelado",
      description:
        "Si tienes alguna pregunta sobre tu pedido o tu pago, estamos aquí para ayudarte.",
      paymentLabel:
        order.paymentStatus === "paid" ? "Confirmado" : "Reembolso parcial",
      icon: "close" as const,
    };
  }

  if (order.paymentStatus === "partially_refunded") {
    return {
      title: "Tu pedido",
      description:
        "Se ha realizado un reembolso parcial del importe de tu pedido.",
      paymentLabel: "Reembolso parcial",
      icon: "receipt" as const,
    };
  }

  return {
    title: "¡Gracias por tu pedido!",
    description: "Tu pago está confirmado. Gracias por elegir SururHome.",
    paymentLabel: "Confirmado",
    icon: "check" as const,
  };
}

// ============================================================
// 7. MAIN ORDER CONFIRMATION CARD
// ============================================================

export default function OrderConfirmationCard({
  order,
}: OrderConfirmationCardProps) {
  const content = getConfirmationContent(order);

  const isPaid = order.paymentStatus === "paid";

  const isCancelled = order.orderStatus === "cancelled";

  const isRefunded = order.paymentStatus === "refunded";

  const showSuccess = isPaid && !isCancelled;

  const showFulfillment = !isCancelled && !isRefunded;

  const paymentDate = new Date(order.paidAt);

  const formattedDate = Number.isFinite(paymentDate.getTime())
    ? dateFormatter.format(paymentDate)
    : null;

  return (
    <main className="min-h-[75vh] bg-[#FAF5F2] px-4 py-10 sm:px-6 sm:py-16">
      <section
        aria-labelledby="confirmation-heading"
        className="mx-auto w-full max-w-2xl"
      >
        {/* Brand and confirmation header */}

        <header className="px-2 text-center">
          <p className="text-xs font-medium tracking-[0.3em] text-[#756B65]">
            SURURHOME
          </p>

          <div
            className={`mx-auto mt-8 flex size-20 items-center justify-center rounded-full ${
              showSuccess
                ? "bg-[#E0E9DE] text-[#42604A]"
                : "bg-[#EDE2D9] text-[#756B65]"
            }`}
          >
            <ConfirmationIcon name={content.icon} className="size-10" />
          </div>

          <h1
            id="confirmation-heading"
            className="mt-6 text-3xl font-medium tracking-tight text-[#3A3531] sm:text-4xl"
          >
            {content.title}
          </h1>

          <p className="mx-auto mt-4 max-w-md text-sm leading-7 text-[#756B65] sm:text-base">
            {content.description}
          </p>
        </header>

        {/* Verified order information */}

        <section
          aria-labelledby="order-summary-heading"
          className="mt-9 rounded-2xl border border-[#E8DDD6] bg-white p-5 shadow-sm sm:p-7"
        >
          <h2
            id="order-summary-heading"
            className="text-lg font-semibold text-[#3A3531]"
          >
            Resumen de tu pedido
          </h2>

          <dl className="mt-6">
            <OrderReference orderId={order.orderId} />

            {formattedDate && (
              <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[#E8DDD6] pt-5">
                <dt className="text-sm text-[#756B65]">Fecha del pago</dt>

                <dd className="text-sm font-medium text-[#3A3531]">
                  <time dateTime={order.paidAt}>{formattedDate}</time>
                </dd>
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <dt className="text-sm text-[#756B65]">Estado del pago</dt>

              <dd
                className={`rounded-full px-3 py-1.5 text-xs font-medium ${
                  isPaid
                    ? "bg-[#E4EBE2] text-[#42604A]"
                    : "bg-[#F4ECE6] text-[#756B65]"
                }`}
              >
                {content.paymentLabel}
              </dd>
            </div>

            {isCancelled && (
              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <dt className="text-sm text-[#756B65]">Estado del pedido</dt>

                <dd className="text-sm font-medium text-[#756B65]">
                  Cancelado
                </dd>
              </div>
            )}

            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[#E8DDD6] pt-6">
              <dt className="text-sm font-medium text-[#3A3531]">
                {isPaid ? "Total del pedido" : "Importe original"}
              </dt>

              <dd className="text-2xl font-semibold tracking-tight tabular-nums text-[#3A3531]">
                {formatMoney(order.amount, STORE_CURRENCY)}
              </dd>
            </div>
          </dl>
        </section>

        {/* Actual fulfillment progress */}

        {showFulfillment && (
          <div className="mt-4">
            <FulfillmentProgress status={order.fulfillmentStatus} />
          </div>
        )}

        {/* Customer actions */}

        <div className="mt-7">
          <Link
            to="/products"
            className="flex min-h-13 w-full items-center justify-center gap-3 rounded-xl bg-[#3A3531] px-6 py-4 text-sm font-semibold text-white transition-colors hover:bg-[#514943] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
          >
            Seguir comprando
            <ConfirmationIcon name="arrow" className="size-4" />
          </Link>

          <div className="mt-5 text-center">
            <Link
              to="/contact"
              className="rounded-sm text-sm text-[#756B65] underline decoration-[#CDB5B1] underline-offset-4 hover:text-[#3A3531] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
            >
              ¿Necesitas ayuda con tu pedido?
            </Link>
          </div>
        </div>

        <footer className="mt-9 border-t border-[#E8DDD6] pt-6 text-center">
          <p className="text-xs leading-6 tracking-wide text-[#756B65]">
            Gracias por confiar en SururHome.
          </p>
        </footer>
      </section>
    </main>
  );
}
