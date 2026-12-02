import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { Link } from "react-router";

import { useToast } from "../components/ui/useToast";
import { useAuth } from "../features/auth/useAuth";

import {
  addAdminSupportReply,
  getAdminSupportTickets,
  getSupportTicketMessages,
  retryAdminSupportReply,
  updateSupportTicket,
  type AdminSupportTicket,
  type SupportTicketMessage,
  type SupportTicketPriority,
  type SupportTicketStatus,
} from "../services/adminSupportService";

// ============================================================
// TYPES
// ============================================================

type TicketDraft = {
  status: SupportTicketStatus;
  priority: SupportTicketPriority;
};

type StatusFilter = "all" | SupportTicketStatus;

type PriorityFilter = "all" | SupportTicketPriority;

type ActiveOperation = "save" | "send" | "retry" | null;

// ============================================================
// CONFIGURATION
// ============================================================

const STATUS_LABELS: Record<SupportTicketStatus, string> = {
  new: "Nueva",
  open: "Abierta",
  waiting_for_customer: "Esperando al cliente",
  resolved: "Resuelta",
  closed: "Cerrada",
};

const PRIORITY_LABELS: Record<SupportTicketPriority, string> = {
  low: "Baja",
  normal: "Normal",
  high: "Alta",
  urgent: "Urgente",
};

const STATUS_STYLES: Record<SupportTicketStatus, string> = {
  new: "bg-[#F2D3C9] text-[#75483D]",
  open: "bg-[#EED4BB] text-[#765238]",
  waiting_for_customer: "bg-[#CBD5D6] text-[#40575B]",
  resolved: "bg-[#C7D0C5] text-[#40543E]",
  closed: "bg-stone-100 text-stone-600",
};

const PRIORITY_STYLES: Record<SupportTicketPriority, string> = {
  low: "bg-stone-100 text-stone-600",
  normal: "bg-[#FAF5F2] text-[#746A65]",
  high: "bg-amber-100 text-amber-800",
  urgent: "bg-red-100 text-red-800",
};

const STATUS_OPTIONS = Object.entries(STATUS_LABELS) as [
  SupportTicketStatus,
  string,
][];

const PRIORITY_OPTIONS = Object.entries(PRIORITY_LABELS) as [
  SupportTicketPriority,
  string,
][];

const REPLY_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

const INPUT_CLASS =
  "w-full rounded-xl border border-[#E5DDD8] bg-white " +
  "px-3.5 py-3 text-sm text-[#3A3531] outline-none " +
  "transition focus:border-[#9C827D] focus:ring-2 " +
  "focus:ring-[#CDB5B1]/30 disabled:opacity-60";

const PRIMARY_BUTTON =
  "inline-flex min-h-11 items-center justify-center gap-2 " +
  "rounded-xl bg-[#3A3531] px-5 py-3 text-sm font-semibold " +
  "text-white transition hover:bg-[#514843] " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[#3A3531] " +
  "disabled:cursor-not-allowed disabled:opacity-40";

const SECONDARY_BUTTON =
  "inline-flex min-h-11 items-center justify-center gap-2 " +
  "rounded-xl border border-[#E5DDD8] bg-white px-4 py-2.5 " +
  "text-sm font-medium text-[#3A3531] transition " +
  "hover:bg-[#FAF5F2] focus-visible:outline-2 " +
  "focus-visible:outline-[#9C827D] " +
  "disabled:cursor-not-allowed disabled:opacity-40";

// ============================================================
// HELPERS
// ============================================================

function formatDate(value: string | null): string {
  if (!value) {
    return "—";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "—";
  }

  return new Intl.DateTimeFormat("es-ES", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Madrid",
  }).format(date);
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Se ha producido un error inesperado.";
}

function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function createTicketDraft(ticket: AdminSupportTicket): TicketDraft {
  return {
    status: ticket.status,
    priority: ticket.priority,
  };
}

function getInitials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part.charAt(0).toUpperCase())
      .join("") || "C"
  );
}

function canRetryMessage(
  message: SupportTicketMessage,
  adminId: string | undefined,
): boolean {
  const createdAt = Date.parse(message.createdAt);

  return (
    message.senderType === "admin" &&
    Boolean(adminId) &&
    message.githubAdminId === adminId &&
    Boolean(message.replyRequestId) &&
    Number.isFinite(createdAt) &&
    Date.now() - createdAt < REPLY_RETRY_WINDOW_MS &&
    (message.emailDeliveryStatus === "pending" ||
      message.emailDeliveryStatus === "failed")
  );
}

// ============================================================
// SMALL UI COMPONENTS
// ============================================================

function StatusBadge({ status }: { status: SupportTicketStatus }) {
  return (
    <span
      className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${STATUS_STYLES[status]}`}
    >
      {STATUS_LABELS[status]}
    </span>
  );
}

function PriorityBadge({ priority }: { priority: SupportTicketPriority }) {
  return (
    <span
      className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${PRIORITY_STYLES[priority]}`}
    >
      {PRIORITY_LABELS[priority]}
    </span>
  );
}

function Spinner() {
  return (
    <span
      aria-hidden="true"
      className="inline-block size-4 animate-spin rounded-full border-2 border-current border-r-transparent"
    />
  );
}

function DeliveryIndicator({ message }: { message: SupportTicketMessage }) {
  if (message.senderType !== "admin") {
    return null;
  }

  switch (message.emailDeliveryStatus) {
    case "sent":
      return (
        <span
          title="Correo aceptado por el proveedor de email"
          className="text-xs font-medium text-emerald-800"
        >
          ✓ Enviado
        </span>
      );

    case "pending":
      return (
        <span className="text-xs font-medium text-amber-800">
          Envío pendiente
        </span>
      );

    case "failed":
      return (
        <span className="text-xs font-medium text-red-700">
          Envío no confirmado
        </span>
      );

    default:
      return (
        <span className="text-xs text-stone-500">Envío sin verificar</span>
      );
  }
}

function EmptyConversation() {
  return (
    <div className="flex min-h-96 flex-col items-center justify-center px-6 py-16 text-center">
      <div className="flex size-20 items-center justify-center rounded-full bg-[#FAF5F2] text-[#9C827D]">
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          className="size-9"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z"
          />
        </svg>
      </div>

      <h2 className="mt-5 font-serif text-2xl text-[#3A3531]">
        Cada conversación importa
      </h2>

      <p className="mt-3 max-w-xs text-sm leading-6 text-[#746A65]">
        Selecciona una consulta de la bandeja de entrada para ver los mensajes y
        responder al cliente.
      </p>
    </div>
  );
}

// ============================================================
// PAGE
// ============================================================

function AdminSupportPage() {
  const { githubAdmin } = useAuth();

  const { showToast } = useToast();

  const [tickets, setTickets] = useState<AdminSupportTicket[]>([]);

  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);

  const [messages, setMessages] = useState<SupportTicketMessage[]>([]);

  const [draft, setDraft] = useState<TicketDraft | null>(null);

  const [reply, setReply] = useState("");

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>("all");

  const [searchQuery, setSearchQuery] = useState("");

  const [isLoading, setIsLoading] = useState(true);

  const [isLoadingMessages, setIsLoadingMessages] = useState(false);

  const [activeOperation, setActiveOperation] = useState<ActiveOperation>(null);

  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(
    null,
  );

  const [error, setError] = useState<string | null>(null);

  const [conversationError, setConversationError] = useState<string | null>(
    null,
  );

  const [showMobileConversation, setShowMobileConversation] = useState(false);

  const [ticketRefreshVersion, setTicketRefreshVersion] = useState(0);

  const [messageRefreshVersion, setMessageRefreshVersion] = useState(0);

  const operationLock = useRef(false);

  const conversationEndRef = useRef<HTMLDivElement | null>(null);

  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);

  const selectedTicket =
    tickets.find((ticket) => ticket.id === selectedTicketId) ?? null;

  const isBusy = activeOperation !== null;

  const hasUnsavedChanges = Boolean(
    selectedTicket &&
    draft &&
    (draft.status !== selectedTicket.status ||
      draft.priority !== selectedTicket.priority),
  );

  // ==========================================================
  // FILTERS AND STATISTICS
  // ==========================================================

  const filteredTickets = useMemo(() => {
    const query = normalizeSearch(searchQuery);

    return tickets.filter((ticket) => {
      if (statusFilter !== "all" && ticket.status !== statusFilter) {
        return false;
      }

      if (priorityFilter !== "all" && ticket.priority !== priorityFilter) {
        return false;
      }

      if (!query) {
        return true;
      }

      const searchableValue = normalizeSearch(
        [
          String(ticket.ticketNumber),
          ticket.customerName,
          ticket.customerEmail,
          ticket.subject,
          ticket.orderId ?? "",
        ].join(" "),
      );

      return searchableValue.includes(query);
    });
  }, [tickets, searchQuery, statusFilter, priorityFilter]);

  const counts = useMemo(
    () => ({
      all: tickets.length,

      new: tickets.filter((ticket) => ticket.status === "new").length,

      open: tickets.filter((ticket) => ticket.status === "open").length,

      waiting: tickets.filter(
        (ticket) => ticket.status === "waiting_for_customer",
      ).length,

      resolved: tickets.filter((ticket) => ticket.status === "resolved").length,

      urgent: tickets.filter(
        (ticket) =>
          ticket.priority === "urgent" &&
          ticket.status !== "closed" &&
          ticket.status !== "resolved",
      ).length,
    }),
    [tickets],
  );

  // ==========================================================
  // LOAD TICKETS
  // ==========================================================

  useEffect(() => {
    const controller = new AbortController();

    getAdminSupportTickets(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) {
          return;
        }

        setTickets(data);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (!controller.signal.aborted) {
          setError(getErrorMessage(loadError));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => controller.abort();
  }, [ticketRefreshVersion]);

  // ==========================================================
  // LOAD CONVERSATION
  // ==========================================================

  useEffect(() => {
    if (!selectedTicketId) {
      return;
    }

    const controller = new AbortController();

    getSupportTicketMessages(selectedTicketId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) {
          return;
        }

        setMessages(data);
        setConversationError(null);
      })
      .catch((loadError: unknown) => {
        if (!controller.signal.aborted) {
          setConversationError(getErrorMessage(loadError));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingMessages(false);
        }
      });

    return () => controller.abort();
  }, [selectedTicketId, messageRefreshVersion]);

  // ==========================================================
  // SCROLL TO LATEST MESSAGE
  // ==========================================================

  useEffect(() => {
    if (!isLoadingMessages && messages.length > 0) {
      conversationEndRef.current?.scrollIntoView({
        block: "nearest",
        behavior: "instant",
      });
    }
  }, [messages.length, isLoadingMessages, showMobileConversation]);

  // ==========================================================
  // REFRESH
  // ==========================================================

  const refreshTickets = useCallback(() => {
    setIsLoading(true);
    setError(null);

    setTicketRefreshVersion((version) => version + 1);
  }, []);

  const refreshConversation = useCallback(() => {
    setIsLoadingMessages(true);
    setConversationError(null);

    setMessageRefreshVersion((version) => version + 1);
  }, []);

  function refreshWorkspace() {
    if (isBusy || operationLock.current) {
      return;
    }

    refreshTickets();

    if (selectedTicketId) {
      refreshConversation();
    }
  }

  // ==========================================================
  // SELECT TICKET
  // ==========================================================

  function selectTicket(ticket: AdminSupportTicket) {
    if (isBusy || operationLock.current) {
      return;
    }

    if (ticket.id === selectedTicketId) {
      setShowMobileConversation(true);
      return;
    }

    if (reply.trim() || hasUnsavedChanges) {
      const confirmed = window.confirm(
        "Tienes cambios sin guardar. ¿Quieres abrir otra consulta?",
      );

      if (!confirmed) {
        return;
      }
    }

    setSelectedTicketId(ticket.id);
    setDraft(createTicketDraft(ticket));
    setMessages([]);
    setReply("");
    setConversationError(null);
    setIsLoadingMessages(true);
    setShowMobileConversation(true);
  }

  // ==========================================================
  // SAVE TICKET
  // ==========================================================

  async function handleSaveTicket() {
    if (
      !selectedTicket ||
      !draft ||
      !hasUnsavedChanges ||
      operationLock.current
    ) {
      return;
    }

    operationLock.current = true;

    setActiveOperation("save");

    try {
      await updateSupportTicket({
        ticketId: selectedTicket.id,
        status: draft.status,
        priority: draft.priority,
      });

      // Reflect the confirmed mutation immediately.

      setTickets((current) =>
        current.map((ticket) =>
          ticket.id === selectedTicket.id
            ? {
                ...ticket,
                status: draft.status,
                priority: draft.priority,
              }
            : ticket,
        ),
      );

      refreshTickets();

      showToast({
        title: "Consulta actualizada",
        description: `Se han guardado los cambios de la consulta #${selectedTicket.ticketNumber}.`,
        variant: "success",
      });
    } catch (saveError) {
      showToast({
        title: "No se han guardado los cambios",
        description: getErrorMessage(saveError),
        variant: "error",
      });
    } finally {
      operationLock.current = false;
      setActiveOperation(null);
    }
  }

  // ==========================================================
  // SEND REPLY
  // ==========================================================

  async function handleSendReply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (
      !selectedTicket ||
      selectedTicket.status === "closed" ||
      isLoadingMessages ||
      conversationError ||
      operationLock.current
    ) {
      return;
    }

    const message = reply.trim();

    if (message.length < 1 || message.length > 5000) {
      return;
    }

    // Existing unconfirmed messages must use their
    // original request identifiers.

    const existingUnconfirmedReply = messages.find(
      (item) =>
        item.senderType === "admin" &&
        item.message === message &&
        (item.emailDeliveryStatus === "pending" ||
          item.emailDeliveryStatus === "failed"),
    );

    if (existingUnconfirmedReply) {
      showToast({
        title: "Ya existe una respuesta pendiente",
        description:
          "Utiliza la opción de reintento de la conversación para evitar duplicados.",
        variant: "error",
      });

      return;
    }

    operationLock.current = true;

    setActiveOperation("send");

    try {
      await addAdminSupportReply(selectedTicket.id, message);

      setReply("");

      showToast({
        title: "Respuesta enviada",
        description: "El proveedor de correo ha aceptado tu respuesta.",
        variant: "success",
      });
    } catch (sendError) {
      showToast({
        title: "Envío no confirmado",
        description: getErrorMessage(sendError),
        variant: "error",
      });

      // Preserve the draft and its request identifier.
    } finally {
      // Refresh even after failure because the reply
      // may already have been saved by the backend.

      refreshConversation();
      refreshTickets();

      operationLock.current = false;
      setActiveOperation(null);
    }
  }

  // ==========================================================
  // RETRY SAVED REPLY
  // ==========================================================

  async function handleRetryReply(message: SupportTicketMessage) {
    if (
      operationLock.current ||
      selectedTicket?.status === "closed" ||
      !canRetryMessage(message, githubAdmin?.id)
    ) {
      return;
    }

    operationLock.current = true;

    setActiveOperation("retry");

    setRetryingMessageId(message.id);

    try {
      await retryAdminSupportReply(message);

      setReply((current) =>
        current.trim() === message.message ? "" : current,
      );

      showToast({
        title: "Respuesta enviada",
        description: "Se ha confirmado el envío de la respuesta pendiente.",
        variant: "success",
      });
    } catch (retryError) {
      showToast({
        title: "No se ha confirmado el envío",
        description: getErrorMessage(retryError),
        variant: "error",
      });
    } finally {
      refreshConversation();
      refreshTickets();

      operationLock.current = false;
      setActiveOperation(null);
      setRetryingMessageId(null);
    }
  }

  // ==========================================================
  // STATISTIC CARDS
  // ==========================================================

  const statistics: {
    label: string;
    count: number;
    filter: StatusFilter;
    color: string;
  }[] = [
    {
      label: "Todas",
      count: counts.all,
      filter: "all",
      color: "bg-white",
    },
    {
      label: "Nuevas",
      count: counts.new,
      filter: "new",
      color: "bg-[#F2D3C9]",
    },
    {
      label: "Abiertas",
      count: counts.open,
      filter: "open",
      color: "bg-[#EED4BB]",
    },
    {
      label: "En espera",
      count: counts.waiting,
      filter: "waiting_for_customer",
      color: "bg-[#CBD5D6]",
    },
    {
      label: "Resueltas",
      count: counts.resolved,
      filter: "resolved",
      color: "bg-[#C7D0C5]",
    },
  ];

  // ==========================================================
  // RENDER
  // ==========================================================

  return (
    <main className="min-h-screen flex-1 bg-[#FAF5F2] text-[#3A3531]">
      <div className="mx-auto max-w-[1600px] px-4 py-8 sm:px-6 lg:px-10 lg:py-12">
        {/* PAGE HEADER */}

        <header className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.24em] text-[#746A65]">
              SururHome / Administración
            </p>

            <h1 className="mt-3 font-serif text-4xl tracking-tight sm:text-5xl">
              Atención al cliente
            </h1>

            <p className="mt-3 max-w-xl text-sm leading-6 text-[#746A65]">
              Gestiona las consultas y ofrece una atención cercana, personal y
              de confianza.
            </p>

            {githubAdmin && (
              <div className="mt-4 flex flex-wrap items-center gap-2 text-xs">
                <span className="size-2 rounded-full bg-emerald-600" />

                <span className="font-medium">@{githubAdmin.login}</span>

                <span className="text-[#746A65]">
                  · Sesión segura de administrador
                </span>
              </div>
            )}
          </div>

          <nav aria-label="Administración" className="flex flex-wrap gap-2">
            <Link to="/admin" className={SECONDARY_BUTTON}>
              Pedidos
            </Link>

            <Link to="/admin/products" className={SECONDARY_BUTTON}>
              Productos
            </Link>

            <button
              type="button"
              onClick={refreshWorkspace}
              disabled={isBusy || isLoading || isLoadingMessages}
              className={SECONDARY_BUTTON}
            >
              {isLoading ? (
                <Spinner />
              ) : (
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  className="size-4"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"
                  />
                </svg>
              )}
              Actualizar
            </button>
          </nav>
        </header>

        {/* STATISTICS */}

        <section
          aria-label="Resumen de consultas"
          className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5"
        >
          {statistics.map((statistic) => (
            <button
              key={statistic.filter}
              type="button"
              aria-pressed={statusFilter === statistic.filter}
              onClick={() => {
                setStatusFilter(statistic.filter);
                setPriorityFilter("all");
              }}
              className={`rounded-2xl border p-5 text-left transition hover:-translate-y-0.5 motion-reduce:transform-none ${
                statistic.color
              } ${
                statusFilter === statistic.filter
                  ? "border-[#9C827D] ring-2 ring-[#CDB5B1]/50"
                  : "border-transparent"
              }`}
            >
              <p className="text-sm font-medium text-[#615650]">
                {statistic.label}
              </p>

              <p className="mt-2 text-3xl font-semibold tabular-nums">
                {isLoading && tickets.length === 0 ? "—" : statistic.count}
              </p>
            </button>
          ))}
        </section>

        {/* URGENT TICKETS */}

        {counts.urgent > 0 && (
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
            <p className="text-sm text-red-800">
              Hay {counts.urgent} consultas urgentes que necesitan atención.
            </p>

            <button
              type="button"
              onClick={() => {
                setStatusFilter("all");
                setPriorityFilter("urgent");
                setShowMobileConversation(false);
              }}
              className="text-sm font-semibold text-red-800 underline underline-offset-4"
            >
              Ver urgentes
            </button>
          </div>
        )}

        {/* WORKSPACE */}

        <div className="mt-8 grid min-w-0 items-start gap-5 lg:grid-cols-[340px_minmax(0,1fr)] xl:grid-cols-[380px_minmax(0,1fr)]">
          {/* INBOX */}

          <aside
            className={`min-w-0 overflow-hidden rounded-3xl border border-[#E5DDD8] bg-white ${
              showMobileConversation ? "hidden lg:block" : "block"
            }`}
          >
            <div className="border-b border-[#EDE5E0] p-5">
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-serif text-2xl">Bandeja de entrada</h2>

                <span className="rounded-full bg-[#FAF5F2] px-3 py-1 text-xs font-semibold tabular-nums">
                  {filteredTickets.length}
                </span>
              </div>

              <div className="relative mt-5">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  className="pointer-events-none absolute left-3.5 top-3.5 size-4 text-[#9C827D]"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path strokeLinecap="round" d="m20 20-4-4" />
                </svg>

                <label htmlFor="support-search" className="sr-only">
                  Buscar consultas
                </label>

                <input
                  id="support-search"
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Buscar consultas..."
                  className={`${INPUT_CLASS} pl-10`}
                />
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="status-filter" className="sr-only">
                    Filtrar por estado
                  </label>

                  <select
                    id="status-filter"
                    value={statusFilter}
                    onChange={(event) =>
                      setStatusFilter(event.target.value as StatusFilter)
                    }
                    className={INPUT_CLASS}
                  >
                    <option value="all">Todos los estados</option>

                    {STATUS_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="priority-filter" className="sr-only">
                    Filtrar por prioridad
                  </label>

                  <select
                    id="priority-filter"
                    value={priorityFilter}
                    onChange={(event) =>
                      setPriorityFilter(event.target.value as PriorityFilter)
                    }
                    className={INPUT_CLASS}
                  >
                    <option value="all">Prioridad</option>

                    {PRIORITY_OPTIONS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {/* INBOX ERROR */}

            {error && (
              <div
                role="alert"
                className="m-4 rounded-xl border border-red-200 bg-red-50 p-4"
              >
                <p className="text-sm text-red-800">{error}</p>

                <button
                  type="button"
                  onClick={refreshTickets}
                  disabled={isLoading || isBusy}
                  className="mt-3 text-sm font-semibold text-red-800 underline"
                >
                  Volver a intentar
                </button>
              </div>
            )}

            {/* INBOX LOADING */}

            {isLoading && tickets.length === 0 && (
              <div
                role="status"
                aria-label="Cargando consultas"
                className="space-y-3 p-4"
              >
                {Array.from({ length: 5 }).map((_, index) => (
                  <div
                    key={index}
                    className="h-28 animate-pulse rounded-2xl bg-[#FAF5F2]"
                  />
                ))}
              </div>
            )}

            {/* EMPTY INBOX */}

            {!isLoading && !error && filteredTickets.length === 0 && (
              <div className="px-6 py-14 text-center">
                <p className="font-serif text-xl">No hay consultas</p>

                <p className="mt-2 text-sm leading-6 text-[#746A65]">
                  {tickets.length === 0
                    ? "Las nuevas consultas aparecerán aquí."
                    : "No hay resultados para los filtros seleccionados."}
                </p>

                {tickets.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery("");
                      setStatusFilter("all");
                      setPriorityFilter("all");
                    }}
                    className={`${SECONDARY_BUTTON} mt-5`}
                  >
                    Limpiar filtros
                  </button>
                )}
              </div>
            )}

            {/* TICKET LIST */}

            <div className="max-h-[720px] overflow-y-auto p-2">
              {filteredTickets.map((ticket) => {
                const isSelected = selectedTicketId === ticket.id;

                return (
                  <button
                    key={ticket.id}
                    type="button"
                    aria-pressed={isSelected}
                    disabled={isBusy}
                    onClick={() => selectTicket(ticket)}
                    className={`mb-1 w-full rounded-2xl border p-4 text-left transition disabled:opacity-60 ${
                      isSelected
                        ? "border-[#CDB5B1] bg-[#FAF5F2]"
                        : "border-transparent hover:bg-[#FAF5F2]"
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#EED4BB] text-sm font-semibold text-[#765238]">
                        {getInitials(ticket.customerName)}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="truncate text-sm font-semibold">
                            {ticket.customerName}
                          </p>

                          <span className="shrink-0 text-xs text-[#746A65]">
                            #{ticket.ticketNumber}
                          </span>
                        </div>

                        <p className="mt-1 truncate text-sm">
                          {ticket.subject}
                        </p>

                        <p className="mt-1 truncate text-xs text-[#746A65]">
                          {ticket.customerEmail}
                        </p>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-1.5">
                      <StatusBadge status={ticket.status} />

                      <PriorityBadge priority={ticket.priority} />
                    </div>

                    <p className="mt-3 text-xs text-[#746A65]">
                      {formatDate(ticket.updatedAt)}
                    </p>
                  </button>
                );
              })}
            </div>
          </aside>

          {/* CONVERSATION PANEL */}

          <section
            aria-label="Conversación de soporte"
            className={`min-w-0 overflow-hidden rounded-3xl border border-[#E5DDD8] bg-white ${
              showMobileConversation ? "block" : "hidden lg:block"
            }`}
          >
            {!selectedTicket || !draft ? (
              <EmptyConversation />
            ) : (
              <>
                {/* CONVERSATION HEADER */}

                <header className="border-b border-[#EDE5E0] p-5 sm:p-7">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setShowMobileConversation(false)}
                    className={`${SECONDARY_BUTTON} mb-5 lg:hidden`}
                  >
                    ← Bandeja de entrada
                  </button>

                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#746A65]">
                        Consulta #{selectedTicket.ticketNumber}
                      </p>

                      <h2 className="mt-2 break-words font-serif text-3xl">
                        {selectedTicket.subject}
                      </h2>

                      <div className="mt-4 flex flex-wrap gap-2">
                        <StatusBadge status={selectedTicket.status} />

                        <PriorityBadge priority={selectedTicket.priority} />
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={refreshConversation}
                      disabled={isBusy || isLoadingMessages}
                      className={SECONDARY_BUTTON}
                    >
                      {isLoadingMessages && <Spinner />}
                      Actualizar mensajes
                    </button>
                  </div>

                  {/* CUSTOMER DETAILS */}

                  <div className="mt-6 flex items-start gap-3 rounded-2xl bg-[#FAF5F2] p-4">
                    <div className="flex size-12 shrink-0 items-center justify-center rounded-full bg-[#CDB5B1] font-semibold">
                      {getInitials(selectedTicket.customerName)}
                    </div>

                    <div className="min-w-0">
                      <p className="font-semibold">
                        {selectedTicket.customerName}
                      </p>

                      <p className="mt-1 break-all text-sm text-[#746A65]">
                        {selectedTicket.customerEmail}
                      </p>

                      {selectedTicket.orderId && (
                        <p className="mt-2 break-all text-xs text-[#746A65]">
                          Pedido: {selectedTicket.orderId}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* TICKET MANAGEMENT */}

                  <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-[1fr_1fr_auto] xl:items-end">
                    <div>
                      <label
                        htmlFor="ticket-status"
                        className="mb-2 block text-xs font-semibold text-[#746A65]"
                      >
                        Estado
                      </label>

                      <select
                        id="ticket-status"
                        value={draft.status}
                        disabled={isBusy}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            status: event.target.value as SupportTicketStatus,
                          })
                        }
                        className={INPUT_CLASS}
                      >
                        {STATUS_OPTIONS.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="ticket-priority"
                        className="mb-2 block text-xs font-semibold text-[#746A65]"
                      >
                        Prioridad
                      </label>

                      <select
                        id="ticket-priority"
                        value={draft.priority}
                        disabled={isBusy}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            priority: event.target
                              .value as SupportTicketPriority,
                          })
                        }
                        className={INPUT_CLASS}
                      >
                        {PRIORITY_OPTIONS.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <button
                      type="button"
                      disabled={isBusy || isLoading || !hasUnsavedChanges}
                      onClick={() => void handleSaveTicket()}
                      className={SECONDARY_BUTTON}
                    >
                      {activeOperation === "save" && <Spinner />}
                      Guardar cambios
                    </button>
                  </div>
                </header>

                {/* CONVERSATION MESSAGES */}

                <div className="bg-[#FCFAF8]">
                  <div className="flex items-center justify-between border-b border-[#EDE5E0] px-5 py-4 sm:px-7">
                    <h3 className="text-sm font-semibold">Conversación</h3>

                    <span className="text-xs text-[#746A65]">
                      {messages.length} mensajes
                    </span>
                  </div>

                  <div
                    aria-busy={isLoadingMessages}
                    className="min-h-72 max-h-[560px] space-y-5 overflow-y-auto p-4 sm:p-7"
                  >
                    {conversationError && (
                      <div
                        role="alert"
                        className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"
                      >
                        <p>{conversationError}</p>

                        <button
                          type="button"
                          onClick={refreshConversation}
                          disabled={isLoadingMessages}
                          className="mt-3 font-semibold underline"
                        >
                          Volver a intentar
                        </button>
                      </div>
                    )}

                    {isLoadingMessages && messages.length === 0 && (
                      <div
                        role="status"
                        aria-label="Cargando mensajes"
                        className="space-y-4"
                      >
                        <div className="h-24 w-3/4 animate-pulse rounded-2xl bg-[#EDE5E0]" />

                        <div className="ml-auto h-28 w-3/4 animate-pulse rounded-2xl bg-[#E7EDE5]" />
                      </div>
                    )}

                    {!isLoadingMessages &&
                      !conversationError &&
                      messages.length === 0 && (
                        <div className="py-12 text-center">
                          <p className="text-sm text-[#746A65]">
                            Todavía no hay mensajes en esta conversación.
                          </p>
                        </div>
                      )}

                    {messages.map((message) => {
                      const isAdmin = message.senderType === "admin";

                      const isSystem = message.senderType === "system";

                      const isRetrying = retryingMessageId === message.id;

                      const retryAvailable = canRetryMessage(
                        message,
                        githubAdmin?.id,
                      );

                      if (isSystem) {
                        return (
                          <div
                            key={message.id}
                            className="mx-auto max-w-lg rounded-xl bg-[#EDE5E0] px-4 py-3 text-center"
                          >
                            <p className="whitespace-pre-wrap break-words text-xs text-[#746A65]">
                              {message.message}
                            </p>

                            <p className="mt-2 text-[11px] text-[#746A65]">
                              {formatDate(message.createdAt)}
                            </p>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={message.id}
                          className={`flex ${
                            isAdmin ? "justify-end" : "justify-start"
                          }`}
                        >
                          <article
                            className={`min-w-0 max-w-[94%] rounded-2xl border px-4 py-4 sm:max-w-[82%] sm:px-5 ${
                              isAdmin
                                ? "rounded-br-sm border-[#D5DFD3] bg-[#E7EDE5]"
                                : "rounded-bl-sm border-[#E5DDD8] bg-white"
                            }`}
                          >
                            <p className="text-xs font-semibold text-[#746A65]">
                              {isAdmin
                                ? "SururHome"
                                : selectedTicket.customerName}
                            </p>

                            <p
                              dir="auto"
                              className="mt-2 whitespace-pre-wrap break-words text-sm leading-7 [overflow-wrap:anywhere]"
                            >
                              {message.message}
                            </p>

                            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                              <span className="text-[11px] text-[#746A65]">
                                {formatDate(message.createdAt)}
                              </span>

                              <DeliveryIndicator message={message} />
                            </div>

                            {retryAvailable && (
                              <div className="mt-3 border-t border-[#C7D0C5] pt-3">
                                <button
                                  type="button"
                                  disabled={
                                    isBusy ||
                                    isLoadingMessages ||
                                    selectedTicket.status === "closed"
                                  }
                                  onClick={() => void handleRetryReply(message)}
                                  className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-[#C7D0C5] bg-white px-3 py-2 text-xs font-semibold text-[#3A3531] transition hover:bg-[#FAF5F2] disabled:opacity-40"
                                >
                                  {isRetrying && <Spinner />}

                                  {isRetrying
                                    ? "Reintentando..."
                                    : "Reintentar envío"}
                                </button>

                                <p className="mt-2 text-[11px] leading-5 text-[#746A65]">
                                  Se reutilizará la respuesta original sin crear
                                  otro mensaje.
                                </p>
                              </div>
                            )}

                            {isAdmin &&
                              !retryAvailable &&
                              (message.emailDeliveryStatus === "failed" ||
                                message.emailDeliveryStatus === "pending") && (
                                <p className="mt-3 text-xs leading-5 text-[#746A65]">
                                  Comprueba el estado del correo antes de crear
                                  otra respuesta.
                                </p>
                              )}
                          </article>
                        </div>
                      );
                    })}

                    <div ref={conversationEndRef} />
                  </div>
                </div>

                {/* REPLY COMPOSER */}

                <form
                  onSubmit={(event) => void handleSendReply(event)}
                  className="border-t border-[#EDE5E0] p-5 sm:p-7"
                >
                  {selectedTicket.status === "closed" ? (
                    <div className="rounded-xl bg-[#FAF5F2] p-4">
                      <p className="text-sm font-semibold">
                        Esta consulta está cerrada.
                      </p>

                      <p className="mt-1 text-sm leading-6 text-[#746A65]">
                        Cambia su estado y guarda los cambios para poder
                        responder.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center justify-between gap-3">
                        <label
                          htmlFor="support-reply"
                          className="text-sm font-semibold"
                        >
                          Escribe tu respuesta
                        </label>

                        <span className="text-xs tabular-nums text-[#746A65]">
                          {reply.length}/5000
                        </span>
                      </div>

                      <textarea
                        ref={replyInputRef}
                        id="support-reply"
                        dir="auto"
                        rows={5}
                        maxLength={5000}
                        value={reply}
                        disabled={isBusy}
                        onChange={(event) => setReply(event.target.value)}
                        placeholder="Hola, gracias por contactar con SururHome..."
                        className={`${INPUT_CLASS} mt-3 min-h-32 resize-y leading-7`}
                      />

                      <div className="mt-4 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                        <p className="max-w-sm text-xs leading-5 text-[#746A65]">
                          La respuesta se guardará en la conversación y se
                          enviará al correo del cliente.
                        </p>

                        <button
                          type="submit"
                          disabled={
                            isBusy ||
                            isLoadingMessages ||
                            Boolean(conversationError) ||
                            !reply.trim()
                          }
                          className={PRIMARY_BUTTON}
                        >
                          {activeOperation === "send" ? (
                            <Spinner />
                          ) : (
                            <svg
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.7"
                              className="size-4"
                            >
                              <path
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                d="m22 2-7 20-4-9-9-4 20-7ZM22 2 11 13"
                              />
                            </svg>
                          )}

                          {activeOperation === "send"
                            ? "Enviando..."
                            : "Enviar respuesta"}
                        </button>
                      </div>
                    </>
                  )}
                </form>

                {/* TICKET TIMESTAMPS */}

                <footer className="grid gap-4 border-t border-[#EDE5E0] bg-[#FCFAF8] p-5 sm:grid-cols-3 sm:p-7">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wide text-[#746A65]">
                      Creada
                    </p>

                    <p className="mt-2 text-sm">
                      {formatDate(selectedTicket.createdAt)}
                    </p>
                  </div>

                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wide text-[#746A65]">
                      Resuelta
                    </p>

                    <p className="mt-2 text-sm">
                      {formatDate(selectedTicket.resolvedAt)}
                    </p>
                  </div>

                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wide text-[#746A65]">
                      Cerrada
                    </p>

                    <p className="mt-2 text-sm">
                      {formatDate(selectedTicket.closedAt)}
                    </p>
                  </div>
                </footer>
              </>
            )}
          </section>
        </div>

        <footer className="mt-8 flex flex-wrap items-center justify-between gap-3 text-xs text-[#746A65]">
          <span>SururHome · Atención al cliente</span>

          <span>Acceso seguro mediante GitHub</span>
        </footer>
      </div>
    </main>
  );
}

export default AdminSupportPage;
