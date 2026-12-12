import { useEffect, useState } from "react";
import { Link } from "react-router";

import { useToast } from "../components/ui/useToast";
import { useAuth } from "../features/auth/useAuth";

import {
  formatMoney,
  isMoney,
  toMinorUnits,
  fromMinorUnits,
  STORE_LOCALE,
  type Currency,
} from "../lib/commerce";

import {
  getAdminOrders,
  type AdminOrder,
  type FulfillmentStatus,
  type OrderStatus,
  type PaymentStatus,
  type ReturnStatus,
} from "../services/adminOrderService";

import {
  getOrderHistory,
  type OrderHistoryEntry,
  type OrderHistoryField,
} from "../services/orderHistoryService";

import { updateOrderManagement } from "../services/orderManagementService";

// ============================================================
// TYPES
// ============================================================

type OrderDraft = {
  orderStatus: OrderStatus;
  fulfillmentStatus: FulfillmentStatus;
  returnStatus: ReturnStatus;

  carrier: string;
  trackingNumber: string;

  adminNote: string;
  historyNote: string;
};

type StatusOption<T extends string> = {
  value: T;
  label: string;
};

// ============================================================
// STATUS LABELS
// ============================================================

const orderStatusOptions: StatusOption<OrderStatus>[] = [
  { value: "active", label: "Activo" },
  { value: "completed", label: "Completado" },
  { value: "cancelled", label: "Cancelado" },
];

const paymentStatusOptions: StatusOption<PaymentStatus>[] = [
  { value: "pending", label: "Pendiente de pago" },
  { value: "paid", label: "Pagado" },
  { value: "failed", label: "Pago fallido" },
  {
    value: "partially_refunded",
    label: "Reembolso parcial",
  },
  { value: "refunded", label: "Reembolsado" },
];

const fulfillmentStatusOptions: StatusOption<FulfillmentStatus>[] = [
  { value: "unfulfilled", label: "Sin preparar" },
  { value: "processing", label: "En preparación" },
  { value: "packed", label: "Empaquetado" },
  { value: "shipped", label: "Enviado" },
  { value: "out_for_delivery", label: "En reparto" },
  { value: "delivered", label: "Entregado" },
];

const returnStatusOptions: StatusOption<ReturnStatus>[] = [
  { value: "none", label: "Sin devolución" },
  { value: "requested", label: "Solicitada" },
  { value: "approved", label: "Aprobada" },
  { value: "rejected", label: "Rechazada" },
  { value: "in_transit", label: "En tránsito" },
  { value: "received", label: "Recibida" },
  { value: "damaged", label: "Producto dañado" },
  { value: "refunded", label: "Reembolsada" },
  {
    value: "replacement_requested",
    label: "Sustitución solicitada",
  },
  {
    value: "replacement_sent",
    label: "Sustitución enviada",
  },
];

const historyFieldLabels: Record<OrderHistoryField, string> = {
  order_status: "Estado del pedido",
  payment_status: "Estado del pago",
  fulfillment_status: "Preparación y envío",
  return_status: "Devolución",
  carrier: "Transportista",
  tracking_number: "Número de seguimiento",
  refund_amount: "Importe reembolsado",
  admin_note: "Nota interna",
};

// ============================================================
// SHARED STYLES
// ============================================================

const inputClassName =
  "w-full rounded-xl border border-stone-300 bg-white px-4 py-3 text-sm text-stone-900 outline-none transition focus:border-stone-700 focus:ring-2 focus:ring-stone-700/10 disabled:cursor-not-allowed disabled:bg-stone-100 disabled:text-stone-500";

const secondaryButtonClassName =
  "inline-flex items-center justify-center rounded-xl border border-stone-300 bg-white px-4 py-2.5 text-sm font-semibold text-stone-700 transition hover:bg-stone-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-stone-700 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

const primaryButtonClassName =
  "inline-flex items-center justify-center rounded-xl bg-stone-900 px-5 py-3 text-sm font-semibold text-white transition hover:bg-stone-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-stone-700 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

const labelClassName = "mb-2 block text-sm font-semibold text-stone-700";

// ============================================================
// FORMATTING
// ============================================================

const DATE_FORMATTER = new Intl.DateTimeFormat(STORE_LOCALE, {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Madrid",
});

function formatDate(value: string | null): string {
  if (!value) {
    return "—";
  }

  const date = new Date(value);

  if (!Number.isFinite(date.getTime())) {
    return "—";
  }

  return DATE_FORMATTER.format(date);
}

function getStatusLabel<T extends string>(
  options: readonly StatusOption<T>[],
  value: string,
): string {
  return options.find((option) => option.value === value)?.label ?? value;
}

function formatLineTotal(
  price: number,
  quantity: number,
  currency: Currency,
): string {
  try {
    const minorUnits = toMinorUnits(price) * quantity;

    return formatMoney(fromMinorUnits(minorUnits), currency);
  } catch {
    return "Importe no válido";
  }
}

function formatHistoryValue(
  field: OrderHistoryField,
  value: string | null,
  currency: Currency,
): string {
  if (value === null || value === "") {
    return "—";
  }

  switch (field) {
    case "order_status":
      return getStatusLabel(orderStatusOptions, value);

    case "payment_status":
      return getStatusLabel(paymentStatusOptions, value);

    case "fulfillment_status":
      return getStatusLabel(fulfillmentStatusOptions, value);

    case "return_status":
      return getStatusLabel(returnStatusOptions, value);

    case "refund_amount": {
      const amount = Number(value);

      return isMoney(amount) ? formatMoney(amount, currency) : value;
    }

    default:
      return value;
  }
}

// ============================================================
// ORDER DRAFTS
// ============================================================

function createDraft(order: AdminOrder): OrderDraft {
  return {
    orderStatus: order.orderStatus,

    fulfillmentStatus: order.fulfillmentStatus,

    returnStatus: order.returnStatus,

    carrier: order.carrier ?? "",

    trackingNumber: order.trackingNumber ?? "",

    adminNote: order.adminNote ?? "",

    historyNote: "",
  };
}

function createDraftMap(orders: AdminOrder[]): Record<string, OrderDraft> {
  return Object.fromEntries(
    orders.map((order) => [order.id, createDraft(order)]),
  );
}

function isPaidOrder(order: AdminOrder): boolean {
  return (
    order.paymentStatus === "paid" ||
    order.paymentStatus === "partially_refunded"
  );
}

function hasDraftChanges(order: AdminOrder, draft: OrderDraft): boolean {
  return (
    draft.orderStatus !== order.orderStatus ||
    draft.fulfillmentStatus !== order.fulfillmentStatus ||
    draft.returnStatus !== order.returnStatus ||
    draft.carrier.trim() !== (order.carrier ?? "") ||
    draft.trackingNumber.trim() !== (order.trackingNumber ?? "") ||
    draft.adminNote.trim() !== (order.adminNote ?? "")
  );
}

// ============================================================
// STATUS CARD
// ============================================================

function StatusCard({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: string;
  tone?: "neutral" | "success" | "warning" | "info";
}) {
  const tones = {
    neutral: "bg-stone-100 text-stone-800",
    success: "bg-emerald-50 text-emerald-900",
    warning: "bg-amber-50 text-amber-900",
    info: "bg-sky-50 text-sky-900",
  };

  return (
    <div className={`rounded-xl px-3 py-3 ${tones[tone]}`}>
      <p className="text-[11px] font-semibold uppercase tracking-wide opacity-70">
        {label}
      </p>

      <p className="mt-1 text-sm font-semibold">{value}</p>
    </div>
  );
}

// ============================================================
// MAIN PAGE
// ============================================================

function AdminPage() {
  const { githubAdmin, isAdmin } = useAuth();

  const { showToast } = useToast();

  const [orders, setOrders] = useState<AdminOrder[]>([]);

  const [drafts, setDrafts] = useState<Record<string, OrderDraft>>({});

  const [isLoading, setIsLoading] = useState(true);

  const [error, setError] = useState<string | null>(null);

  const [reloadVersion, setReloadVersion] = useState(0);

  const [savingOrderId, setSavingOrderId] = useState<string | null>(null);

  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);

  const [historyOrderId, setHistoryOrderId] = useState<string | null>(null);

  const [historyByOrder, setHistoryByOrder] = useState<
    Record<string, OrderHistoryEntry[]>
  >({});

  const [historyLoadingOrderId, setHistoryLoadingOrderId] = useState<
    string | null
  >(null);

  // ==========================================================
  // LOAD ORDERS
  // ==========================================================

  useEffect(() => {
    const controller = new AbortController();

    getAdminOrders(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) {
          return;
        }

        setOrders(data);
        setDrafts(createDraftMap(data));
        setError(null);
      })
      .catch((requestError: unknown) => {
        if (controller.signal.aborted) {
          return;
        }

        setError(
          requestError instanceof Error
            ? requestError.message
            : "No se han podido cargar los pedidos.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [reloadVersion]);

  function refreshOrders() {
    setError(null);
    setIsLoading(true);
    setEditingOrderId(null);
    setHistoryOrderId(null);
    setHistoryByOrder({});

    setReloadVersion((current) => current + 1);
  }

  async function reloadOrders() {
    const data = await getAdminOrders();

    setOrders(data);
    setDrafts(createDraftMap(data));
  }

  async function reloadOrderHistory(orderId: string) {
    const history = await getOrderHistory(orderId);

    setHistoryByOrder((current) => ({
      ...current,
      [orderId]: history,
    }));
  }

  // ==========================================================
  // EDITOR
  // ==========================================================

  function updateDraft<Key extends keyof OrderDraft>(
    orderId: string,
    key: Key,
    value: OrderDraft[Key],
  ) {
    setDrafts((current) => {
      const draft = current[orderId];

      if (!draft) {
        return current;
      }

      return {
        ...current,

        [orderId]: {
          ...draft,
          [key]: value,
        },
      };
    });
  }

  function resetOrderDraft(order: AdminOrder) {
    setDrafts((current) => ({
      ...current,
      [order.id]: createDraft(order),
    }));
  }

  function toggleOrderEditor(order: AdminOrder) {
    if (savingOrderId !== null) {
      return;
    }

    resetOrderDraft(order);

    setEditingOrderId(editingOrderId === order.id ? null : order.id);
  }

  // ==========================================================
  // HISTORY
  // ==========================================================

  async function toggleOrderHistory(orderId: string) {
    if (historyLoadingOrderId !== null) {
      return;
    }

    if (historyOrderId === orderId) {
      setHistoryOrderId(null);
      return;
    }

    setHistoryOrderId(orderId);
    setHistoryLoadingOrderId(orderId);

    try {
      await reloadOrderHistory(orderId);
    } catch (requestError) {
      setHistoryOrderId(null);

      showToast({
        title: "No se ha podido cargar el historial",

        description:
          requestError instanceof Error
            ? requestError.message
            : "Ha ocurrido un error inesperado.",

        variant: "error",
      });
    } finally {
      setHistoryLoadingOrderId(null);
    }
  }

  // ==========================================================
  // SAVE ORDER
  // ==========================================================

  async function handleSaveOrder(order: AdminOrder) {
    const draft = drafts[order.id];

    if (!draft || savingOrderId !== null || !hasDraftChanges(order, draft)) {
      return;
    }

    let mutationConfirmed = false;

    try {
      setSavingOrderId(order.id);

      await updateOrderManagement({
        orderId: order.id,

        currentOrder: order,

        orderStatus: draft.orderStatus,

        // Payment information is read-only.
        paymentStatus: order.paymentStatus,

        fulfillmentStatus: draft.fulfillmentStatus,

        returnStatus: draft.returnStatus,

        carrier: draft.carrier.trim() || null,

        trackingNumber: draft.trackingNumber.trim() || null,

        // Refund information is read-only.
        refundAmount: order.refundAmount,

        adminNote: draft.adminNote.trim() || null,

        note: draft.historyNote.trim() || undefined,
      });

      mutationConfirmed = true;

      setEditingOrderId(null);

      await reloadOrders();

      if (historyOrderId === order.id) {
        await reloadOrderHistory(order.id);
      }

      showToast({
        title: "Pedido actualizado",

        description: "Los cambios se han guardado correctamente.",

        variant: "success",
      });
    } catch (requestError) {
      if (mutationConfirmed) {
        setError(
          "El pedido se ha guardado, pero no se ha podido actualizar la información. Recarga los pedidos.",
        );

        showToast({
          title: "Pedido guardado",

          description:
            "Recarga la página para consultar su estado actualizado.",

          variant: "success",
        });

        return;
      }

      showToast({
        title: "No se ha podido actualizar el pedido",

        description:
          requestError instanceof Error
            ? requestError.message
            : "Comprueba el estado del pedido antes de volver a intentarlo.",

        variant: "error",

        duration: 6000,
      });
    } finally {
      setSavingOrderId(null);
    }
  }

  // ==========================================================
  // DASHBOARD COUNTS
  // ==========================================================

  const activeOrders = orders.filter(
    (order) => order.orderStatus === "active",
  ).length;

  const pendingPayments = orders.filter(
    (order) =>
      order.orderStatus === "active" && order.paymentStatus === "pending",
  ).length;

  const preparingOrders = orders.filter(
    (order) =>
      order.orderStatus === "active" &&
      isPaidOrder(order) &&
      (order.fulfillmentStatus === "unfulfilled" ||
        order.fulfillmentStatus === "processing" ||
        order.fulfillmentStatus === "packed"),
  ).length;

  const completedOrders = orders.filter(
    (order) => order.orderStatus === "completed",
  ).length;

  // ==========================================================
  // RENDER
  // ==========================================================

  return (
    <main className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:py-12">
      {/* PAGE HEADER */}

      <header className="flex flex-col gap-6 border-b border-stone-200 pb-8 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-stone-500">
            SururHome · Administración
          </p>

          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-stone-900 sm:text-4xl">
            Pedidos
          </h1>

          <p className="mt-3 text-sm text-stone-600">
            Gestiona los pedidos, envíos y devoluciones.
          </p>

          <p className="mt-2 break-all text-xs text-stone-500">
            {githubAdmin?.login ? `Sesión: ${githubAdmin.login}` : "Sesión de administrador"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Link to="/admin/products" className={secondaryButtonClassName}>
            Gestionar productos
          </Link>

          <button
            type="button"
            onClick={refreshOrders}
            disabled={
              isLoading ||
              savingOrderId !== null ||
              historyLoadingOrderId !== null
            }
            className={secondaryButtonClassName}
          >
            Actualizar
          </button>

          {isAdmin && (
            <span className="rounded-full bg-stone-100 px-3 py-1.5 text-xs font-semibold text-stone-700">
              Administrador
            </span>
          )}
        </div>
      </header>

      {/* SUMMARY */}

      {!isLoading && !error && (
        <section
          aria-label="Resumen de pedidos"
          className="mt-8 grid grid-cols-2 gap-3 lg:grid-cols-4"
        >
          {[
            {
              label: "Activos",
              value: activeOrders,
            },
            {
              label: "Pendientes de pago",
              value: pendingPayments,
            },
            {
              label: "Por preparar o enviar",
              value: preparingOrders,
            },
            {
              label: "Completados",
              value: completedOrders,
            },
          ].map((stat) => (
            <div
              key={stat.label}
              className="rounded-2xl border border-stone-200 bg-white p-5"
            >
              <p className="text-xs font-medium text-stone-500 sm:text-sm">
                {stat.label}
              </p>

              <p className="mt-2 text-3xl font-semibold tabular-nums text-stone-900">
                {stat.value}
              </p>
            </div>
          ))}
        </section>
      )}

      {/* LOADING */}

      {isLoading && (
        <section
          aria-busy="true"
          aria-label="Cargando pedidos"
          className="mt-8 space-y-4"
        >
          {Array.from({
            length: 3,
          }).map((_, index) => (
            <div
              key={index}
              className="h-72 animate-pulse rounded-3xl bg-stone-100 motion-reduce:animate-none"
            />
          ))}
        </section>
      )}

      {/* ERROR */}

      {error && (
        <section
          role="alert"
          className="mt-8 rounded-2xl border border-red-200 bg-red-50 p-5"
        >
          <h2 className="font-semibold text-red-900">
            No se han podido cargar los pedidos
          </h2>

          <p className="mt-2 text-sm text-red-700">{error}</p>

          <button
            type="button"
            onClick={refreshOrders}
            disabled={isLoading}
            className={`mt-4 ${secondaryButtonClassName}`}
          >
            Volver a intentar
          </button>
        </section>
      )}

      {/* EMPTY STATE */}

      {!isLoading && !error && orders.length === 0 && (
        <section className="mt-8 rounded-3xl border border-stone-200 bg-white px-6 py-16 text-center">
          <div
            aria-hidden="true"
            className="mx-auto flex size-16 items-center justify-center rounded-2xl bg-stone-100 text-stone-500"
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
              <path d="m3 7 9-4 9 4-9 4-9-4Z" />
              <path d="M3 7v10l9 4 9-4V7" />
              <path d="M12 11v10" />
            </svg>
          </div>

          <h2 className="mt-5 text-xl font-semibold text-stone-900">
            Todavía no hay pedidos
          </h2>

          <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-stone-500">
            Los nuevos pedidos de SururHome aparecerán aquí automáticamente.
          </p>

          <Link
            to="/admin/products"
            className={`mt-6 ${primaryButtonClassName}`}
          >
            Gestionar catálogo
          </Link>
        </section>
      )}

      {/* ORDERS */}

      {!isLoading && !error && orders.length > 0 && (
        <section className="mt-8 space-y-5">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-semibold text-stone-900">
              Todos los pedidos
            </h2>

            <span className="text-sm text-stone-500">
              {orders.length} pedidos
            </span>
          </div>

          {orders.map((order) => {
            const draft = drafts[order.id];

            if (!draft) {
              return null;
            }

            const isSaving = savingOrderId === order.id;

            const isEditing = editingOrderId === order.id;

            const isHistoryOpen = historyOrderId === order.id;

            const isHistoryLoading = historyLoadingOrderId === order.id;

            const isCancelled = order.orderStatus === "cancelled";

            const isPaid = isPaidOrder(order);

            const orderHistory = historyByOrder[order.id] ?? [];

            const shippingFieldsRequired =
              draft.fulfillmentStatus === "shipped" ||
              draft.fulfillmentStatus === "out_for_delivery";

            const hasChanges = hasDraftChanges(order, draft);

            const canSave =
              hasChanges &&
              savingOrderId === null &&
              (!shippingFieldsRequired ||
                (draft.carrier.trim() !== "" &&
                  draft.trackingNumber.trim() !== ""));

            return (
              <article
                key={order.id}
                className="overflow-hidden rounded-3xl border border-stone-200 bg-white shadow-sm"
              >
                <div className="p-5 sm:p-6">
                  {/* ORDER HEADER */}

                  <div className="flex flex-col gap-5 xl:flex-row xl:items-start xl:justify-between">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wide text-stone-500">
                        Pedido
                      </p>

                      <p className="mt-1 break-all font-mono text-sm font-semibold text-stone-900">
                        {order.id}
                      </p>

                      <p className="mt-2 text-xs text-stone-500">
                        Creado el {formatDate(order.createdAt)}
                      </p>
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <StatusCard
                        label="Pedido"
                        value={getStatusLabel(
                          orderStatusOptions,
                          order.orderStatus,
                        )}
                      />

                      <StatusCard
                        label="Pago"
                        value={getStatusLabel(
                          paymentStatusOptions,
                          order.paymentStatus,
                        )}
                        tone={isPaid ? "success" : "warning"}
                      />

                      <StatusCard
                        label="Envío"
                        value={getStatusLabel(
                          fulfillmentStatusOptions,
                          order.fulfillmentStatus,
                        )}
                        tone="info"
                      />

                      <StatusCard
                        label="Devolución"
                        value={getStatusLabel(
                          returnStatusOptions,
                          order.returnStatus,
                        )}
                      />
                    </div>
                  </div>

                  {/* CUSTOMER AND ITEMS */}

                  <div className="mt-6 grid gap-6 border-t border-stone-200 pt-6 md:grid-cols-2">
                    <section>
                      <h3 className="font-semibold text-stone-900">Cliente</h3>

                      <p className="mt-3 text-sm font-medium text-stone-800">
                        {order.customerName}
                      </p>

                      <p className="mt-1 break-all text-sm text-stone-500">
                        {order.customerEmail}
                      </p>

                      <address className="mt-3 text-sm not-italic leading-6 text-stone-600">
                        {order.customerAddress}
                        <br />
                        {order.postalCode} {order.city}
                        <br />
                        España
                      </address>
                    </section>

                    <section>
                      <h3 className="font-semibold text-stone-900">
                        Productos
                      </h3>

                      <div className="mt-3 space-y-3">
                        {order.items.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-start justify-between gap-4 text-sm"
                          >
                            <div>
                              <p className="text-stone-800">
                                {item.productName}
                              </p>

                              <p className="mt-1 text-xs text-stone-500">
                                {item.quantity} ×{" "}
                                {formatMoney(item.price, order.currency)}
                              </p>
                            </div>

                            <span className="shrink-0 font-semibold tabular-nums text-stone-900">
                              {formatLineTotal(
                                item.price,
                                item.quantity,
                                order.currency,
                              )}
                            </span>
                          </div>
                        ))}
                      </div>

                      <div className="mt-4 space-y-3 border-t border-stone-200 pt-4">
                        <div className="flex justify-between gap-3 text-sm">
                          <span className="text-stone-500">
                            Gastos de envío
                          </span>

                          <span className="font-medium tabular-nums text-stone-800">
                            {order.shippingPrice === null
                              ? "No disponible"
                              : order.shippingPrice === 0
                                ? "Gratis"
                                : formatMoney(
                                    order.shippingPrice,
                                    order.currency,
                                  )}
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-3">
                          <span className="font-semibold text-stone-900">
                            Total
                          </span>

                          <span className="text-xl font-semibold tabular-nums text-stone-900">
                            {formatMoney(order.totalPrice, order.currency)}
                          </span>
                        </div>

                        {order.refundAmount !== null &&
                          order.refundAmount > 0 && (
                            <div className="flex justify-between gap-3 text-sm">
                              <span className="text-stone-500">
                                Reembolsado
                              </span>

                              <span className="font-medium tabular-nums text-stone-700">
                                {formatMoney(
                                  order.refundAmount,
                                  order.currency,
                                )}
                              </span>
                            </div>
                          )}
                      </div>
                    </section>
                  </div>

                  {/* SHIPPING INFORMATION */}

                  <section className="mt-6 rounded-2xl bg-stone-50 p-4">
                    <h3 className="text-sm font-semibold text-stone-900">
                      Información de envío
                    </h3>

                    <dl className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
                      <div>
                        <dt className="text-xs text-stone-500">Método</dt>

                        <dd className="mt-1 text-sm font-medium text-stone-800">
                          {order.shippingMethod === "home"
                            ? "A domicilio"
                            : "No disponible"}
                        </dd>
                      </div>

                      <div>
                        <dt className="text-xs text-stone-500">
                          Transportista
                        </dt>

                        <dd className="mt-1 text-sm font-medium text-stone-800">
                          {order.carrier ?? "Sin asignar"}
                        </dd>
                      </div>

                      <div>
                        <dt className="text-xs text-stone-500">Seguimiento</dt>

                        <dd className="mt-1 break-all text-sm font-medium text-stone-800">
                          {order.trackingNumber ?? "Pendiente"}
                        </dd>
                      </div>

                      <div>
                        <dt className="text-xs text-stone-500">
                          Entrega estimada
                        </dt>

                        <dd className="mt-1 text-sm font-medium text-stone-800">
                          {order.estimatedDeliveryDate
                            ? formatDate(order.estimatedDeliveryDate)
                            : "Pendiente"}
                        </dd>
                      </div>
                    </dl>
                  </section>

                  {/* ORDER ACTIONS */}

                  <div className="mt-6 flex flex-col gap-4 border-t border-stone-200 pt-5 sm:flex-row sm:items-center sm:justify-between">
                    <p className="text-xs text-stone-500">
                      Actualizado el {formatDate(order.updatedAt)}
                    </p>

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        aria-expanded={isHistoryOpen}
                        disabled={historyLoadingOrderId !== null}
                        onClick={() => void toggleOrderHistory(order.id)}
                        className={secondaryButtonClassName}
                      >
                        {isHistoryOpen ? "Ocultar historial" : "Ver historial"}
                      </button>

                      <button
                        type="button"
                        aria-expanded={isEditing}
                        disabled={savingOrderId !== null}
                        onClick={() => toggleOrderEditor(order)}
                        className={primaryButtonClassName}
                      >
                        {isEditing ? "Cerrar edición" : "Gestionar pedido"}
                      </button>
                    </div>
                  </div>
                </div>

                {/* ORDER HISTORY */}

                {isHistoryOpen && (
                  <section className="border-t border-stone-200 px-5 py-6 sm:px-6">
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-wide text-stone-500">
                          Registro de actividad
                        </p>

                        <h3 className="mt-1 text-xl font-semibold text-stone-900">
                          Historial del pedido
                        </h3>
                      </div>

                      {!isHistoryLoading && (
                        <span className="text-xs text-stone-500">
                          {orderHistory.length} cambios
                        </span>
                      )}
                    </div>

                    {isHistoryLoading ? (
                      <div aria-busy="true" className="mt-5 space-y-3">
                        {Array.from({
                          length: 3,
                        }).map((_, index) => (
                          <div
                            key={index}
                            className="h-20 animate-pulse rounded-2xl bg-stone-100 motion-reduce:animate-none"
                          />
                        ))}
                      </div>
                    ) : orderHistory.length === 0 ? (
                      <p className="mt-5 rounded-xl bg-stone-50 p-5 text-sm text-stone-500">
                        Todavía no hay cambios registrados para este pedido.
                      </p>
                    ) : (
                      <div className="mt-5 space-y-3">
                        {orderHistory.map((entry) => (
                          <article
                            key={entry.id}
                            className="rounded-2xl border border-stone-200 bg-stone-50 p-4"
                          >
                            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                              <div className="min-w-0">
                                <p className="text-sm font-semibold text-stone-900">
                                  {historyFieldLabels[entry.fieldName]}
                                </p>

                                <div className="mt-2 flex flex-wrap items-center gap-2 wrap-break-word text-sm">
                                  <span className="max-w-full whitespace-pre-wrap rounded-lg bg-white px-3 py-1.5 text-stone-500">
                                    {formatHistoryValue(
                                      entry.fieldName,
                                      entry.oldValue,
                                      order.currency,
                                    )}
                                  </span>

                                  <span
                                    aria-hidden="true"
                                    className="text-stone-400"
                                  >
                                    →
                                  </span>

                                  <span className="max-w-full whitespace-pre-wrap rounded-lg bg-stone-900 px-3 py-1.5 text-white">
                                    {formatHistoryValue(
                                      entry.fieldName,
                                      entry.newValue,
                                      order.currency,
                                    )}
                                  </span>
                                </div>
                              </div>

                              <time
                                dateTime={entry.createdAt}
                                className="shrink-0 text-xs text-stone-500"
                              >
                                {formatDate(entry.createdAt)}
                              </time>
                            </div>

                            {entry.note && (
                              <div className="mt-3 border-t border-stone-200 pt-3">
                                <p className="text-xs font-semibold text-stone-500">
                                  Comentario
                                </p>

                                <p className="mt-1 whitespace-pre-wrap wrap-break-word text-sm leading-6 text-stone-700">
                                  {entry.note}
                                </p>
                              </div>
                            )}

                            {(entry.githubAdminId || entry.changedBy) && (
                              <p className="mt-3 break-all text-xs text-stone-500">
                                Administrador:{" "}
                                {entry.githubAdminId ?? entry.changedBy}
                              </p>
                            )}
                          </article>
                        ))}
                      </div>
                    )}
                  </section>
                )}

                {/* ORDER EDITOR */}

                {isEditing && (
                  <section className="border-t border-stone-200 bg-stone-50 p-5 sm:p-6">
                    <div>
                      <h3 className="text-xl font-semibold text-stone-900">
                        Gestionar pedido
                      </h3>

                      <p className="mt-2 text-sm text-stone-500">
                        Actualiza la preparación, el envío y las notas del
                        pedido.
                      </p>
                    </div>

                    {/* PAYMENT PROTECTION */}

                    <div className="mt-5 rounded-2xl border border-stone-200 bg-white p-4">
                      <p className="text-sm font-semibold text-stone-900">
                        Información de pago
                      </p>

                      <div className="mt-3 grid gap-4 sm:grid-cols-3">
                        <div>
                          <p className="text-xs text-stone-500">Estado</p>

                          <p className="mt-1 text-sm font-semibold text-stone-800">
                            {getStatusLabel(
                              paymentStatusOptions,
                              order.paymentStatus,
                            )}
                          </p>
                        </div>

                        <div>
                          <p className="text-xs text-stone-500">
                            Importe del pedido
                          </p>

                          <p className="mt-1 text-sm font-semibold tabular-nums text-stone-800">
                            {formatMoney(order.totalPrice, order.currency)}
                          </p>
                        </div>

                        <div>
                          <p className="text-xs text-stone-500">
                            Importe reembolsado
                          </p>

                          <p className="mt-1 text-sm font-semibold tabular-nums text-stone-800">
                            {formatMoney(
                              order.refundAmount ?? 0,
                              order.currency,
                            )}
                          </p>
                        </div>
                      </div>

                      <p className="mt-4 border-t border-stone-100 pt-3 text-xs leading-5 text-stone-500">
                        Los pagos y reembolsos se gestionan mediante Stripe.
                        Estos datos no pueden modificarse manualmente.
                      </p>
                    </div>

                    {isCancelled && (
                      <p
                        role="status"
                        className="mt-4 rounded-xl border border-stone-200 bg-white p-4 text-sm text-stone-600"
                      >
                        Este pedido está cancelado. No se puede reabrir ni
                        preparar.
                      </p>
                    )}

                    {/* STATUS FIELDS */}

                    <div className="mt-6 grid gap-5 md:grid-cols-3">
                      <div>
                        <label
                          htmlFor={`order-status-${order.id}`}
                          className={labelClassName}
                        >
                          Estado del pedido
                        </label>

                        <select
                          id={`order-status-${order.id}`}
                          value={draft.orderStatus}
                          disabled={isSaving || isCancelled}
                          onChange={(event) => {
                            const option = orderStatusOptions.find(
                              (item) => item.value === event.target.value,
                            );

                            if (option) {
                              updateDraft(
                                order.id,
                                "orderStatus",
                                option.value,
                              );
                            }
                          }}
                          className={inputClassName}
                        >
                          {orderStatusOptions.map((option) => (
                            <option
                              key={option.value}
                              value={option.value}
                              disabled={
                                (option.value === "cancelled" &&
                                  !isCancelled) ||
                                (option.value === "completed" &&
                                  (!isPaid ||
                                    draft.fulfillmentStatus !== "delivered"))
                              }
                            >
                              {option.label}
                            </option>
                          ))}
                        </select>

                        <p className="mt-2 text-xs text-stone-500">
                          La cancelación requiere un proceso específico.
                        </p>
                      </div>

                      <div>
                        <label
                          htmlFor={`fulfillment-${order.id}`}
                          className={labelClassName}
                        >
                          Preparación y envío
                        </label>

                        <select
                          id={`fulfillment-${order.id}`}
                          value={draft.fulfillmentStatus}
                          disabled={isSaving || isCancelled}
                          onChange={(event) => {
                            const option = fulfillmentStatusOptions.find(
                              (item) => item.value === event.target.value,
                            );

                            if (option) {
                              updateDraft(
                                order.id,
                                "fulfillmentStatus",
                                option.value,
                              );
                            }
                          }}
                          className={inputClassName}
                        >
                          {fulfillmentStatusOptions.map((option) => (
                            <option
                              key={option.value}
                              value={option.value}
                              disabled={
                                !isPaid &&
                                option.value !== "unfulfilled" &&
                                option.value !== order.fulfillmentStatus
                              }
                            >
                              {option.label}
                            </option>
                          ))}
                        </select>

                        {!isPaid && (
                          <p className="mt-2 text-xs text-stone-500">
                            El pago debe estar confirmado antes de preparar el
                            pedido.
                          </p>
                        )}
                      </div>

                      <div>
                        <label
                          htmlFor={`return-${order.id}`}
                          className={labelClassName}
                        >
                          Devolución
                        </label>

                        <select
                          id={`return-${order.id}`}
                          value={draft.returnStatus}
                          disabled={isSaving}
                          onChange={(event) => {
                            const option = returnStatusOptions.find(
                              (item) => item.value === event.target.value,
                            );

                            if (option) {
                              updateDraft(
                                order.id,
                                "returnStatus",
                                option.value,
                              );
                            }
                          }}
                          className={inputClassName}
                        >
                          {returnStatusOptions.map((option) => (
                            <option
                              key={option.value}
                              value={option.value}
                              disabled={
                                option.value === "refunded" &&
                                order.paymentStatus !== "refunded" &&
                                order.paymentStatus !== "partially_refunded"
                              }
                            >
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* SHIPPING FIELDS */}

                    <div className="mt-6 grid gap-5 md:grid-cols-2">
                      <div>
                        <label
                          htmlFor={`carrier-${order.id}`}
                          className={labelClassName}
                        >
                          Transportista
                          {shippingFieldsRequired ? " *" : ""}
                        </label>

                        <input
                          id={`carrier-${order.id}`}
                          type="text"
                          value={draft.carrier}
                          maxLength={100}
                          disabled={isSaving}
                          required={shippingFieldsRequired}
                          onChange={(event) =>
                            updateDraft(order.id, "carrier", event.target.value)
                          }
                          placeholder="Correos, SEUR, GLS, DHL..."
                          className={inputClassName}
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={`tracking-${order.id}`}
                          className={labelClassName}
                        >
                          Número de seguimiento
                          {shippingFieldsRequired ? " *" : ""}
                        </label>

                        <input
                          id={`tracking-${order.id}`}
                          type="text"
                          value={draft.trackingNumber}
                          maxLength={100}
                          disabled={isSaving}
                          required={shippingFieldsRequired}
                          onChange={(event) =>
                            updateDraft(
                              order.id,
                              "trackingNumber",
                              event.target.value,
                            )
                          }
                          placeholder="Número de seguimiento"
                          className={inputClassName}
                        />
                      </div>
                    </div>

                    {/* NOTES */}

                    <div className="mt-6 grid gap-5 md:grid-cols-2">
                      <div>
                        <label
                          htmlFor={`admin-note-${order.id}`}
                          className={labelClassName}
                        >
                          Nota interna
                        </label>

                        <textarea
                          id={`admin-note-${order.id}`}
                          rows={4}
                          maxLength={5000}
                          value={draft.adminNote}
                          disabled={isSaving}
                          onChange={(event) =>
                            updateDraft(
                              order.id,
                              "adminNote",
                              event.target.value,
                            )
                          }
                          placeholder="Información interna sobre el pedido..."
                          className={`${inputClassName} resize-y`}
                        />

                        <p className="mt-1 text-right text-xs text-stone-500">
                          {draft.adminNote.length}
                          /5000
                        </p>
                      </div>

                      <div>
                        <label
                          htmlFor={`history-note-${order.id}`}
                          className={labelClassName}
                        >
                          Motivo del cambio
                        </label>

                        <textarea
                          id={`history-note-${order.id}`}
                          rows={4}
                          maxLength={2000}
                          value={draft.historyNote}
                          disabled={isSaving}
                          onChange={(event) =>
                            updateDraft(
                              order.id,
                              "historyNote",
                              event.target.value,
                            )
                          }
                          placeholder="Describe el motivo de la actualización..."
                          className={`${inputClassName} resize-y`}
                        />

                        <p className="mt-2 text-xs text-stone-500">
                          Se guardará junto con los cambios en el historial del
                          pedido.
                        </p>
                      </div>
                    </div>

                    {/* ORDER TIMELINE */}

                    <section className="mt-6 rounded-2xl border border-stone-200 bg-white p-4">
                      <h4 className="text-sm font-semibold text-stone-900">
                        Fechas del pedido
                      </h4>

                      <dl className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
                        {[
                          {
                            label: "Pagado",
                            value: order.paidAt,
                          },
                          {
                            label: "Empaquetado",
                            value: order.packedAt,
                          },
                          {
                            label: "Enviado",
                            value: order.shippedAt,
                          },
                          {
                            label: "Entregado",
                            value: order.deliveredAt,
                          },
                          {
                            label: "Cancelado",
                            value: order.cancelledAt,
                          },
                          {
                            label: "Devolución solicitada",
                            value: order.returnRequestedAt,
                          },
                          {
                            label: "Devolución recibida",
                            value: order.returnedAt,
                          },
                        ].map((event) => (
                          <div key={event.label}>
                            <dt className="text-xs font-medium text-stone-500">
                              {event.label}
                            </dt>

                            <dd className="mt-1 text-sm text-stone-800">
                              {formatDate(event.value)}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </section>

                    {/* SAVE ACTIONS */}

                    <div className="mt-6 flex flex-col gap-4 border-t border-stone-200 pt-5 sm:flex-row sm:items-center sm:justify-between">
                      <p aria-live="polite" className="text-xs text-stone-500">
                        {isSaving
                          ? "Guardando cambios..."
                          : hasChanges
                            ? "Tienes cambios sin guardar."
                            : "No hay cambios pendientes."}
                      </p>

                      <div className="flex flex-col-reverse gap-3 sm:flex-row">
                        <button
                          type="button"
                          disabled={isSaving || !hasChanges}
                          onClick={() => resetOrderDraft(order)}
                          className={secondaryButtonClassName}
                        >
                          Restablecer
                        </button>

                        <button
                          type="button"
                          disabled={!canSave}
                          onClick={() => void handleSaveOrder(order)}
                          className={primaryButtonClassName}
                        >
                          {isSaving ? "Guardando..." : "Guardar cambios"}
                        </button>
                      </div>
                    </div>
                  </section>
                )}
              </article>
            );
          })}
        </section>
      )}
    </main>
  );
}

export default AdminPage;
