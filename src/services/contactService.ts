const API_URL = (
  import.meta.env.VITE_API_URL ?? "http://localhost:3001"
).replace(/\/+$/u, "");

const REQUEST_TIMEOUT_MS = 60_000;

// ============================================================
// 1. TYPES
// ============================================================

export type CreateSupportTicketInput = {
  customerName: string;
  customerEmail: string;
  subject: string;
  message: string;
  orderId?: string | null;
};

export type SupportTicketSubmission = {
  requestId: string;
  turnstileToken: string;
};

export type CreateSupportTicketResult = {
  ticketId: string;
  ticketNumber: number;
  recovered: boolean;
  message: string;
};

type SupportErrorOptions = {
  code: string;
  status?: number;
  retryAfter?: number | null;
  retryable?: boolean;
};

// ============================================================
// 2. SERVICE ERRORS
// ============================================================

export class SupportTicketError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter: number | null;
  readonly retryable: boolean;

  constructor(message: string, options: SupportErrorOptions) {
    super(message);

    this.name = "SupportTicketError";
    this.code = options.code;
    this.status = options.status ?? 0;
    this.retryAfter = options.retryAfter ?? null;
    this.retryable = options.retryable ?? false;
  }
}

// ============================================================
// 3. REQUEST IDENTIFIER
// ============================================================

export function createSupportRequestId(): string {
  return crypto.randomUUID();
}

// ============================================================
// 4. RESPONSE VALIDATION
// ============================================================

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isSupportTicketResult(
  value: unknown,
): value is CreateSupportTicketResult {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.ticketId === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(
      value.ticketId,
    ) &&
    typeof value.ticketNumber === "number" &&
    Number.isSafeInteger(value.ticketNumber) &&
    value.ticketNumber > 0 &&
    typeof value.recovered === "boolean" &&
    typeof value.message === "string"
  );
}

async function readResponse(
  response: Response,
): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

// ============================================================
// 5. RATE-LIMIT HANDLING
// ============================================================

function getRetryAfter(response: Response): number | null {
  const header = response.headers.get("Retry-After");

  if (!header) {
    return null;
  }

  if (/^\d+$/u.test(header)) {
    const seconds = Number(header);

    return Number.isSafeInteger(seconds) ? Math.max(0, seconds) : null;
  }

  const retryDate = Date.parse(header);

  if (!Number.isFinite(retryDate)) {
    return null;
  }

  return Math.max(
    0,
    Math.ceil((retryDate - Date.now()) / 1000),
  );
}

// ============================================================
// 6. API ERROR MAPPING
// ============================================================

function createApiError(
  response: Response,
  payload: unknown,
): SupportTicketError {
  const data = isRecord(payload) ? payload : null;

  const code = typeof data?.code === "string"
    ? data.code
    : "SUPPORT_REQUEST_FAILED";

  const status = response.status;

  const retryAfter = getRetryAfter(response);

  const retryable = status === 408 ||
    status === 425 ||
    status === 429 ||
    status >= 500 ||
    code === "TURNSTILE_VERIFICATION_FAILED";

  let message: string;

  switch (code) {
    case "INVALID_SUPPORT_REQUEST":
      message = "Comprueba los datos del formulario.";
      break;

    case "INVALID_REQUEST_ORIGIN":
      message = "No se pudo verificar el origen de la solicitud.";
      break;

    case "CUSTOMER_SESSION_INVALID":
      message = "Tu sesión ha caducado. Vuelve a iniciar sesión.";
      break;

    case "ORDER_OWNERSHIP_REQUIRED":
      message = "Inicia sesión para vincular un pedido a tu consulta.";
      break;

    case "SUPPORT_REQUEST_CONFLICT":
      message = "Esta solicitud ya se ha utilizado con otros datos.";
      break;

    case "SUPPORT_REQUEST_EXPIRED":
      message =
        "La solicitud ha caducado. Contacta con nosotros antes de volver a enviarla.";
      break;

    case "SUPPORT_TICKET_UNAVAILABLE":
      message = "No se pudo recuperar la consulta original.";
      break;

    case "SUPPORT_RATE_LIMITED":
      message = "Has enviado demasiadas solicitudes. Inténtalo más tarde.";
      break;

    case "TURNSTILE_VERIFICATION_FAILED":
      message = "Completa de nuevo la verificación de seguridad.";
      break;

    case "TURNSTILE_HOSTNAME_MISMATCH":
    case "TURNSTILE_ACTION_MISMATCH":
      message = "No se pudo validar la verificación de seguridad.";
      break;

    case "TURNSTILE_UNAVAILABLE":
    case "TURNSTILE_INVALID_RESPONSE":
      message =
        "La verificación de seguridad no está disponible. Inténtalo de nuevo.";
      break;

    default:
      message =
        "No hemos podido confirmar el envío de tu consulta. Inténtalo de nuevo sin modificar los datos.";
  }

  // Display validated form errors returned by our own API.

  if (
    code === "INVALID_SUPPORT_REQUEST" &&
    typeof data?.error === "string" &&
    data.error.length > 0 &&
    data.error.length <= 300
  ) {
    message = data.error;
  }

  return new SupportTicketError(message, {
    code,
    status,
    retryAfter,
    retryable,
  });
}

// ============================================================
// 7. CREATE SUPPORT TICKET
// ============================================================

export async function createSupportTicket(
  input: CreateSupportTicketInput,
  submission: SupportTicketSubmission,
  signal?: AbortSignal,
): Promise<CreateSupportTicketResult> {
  if (!submission.requestId.trim()) {
    throw new SupportTicketError(
      "No se pudo preparar la solicitud.",
      {
        code: "SUPPORT_REQUEST_ID_REQUIRED",
      },
    );
  }

  if (!submission.turnstileToken.trim()) {
    throw new SupportTicketError(
      "Completa la verificación de seguridad.",
      {
        code: "TURNSTILE_TOKEN_REQUIRED",
        retryable: true,
      },
    );
  }

  const timeoutSignal = AbortSignal.timeout(
    REQUEST_TIMEOUT_MS,
  );

  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  const body = {
    requestId: submission.requestId,

    customerName: input.customerName.trim(),

    customerEmail: input.customerEmail
      .trim()
      .toLowerCase(),

    subject: input.subject.trim(),

    message: input.message.trim(),

    orderId: input.orderId?.trim() || null,

    turnstileToken: submission.turnstileToken,
  };

  try {
    const response = await fetch(
      `${API_URL}/api/support/tickets`,
      {
        method: "POST",

        credentials: "include",

        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },

        body: JSON.stringify(body),

        cache: "no-store",

        redirect: "error",

        signal: requestSignal,
      },
    );

    const payload = await readResponse(response);

    if (!response.ok) {
      throw createApiError(response, payload);
    }

    if (
      (response.status !== 200 &&
        response.status !== 201) ||
      !isSupportTicketResult(payload)
    ) {
      throw new SupportTicketError(
        "No hemos podido confirmar el envío. Inténtalo de nuevo sin modificar los datos.",
        {
          code: "INVALID_SUPPORT_RESPONSE",
          status: response.status,
          retryable: true,
        },
      );
    }

    if (
      (response.status === 200 && !payload.recovered) ||
      (response.status === 201 && payload.recovered)
    ) {
      throw new SupportTicketError(
        "No hemos podido confirmar el estado de tu consulta.",
        {
          code: "INCONSISTENT_SUPPORT_RESPONSE",
          status: response.status,
          retryable: true,
        },
      );
    }

    return {
      ticketId: payload.ticketId,
      ticketNumber: payload.ticketNumber,
      recovered: payload.recovered,
      message: payload.message,
    };
  } catch (error) {
    if (error instanceof SupportTicketError) {
      throw error;
    }

    if (signal?.aborted) {
      throw new SupportTicketError(
        "Se ha cancelado la espera de la solicitud.",
        {
          code: "SUPPORT_REQUEST_CANCELLED",
          retryable: true,
        },
      );
    }

    if (timeoutSignal.aborted) {
      throw new SupportTicketError(
        "La solicitud está tardando demasiado. Inténtalo de nuevo sin modificar los datos.",
        {
          code: "SUPPORT_REQUEST_TIMEOUT",
          retryable: true,
        },
      );
    }

    throw new SupportTicketError(
      "No se ha podido conectar con SururHome. Comprueba tu conexión e inténtalo de nuevo.",
      {
        code: "SUPPORT_NETWORK_ERROR",
        retryable: true,
      },
    );
  }
}
