const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? "http://localhost:3001" : "")
).replace(/\/+$/, "");

const REQUEST_TIMEOUT_MS = 30_000;

const REPLY_STORAGE_KEY = "sururhome_support_reply_requests";

const REPLY_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

// ============================================================
// TYPES
// ============================================================

export type SupportTicketStatus =
  | "new"
  | "open"
  | "waiting_for_customer"
  | "resolved"
  | "closed";

export type SupportTicketPriority =
  | "low"
  | "normal"
  | "high"
  | "urgent";

export type SupportMessageSenderType =
  | "customer"
  | "admin"
  | "system";

export type SupportEmailDeliveryStatus =
  | "pending"
  | "sent"
  | "failed"
  | "unknown";

export type AdminSupportTicket = {
  id: string;
  ticketNumber: number;
  userId: string | null;
  orderId: string | null;
  customerName: string;
  customerEmail: string;
  subject: string;
  status: SupportTicketStatus;
  priority: SupportTicketPriority;
  assignedTo: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  closedAt: string | null;
};

export type SupportTicketMessage = {
  id: string;
  ticketId: string;
  senderType: SupportMessageSenderType;
  senderUserId: string | null;
  githubAdminId: string | null;
  message: string;
  createdAt: string;

  emailDeliveryStatus: SupportEmailDeliveryStatus | null;
  emailProviderId: string | null;
  emailSentAt: string | null;
  emailErrorCode: string | null;
  emailAttempts: number;
  emailLastAttemptAt: string | null;
  replyRequestId: string | null;
};

type SupportTicketRow = {
  id: string;
  ticket_number: number;
  user_id: string | null;
  order_id: string | null;
  customer_name: string;
  customer_email: string;
  subject: string;
  status: SupportTicketStatus;
  priority: SupportTicketPriority;
  assigned_to: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  closed_at: string | null;
};

type SupportMessageRow = {
  id: string;
  ticket_id: string;
  sender_type: SupportMessageSenderType;
  sender_user_id: string | null;
  github_admin_id: string | null;
  message: string;
  created_at: string;

  email_delivery_status: SupportEmailDeliveryStatus | null;
  email_provider_id: string | null;
  email_sent_at: string | null;
  email_error_code: string | null;
  email_attempts: number;
  email_last_attempt_at: string | null;
  reply_request_id: string | null;
};

type UpdateSupportTicketInput = {
  ticketId: string;
  status: SupportTicketStatus;
  priority: SupportTicketPriority;
};

type SupportTicketsResponse = {
  tickets: SupportTicketRow[];
};

type SupportMessagesResponse = {
  messages: SupportMessageRow[];
};

type SupportReplyResponse = {
  success: boolean;
  recovered: boolean;
  message: SupportMessageRow;
};

type SupportReplyRequest = {
  requestId: string;
  createdAt: number;
};

type SupportReplyRequests = Record<
  string,
  SupportReplyRequest
>;

// ============================================================
// ERROR HANDLING
// ============================================================

export class AdminSupportError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(
    message: string,
    status = 0,
    code = "SUPPORT_REQUEST_FAILED",
  ) {
    super(message);

    this.name = "AdminSupportError";
    this.status = status;
    this.code = code;
  }
}

// ============================================================
// API CLIENT
// ============================================================

async function adminSupportRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);

  headers.set("Accept", "application/json");

  if (options.body) {
    headers.set("Content-Type", "application/json");
  }

  const timeoutSignal = AbortSignal.timeout(
    REQUEST_TIMEOUT_MS,
  );

  const signal = options.signal
    ? AbortSignal.any([
      options.signal,
      timeoutSignal,
    ])
    : timeoutSignal;

  let response: Response;

  try {
    response = await fetch(
      `${API_BASE_URL}/api/admin/support${path}`,
      {
        ...options,
        headers,
        credentials: "include",
        cache: "no-store",
        signal,
      },
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }

    if (timeoutSignal.aborted) {
      throw new AdminSupportError(
        "La solicitud ha tardado demasiado. Comprueba el estado antes de volver a intentarlo.",
        0,
        "REQUEST_TIMEOUT",
      );
    }

    throw new AdminSupportError(
      "No se ha podido conectar con el servidor.",
      0,
      "NETWORK_ERROR",
    );
  }

  if (response.status === 401) {
    throw new AdminSupportError(
      "Tu sesión de administrador ha caducado. Inicia sesión con GitHub.",
      401,
      "ADMIN_AUTH_REQUIRED",
    );
  }

  if (response.status === 403) {
    throw new AdminSupportError(
      "No tienes permiso para realizar esta operación.",
      403,
      "ADMIN_ACCESS_DENIED",
    );
  }

  let data: unknown;

  try {
    data = await response.json();
  } catch {
    throw new AdminSupportError(
      "El servidor ha devuelto una respuesta no válida.",
      response.status,
      "INVALID_SERVER_RESPONSE",
    );
  }

  if (!response.ok) {
    let message = "No se ha podido completar la operación.";

    let code = "SUPPORT_REQUEST_FAILED";

    if (
      typeof data === "object" &&
      data !== null
    ) {
      if (
        "error" in data &&
        typeof data.error === "string"
      ) {
        message = data.error;
      }

      if (
        "code" in data &&
        typeof data.code === "string"
      ) {
        code = data.code;
      }
    }

    throw new AdminSupportError(
      message,
      response.status,
      code,
    );
  }

  return data as T;
}

// ============================================================
// DATABASE RESPONSE MAPPING
// ============================================================

function mapTicket(
  row: SupportTicketRow,
): AdminSupportTicket {
  return {
    id: row.id,

    ticketNumber: Number(row.ticket_number),

    userId: row.user_id,

    orderId: row.order_id,

    customerName: row.customer_name,

    customerEmail: row.customer_email,

    subject: row.subject,

    status: row.status,

    priority: row.priority,

    assignedTo: row.assigned_to,

    createdAt: row.created_at,

    updatedAt: row.updated_at,

    resolvedAt: row.resolved_at,

    closedAt: row.closed_at,
  };
}

function mapMessage(
  row: SupportMessageRow,
): SupportTicketMessage {
  return {
    id: row.id,

    ticketId: row.ticket_id,

    senderType: row.sender_type,

    senderUserId: row.sender_user_id,

    githubAdminId: row.github_admin_id,

    message: row.message,

    createdAt: row.created_at,

    emailDeliveryStatus: row.email_delivery_status,

    emailProviderId: row.email_provider_id,

    emailSentAt: row.email_sent_at,

    emailErrorCode: row.email_error_code,

    emailAttempts: row.email_attempts,

    emailLastAttemptAt: row.email_last_attempt_at,

    replyRequestId: row.reply_request_id,
  };
}

// ============================================================
// IDEMPOTENT REPLY REQUEST STORAGE
// ============================================================

const memoryRequests: SupportReplyRequests = {};

function readReplyRequests(): SupportReplyRequests {
  try {
    const stored = sessionStorage.getItem(
      REPLY_STORAGE_KEY,
    );

    if (!stored) {
      return { ...memoryRequests };
    }

    const parsed: unknown = JSON.parse(stored);

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { ...memoryRequests };
    }

    const requests: SupportReplyRequests = {};

    for (const [key, value] of Object.entries(parsed)) {
      if (
        typeof value === "object" &&
        value !== null &&
        "requestId" in value &&
        typeof value.requestId === "string" &&
        "createdAt" in value &&
        typeof value.createdAt === "number" &&
        Number.isFinite(value.createdAt)
      ) {
        requests[key] = {
          requestId: value.requestId,
          createdAt: value.createdAt,
        };
      }
    }

    return {
      ...requests,
      ...memoryRequests,
    };
  } catch {
    return { ...memoryRequests };
  }
}

function saveReplyRequests(
  requests: SupportReplyRequests,
): void {
  for (const key of Object.keys(memoryRequests)) {
    delete memoryRequests[key];
  }

  Object.assign(memoryRequests, requests);

  try {
    sessionStorage.setItem(
      REPLY_STORAGE_KEY,
      JSON.stringify(requests),
    );
  } catch {
    // In-memory protection remains available.
  }
}

async function createReplyFingerprint(
  ticketId: string,
  message: string,
): Promise<string> {
  const encoded = new TextEncoder().encode(
    JSON.stringify([ticketId, message]),
  );

  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoded,
  );

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function getOrCreateReplyRequest(
  fingerprint: string,
): SupportReplyRequest {
  const requests = readReplyRequests();

  const existing = requests[fingerprint];

  if (existing) {
    if (
      Date.now() - existing.createdAt >=
        REPLY_RETRY_WINDOW_MS
    ) {
      throw new AdminSupportError(
        "El plazo de reintento ha terminado. Comprueba el historial antes de enviar otra respuesta.",
        409,
        "REPLY_RETRY_EXPIRED",
      );
    }

    return existing;
  }

  const request: SupportReplyRequest = {
    requestId: crypto.randomUUID(),
    createdAt: Date.now(),
  };

  requests[fingerprint] = request;

  saveReplyRequests(requests);

  return request;
}

function completeReplyRequest(
  fingerprint: string,
  requestId: string,
): void {
  const requests = readReplyRequests();

  if (
    requests[fingerprint]?.requestId === requestId
  ) {
    delete requests[fingerprint];

    saveReplyRequests(requests);
  }
}

// ============================================================
// 1. GET SUPPORT TICKETS
// ============================================================

export async function getAdminSupportTickets(
  signal?: AbortSignal,
): Promise<AdminSupportTicket[]> {
  const data = await adminSupportRequest<SupportTicketsResponse>(
    "/tickets",
    {
      method: "GET",
      signal,
    },
  );

  if (!Array.isArray(data?.tickets)) {
    throw new AdminSupportError(
      "La lista de consultas no es válida.",
      502,
      "INVALID_TICKETS_RESPONSE",
    );
  }

  return data.tickets.map(mapTicket);
}

// ============================================================
// 2. GET CONVERSATION MESSAGES
// ============================================================

export async function getSupportTicketMessages(
  ticketId: string,
  signal?: AbortSignal,
): Promise<SupportTicketMessage[]> {
  const data = await adminSupportRequest<SupportMessagesResponse>(
    `/tickets/${encodeURIComponent(ticketId)}/messages`,
    {
      method: "GET",
      signal,
    },
  );

  if (!Array.isArray(data?.messages)) {
    throw new AdminSupportError(
      "La conversación no es válida.",
      502,
      "INVALID_MESSAGES_RESPONSE",
    );
  }

  return data.messages.map(mapMessage);
}

// ============================================================
// 3. UPDATE SUPPORT TICKET
// ============================================================

export async function updateSupportTicket(
  input: UpdateSupportTicketInput,
): Promise<void> {
  const data = await adminSupportRequest<{
    success: boolean;
  }>(
    `/tickets/${encodeURIComponent(input.ticketId)}`,
    {
      method: "PATCH",

      body: JSON.stringify({
        status: input.status,
        priority: input.priority,
      }),
    },
  );

  if (data?.success !== true) {
    throw new AdminSupportError(
      "No se ha podido confirmar la actualización.",
      502,
      "TICKET_UPDATE_UNCONFIRMED",
    );
  }
}

// ============================================================
// 4. SEND ADMINISTRATOR REPLY
// ============================================================

export async function addAdminSupportReply(
  ticketId: string,
  message: string,
): Promise<void> {
  const trimmedMessage = message.trim();

  if (
    trimmedMessage.length < 1 ||
    trimmedMessage.length > 5000
  ) {
    throw new AdminSupportError(
      "La respuesta debe contener entre 1 y 5000 caracteres.",
      400,
      "INVALID_SUPPORT_REPLY",
    );
  }

  const fingerprint = await createReplyFingerprint(
    ticketId,
    trimmedMessage,
  );

  const request = getOrCreateReplyRequest(fingerprint);

  const data = await adminSupportRequest<SupportReplyResponse>(
    `/tickets/${encodeURIComponent(ticketId)}/reply`,
    {
      method: "POST",

      body: JSON.stringify({
        requestId: request.requestId,

        message: trimmedMessage,
      }),
    },
  );

  if (
    data?.success !== true ||
    data.message?.email_delivery_status !== "sent" ||
    data.message.reply_request_id !== request.requestId
  ) {
    throw new AdminSupportError(
      "No se ha podido confirmar el envío de la respuesta.",
      502,
      "SUPPORT_REPLY_UNCONFIRMED",
    );
  }

  completeReplyRequest(
    fingerprint,
    request.requestId,
  );
}

// ============================================================
// 5. RETRY A PREVIOUSLY SAVED REPLY
// ============================================================

export async function retryAdminSupportReply(
  message: SupportTicketMessage,
): Promise<void> {
  if (
    message.senderType !== "admin" ||
    !message.replyRequestId ||
    (
      message.emailDeliveryStatus !== "pending" &&
      message.emailDeliveryStatus !== "failed"
    )
  ) {
    throw new AdminSupportError(
      "Esta respuesta no se puede volver a enviar.",
      400,
      "INVALID_REPLY_RETRY",
    );
  }

  const createdAt = Date.parse(
    message.createdAt,
  );

  if (
    !Number.isFinite(createdAt) ||
    Date.now() - createdAt >=
      REPLY_RETRY_WINDOW_MS
  ) {
    throw new AdminSupportError(
      "El plazo de reintento ha terminado. Comprueba el envío antes de continuar.",
      409,
      "REPLY_RETRY_EXPIRED",
    );
  }

  const data = await adminSupportRequest<SupportReplyResponse>(
    `/tickets/${encodeURIComponent(message.ticketId)}/reply`,
    {
      method: "POST",

      body: JSON.stringify({
        requestId: message.replyRequestId,

        message: message.message,
      }),
    },
  );

  if (
    data?.success !== true ||
    data.message?.email_delivery_status !== "sent" ||
    data.message.reply_request_id !== message.replyRequestId
  ) {
    throw new AdminSupportError(
      "No se ha podido confirmar el envío.",
      502,
      "SUPPORT_REPLY_UNCONFIRMED",
    );
  }

  const fingerprint = await createReplyFingerprint(
    message.ticketId,
    message.message,
  );

  completeReplyRequest(
    fingerprint,
    message.replyRequestId,
  );
}
