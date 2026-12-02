import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";

import { Link } from "react-router";

import {
  createSupportRequestId,
  createSupportTicket,
  SupportTicketError,
  type CreateSupportTicketInput,
  type CreateSupportTicketResult,
} from "../services/contactService";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const TURNSTILE_SITE_KEY = (
  import.meta.env.VITE_TURNSTILE_SITE_KEY ?? ""
).trim();

const TURNSTILE_SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

const TURNSTILE_SCRIPT_TIMEOUT_MS = 15_000;

const ATTEMPT_STORAGE_KEY = "sururhome:support:submission:v1";

// Keep the browser retention shorter than the server's
// seven-day idempotency retention.

const ATTEMPT_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000;

const UUID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

const UUID_V4_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;

const HASH_PATTERN = /^[a-f0-9]{64}$/u;

const initialForm: CreateSupportTicketInput = {
  customerName: "",
  customerEmail: "",
  subject: "",
  message: "",
  orderId: null,
};

// ============================================================
// 2. TYPES
// ============================================================

type FormField =
  | "customerName"
  | "customerEmail"
  | "subject"
  | "message"
  | "orderId";

type FormErrors = Partial<Record<FormField, string>>;

type SecurityStatus = "loading" | "pending" | "verified" | "expired" | "error";

type SubmissionAttempt = {
  requestId: string;
  fingerprint: string;
  createdAt: number;
};

type TurnstileOptions = {
  sitekey: string;
  action: string;
  theme: "light" | "dark" | "auto";
  language: string;
  size: "normal" | "compact" | "flexible";
  callback: (token: string) => void;
  "expired-callback": () => void;
  "error-callback": (errorCode: string) => void;
  "timeout-callback": () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileOptions) => string;

  reset: (widgetId: string) => void;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

// ============================================================
// 3. TURNSTILE SCRIPT LOADER
// ============================================================

let turnstileLoader: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }

  if (turnstileLoader) {
    return turnstileLoader;
  }

  turnstileLoader = new Promise<TurnstileApi>((resolve, reject) => {
    const existingScript = document.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_URL}"]`,
    );

    const script = existingScript ?? document.createElement("script");

    let settled = false;

    function cleanup() {
      window.clearTimeout(timeout);

      script.removeEventListener("load", handleLoad);
      script.removeEventListener("error", handleError);
    }

    function handleLoad() {
      if (settled) {
        return;
      }

      if (!window.turnstile) {
        handleError();
        return;
      }

      settled = true;

      cleanup();

      resolve(window.turnstile);
    }

    function handleError() {
      if (settled) {
        return;
      }

      settled = true;

      cleanup();

      script.remove();

      reject(new Error("No se pudo cargar la verificación de seguridad."));
    }

    const timeout = window.setTimeout(handleError, TURNSTILE_SCRIPT_TIMEOUT_MS);

    script.addEventListener("load", handleLoad);
    script.addEventListener("error", handleError);

    if (!existingScript) {
      script.src = TURNSTILE_SCRIPT_URL;
      script.async = true;
      script.defer = true;

      document.head.appendChild(script);
    }

    if (window.turnstile) {
      handleLoad();
    }
  }).catch((error: unknown) => {
    turnstileLoader = null;

    throw error;
  });

  return turnstileLoader;
}

// ============================================================
// 4. FORM VALIDATION
// ============================================================

function normalizeForm(
  form: CreateSupportTicketInput,
): CreateSupportTicketInput {
  return {
    customerName: form.customerName.trim(),

    customerEmail: form.customerEmail.trim().toLowerCase(),

    subject: form.subject.trim(),

    message: form.message.trim(),

    orderId: form.orderId?.trim() || null,
  };
}

function validateForm(form: CreateSupportTicketInput): FormErrors {
  const errors: FormErrors = {};

  const normalized = normalizeForm(form);

  if (
    normalized.customerName.length < 2 ||
    normalized.customerName.length > 100
  ) {
    errors.customerName = "Introduce un nombre de entre 2 y 100 caracteres.";
  }

  if (
    normalized.customerEmail.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(normalized.customerEmail)
  ) {
    errors.customerEmail = "Introduce un correo electrónico válido.";
  }

  const containsControlCharacters = Array.from(normalized.subject).some(
    (character) => {
      const code = character.charCodeAt(0);

      return code <= 31 || code === 127;
    },
  );

  if (normalized.subject.length < 3 || normalized.subject.length > 150) {
    errors.subject = "Introduce un asunto de entre 3 y 150 caracteres.";
  } else if (containsControlCharacters) {
    errors.subject = "El asunto contiene caracteres no válidos.";
  }

  if (normalized.message.length < 10 || normalized.message.length > 5000) {
    errors.message = "Escribe un mensaje de entre 10 y 5000 caracteres.";
  }

  if (normalized.orderId && !UUID_PATTERN.test(normalized.orderId)) {
    errors.orderId = "Introduce una referencia de pedido válida.";
  }

  return errors;
}
// ============================================================
// 5. PRIVACY-CONSCIOUS REQUEST PERSISTENCE
// ============================================================

async function createFormFingerprint(
  form: CreateSupportTicketInput,
): Promise<string> {
  const normalized = normalizeForm(form);

  const encoded = new TextEncoder().encode(
    JSON.stringify({
      version: 1,

      customerName: normalized.customerName,
      customerEmail: normalized.customerEmail,
      subject: normalized.subject,
      message: normalized.message,
      orderId: normalized.orderId,
    }),
  );

  const digest = await crypto.subtle.digest("SHA-256", encoded);

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function readStoredAttempt(): SubmissionAttempt | null {
  try {
    const raw = sessionStorage.getItem(ATTEMPT_STORAGE_KEY);

    if (!raw) {
      return null;
    }

    const value: unknown = JSON.parse(raw);

    if (
      typeof value !== "object" ||
      value === null ||
      !("requestId" in value) ||
      !("fingerprint" in value) ||
      !("createdAt" in value)
    ) {
      return null;
    }

    if (
      typeof value.requestId !== "string" ||
      !UUID_V4_PATTERN.test(value.requestId) ||
      typeof value.fingerprint !== "string" ||
      !HASH_PATTERN.test(value.fingerprint) ||
      typeof value.createdAt !== "number" ||
      !Number.isFinite(value.createdAt)
    ) {
      return null;
    }

    return {
      requestId: value.requestId,
      fingerprint: value.fingerprint,
      createdAt: value.createdAt,
    };
  } catch {
    return null;
  }
}

function persistAttempt(attempt: SubmissionAttempt) {
  try {
    sessionStorage.setItem(ATTEMPT_STORAGE_KEY, JSON.stringify(attempt));
  } catch {
    // In-memory recovery remains available when
    // browser storage is disabled.
  }
}

function clearStoredAttempt() {
  try {
    sessionStorage.removeItem(ATTEMPT_STORAGE_KEY);
  } catch {
    // Storage may be disabled by browser settings.
  }
}

// ============================================================
// 6. PRESENTATION HELPERS
// ============================================================

const fieldClassName =
  "w-full rounded-xl border border-[#D8CCC5] bg-white " +
  "px-4 py-3.5 text-sm text-[#3A3531] outline-none " +
  "placeholder:text-[#8A8079] transition-colors " +
  "focus:border-[#77635B] focus:ring-2 " +
  "focus:ring-[#CDB5B1]/40 disabled:bg-[#FAF5F2] " +
  "disabled:cursor-not-allowed";

const labelClassName = "mb-2 block text-sm font-medium text-[#3A3531]";

function getFieldClassName(error?: string) {
  return error ? `${fieldClassName} border-red-500` : fieldClassName;
}

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) {
    return null;
  }

  return (
    <p id={id} className="mt-2 text-sm leading-5 text-red-700">
      {message}
    </p>
  );
}

function formatWaitTime(seconds: number): string {
  if (seconds >= 60) {
    const minutes = Math.ceil(seconds / 60);

    return `${minutes} ${minutes === 1 ? "minuto" : "minutos"}`;
  }

  return `${seconds} ${seconds === 1 ? "segundo" : "segundos"}`;
}

function CheckIcon({ className = "size-5" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m5 12 4 4L19 6" />
    </svg>
  );
}

function SupportIcon({ kind }: { kind: "gift" | "package" | "heart" }) {
  return (
    <svg
      className="size-6"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === "gift" && (
        <>
          <rect x="3" y="8" width="18" height="4" rx="1" />
          <path d="M5 12v9h14v-9M12 8v13" />
          <path d="M12 8H7.5A2.5 2.5 0 1 1 10 5.5L12 8Z" />
          <path d="M12 8h4.5A2.5 2.5 0 1 0 14 5.5L12 8Z" />
        </>
      )}

      {kind === "package" && (
        <>
          <path d="m3 7 9-5 9 5v10l-9 5-9-5V7Z" />
          <path d="m3 7 9 5 9-5M12 12v10M7.5 4.5l9 5" />
        </>
      )}

      {kind === "heart" && (
        <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z" />
      )}
    </svg>
  );
}

const supportTopics = [
  {
    title: "Un regalo único",
    description: "Personalización, nombres, diseños y pedidos especiales.",
    background: "#F2D3C9",
    icon: "gift",
  },
  {
    title: "Tu pedido",
    description: "Información sobre envíos, entregas y devoluciones.",
    background: "#C7D0C5",
    icon: "package",
  },
  {
    title: "Estamos contigo",
    description:
      "Cualquier otra pregunta sobre SururHome y nuestros productos.",
    background: "#EED4BB",
    icon: "heart",
  },
] as const;

// ============================================================
// 7. CONTACT PAGE
// ============================================================

function ContactPage() {
  const [form, setForm] = useState<CreateSupportTicketInput>(initialForm);

  const [fieldErrors, setFieldErrors] = useState<FormErrors>({});

  const [submitError, setSubmitError] = useState<string | null>(null);

  const [isSubmitting, setIsSubmitting] = useState(false);

  const [createdTicket, setCreatedTicket] =
    useState<CreateSupportTicketResult | null>(null);

  const [securityStatus, setSecurityStatus] =
    useState<SecurityStatus>("loading");

  const [turnstileToken, setTurnstileToken] = useState("");

  const [widgetVersion, setWidgetVersion] = useState(0);

  const [retryUntil, setRetryUntil] = useState<number | null>(null);

  const [remainingSeconds, setRemainingSeconds] = useState(0);

  const [uncertainSubmission, setUncertainSubmission] = useState(false);

  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);

  const widgetIdRef = useRef<string | null>(null);

  const attemptRef = useRef<SubmissionAttempt | null>(null);

  const submissionLockRef = useRef(false);

  const requestControllerRef = useRef<AbortController | null>(null);

  const successRef = useRef<HTMLDivElement | null>(null);

  const mountedRef = useRef(false);

  const isRateLimited = remainingSeconds > 0;

  // ==========================================================
  // 8. COMPONENT LIFECYCLE
  // ==========================================================

  useEffect(() => {
    mountedRef.current = true;

    attemptRef.current = readStoredAttempt();

    return () => {
      mountedRef.current = false;

      requestControllerRef.current?.abort();
    };
  }, []);

  // ==========================================================
  // 9. TURNSTILE WIDGET LIFECYCLE
  // ==========================================================

  useEffect(() => {
    if (createdTicket) {
      return;
    }

    let disposed = false;

    let currentWidgetId: string | null = null;

    async function initializeWidget() {
      await Promise.resolve();

      if (disposed) {
        return;
      }

      setTurnstileToken("");
      setSecurityStatus("loading");

      if (!TURNSTILE_SITE_KEY) {
        setSecurityStatus("error");
        return;
      }

      try {
        const turnstile = await loadTurnstile();

        if (disposed || !turnstileContainerRef.current) {
          return;
        }

        setSecurityStatus("pending");

        currentWidgetId = turnstile.render(turnstileContainerRef.current, {
          sitekey: TURNSTILE_SITE_KEY,

          action: "support_ticket",

          theme: "light",

          language: "es",

          size: "flexible",

          callback: (token) => {
            if (disposed) {
              return;
            }

            setTurnstileToken(token);
            setSecurityStatus("verified");
          },

          "expired-callback": () => {
            if (disposed) {
              return;
            }

            setTurnstileToken("");
            setSecurityStatus("expired");
          },

          "error-callback": () => {
            if (disposed) {
              return;
            }

            setTurnstileToken("");
            setSecurityStatus("error");
          },

          "timeout-callback": () => {
            if (disposed) {
              return;
            }

            setTurnstileToken("");
            setSecurityStatus("expired");
          },
        });

        widgetIdRef.current = currentWidgetId;
      } catch {
        if (!disposed) {
          setTurnstileToken("");
          setSecurityStatus("error");
        }
      }
    }

    void initializeWidget();

    return () => {
      disposed = true;

      if (currentWidgetId !== null) {
        try {
          window.turnstile?.remove(currentWidgetId);
        } catch {
          // The widget may already have been removed.
        }
      }

      if (widgetIdRef.current === currentWidgetId) {
        widgetIdRef.current = null;
      }
    };
  }, [widgetVersion, createdTicket]);

  // ==========================================================
  // 10. RATE-LIMIT COUNTDOWN
  // ==========================================================

  useEffect(() => {
    if (retryUntil === null) {
      return;
    }

    const deadline = retryUntil;

    function updateCountdown() {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));

      setRemainingSeconds(seconds);

      if (seconds === 0) {
        setRetryUntil(null);
      }
    }

    const interval = window.setInterval(updateCountdown, 1000);

    return () => {
      window.clearInterval(interval);
    };
  }, [retryUntil]);

  useEffect(() => {
    if (createdTicket) {
      successRef.current?.focus();
    }
  }, [createdTicket]);

  // ==========================================================
  // 11. FORM INTERACTIONS
  // ==========================================================

  function updateField(
    event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) {
    const { name, value } = event.target;

    if (
      name !== "customerName" &&
      name !== "customerEmail" &&
      name !== "subject" &&
      name !== "message" &&
      name !== "orderId"
    ) {
      return;
    }

    setForm((current) => ({
      ...current,
      [name]: value,
    }));

    setFieldErrors((current) => ({
      ...current,
      [name]: undefined,
    }));

    if (!uncertainSubmission && !isRateLimited) {
      setSubmitError(null);
    }
  }

  function resetSecurityVerification() {
    setTurnstileToken("");
    setSecurityStatus("pending");

    if (widgetIdRef.current !== null && window.turnstile) {
      try {
        window.turnstile.reset(widgetIdRef.current);
        return;
      } catch {
        // Recreate the widget if reset fails.
      }
    }

    setWidgetVersion((current) => current + 1);
  }

  function retrySecurityVerification() {
    setSecurityStatus("loading");
    setTurnstileToken("");
    setWidgetVersion((current) => current + 1);
  }

  // ==========================================================
  // 12. IDEMPOTENT SUBMISSION ATTEMPT
  // ==========================================================

  async function getSubmissionAttempt(
    normalizedForm: CreateSupportTicketInput,
  ): Promise<SubmissionAttempt> {
    const fingerprint = await createFormFingerprint(normalizedForm);

    const previousAttempt = attemptRef.current ?? readStoredAttempt();

    if (previousAttempt && previousAttempt.fingerprint === fingerprint) {
      const age = Date.now() - previousAttempt.createdAt;

      if (age < 0 || age >= ATTEMPT_MAX_AGE_MS) {
        throw new SupportTicketError(
          "La solicitud anterior ha caducado. No la vuelvas a enviar sin confirmar primero su estado.",
          {
            code: "SUPPORT_LOCAL_ATTEMPT_EXPIRED",
          },
        );
      }

      attemptRef.current = previousAttempt;

      return previousAttempt;
    }

    if (uncertainSubmission && previousAttempt) {
      throw new SupportTicketError(
        "No hemos podido confirmar la solicitud anterior. Vuelve a intentarlo sin modificar los datos.",
        {
          code: "SUPPORT_PREVIOUS_ATTEMPT_UNCERTAIN",
        },
      );
    }

    const attempt: SubmissionAttempt = {
      requestId: createSupportRequestId(),

      fingerprint,

      createdAt: Date.now(),
    };

    attemptRef.current = attempt;

    persistAttempt(attempt);

    return attempt;
  }

  // ==========================================================
  // 13. SUBMIT CONTACT FORM
  // ==========================================================

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submissionLockRef.current || isRateLimited || createdTicket) {
      return;
    }

    const errors = validateForm(form);

    setFieldErrors(errors);

    const firstInvalidField = Object.keys(errors)[0];

    if (firstInvalidField) {
      setSubmitError("Revisa los campos indicados antes de continuar.");

      document.getElementById(firstInvalidField)?.focus();

      return;
    }

    if (!turnstileToken || securityStatus !== "verified") {
      setSubmitError(
        "Completa la verificación de seguridad antes de enviar tu mensaje.",
      );

      return;
    }

    submissionLockRef.current = true;

    setIsSubmitting(true);
    setSubmitError(null);

    const controller = new AbortController();

    requestControllerRef.current = controller;

    let requestDispatched = false;

    try {
      const normalizedForm = normalizeForm(form);

      const attempt = await getSubmissionAttempt(normalizedForm);

      if (controller.signal.aborted) {
        return;
      }

      requestDispatched = true;

      const result = await createSupportTicket(
        normalizedForm,
        {
          requestId: attempt.requestId,
          turnstileToken,
        },
        controller.signal,
      );

      clearStoredAttempt();

      attemptRef.current = null;

      if (!mountedRef.current) {
        return;
      }

      setCreatedTicket(result);
      setUncertainSubmission(false);
      setForm(initialForm);
      setFieldErrors({});
      setTurnstileToken("");
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }

      if (error instanceof SupportTicketError) {
        setSubmitError(error.message);

        if (error.status === 429) {
          // Fallback when Retry-After is not exposed
          // by the server's CORS configuration.

          const seconds = Math.max(1, error.retryAfter ?? 60);

          setRemainingSeconds(seconds);

          setRetryUntil(Date.now() + seconds * 1000);
        }

        const outcomeUncertain =
          requestDispatched &&
          (error.status >= 500 ||
            error.status === 408 ||
            error.status === 425 ||
            error.status === 0 ||
            error.code === "INVALID_SUPPORT_RESPONSE" ||
            error.code === "INCONSISTENT_SUPPORT_RESPONSE");

        if (outcomeUncertain) {
          setUncertainSubmission(true);
        }
      } else {
        setSubmitError(
          "No hemos podido completar la solicitud. Inténtalo de nuevo.",
        );

        if (requestDispatched) {
          setUncertainSubmission(true);
        }
      }

      if (requestDispatched) {
        resetSecurityVerification();
      }
    } finally {
      submissionLockRef.current = false;

      requestControllerRef.current = null;

      if (mountedRef.current) {
        setIsSubmitting(false);
      }
    }
  }

  function startNewMessage() {
    clearStoredAttempt();

    attemptRef.current = null;

    setCreatedTicket(null);
    setForm(initialForm);
    setFieldErrors({});
    setSubmitError(null);
    setUncertainSubmission(false);
    setTurnstileToken("");
    setSecurityStatus("loading");
  }

  const fieldsDisabled = isSubmitting || uncertainSubmission;

  const submitDisabled =
    isSubmitting ||
    isRateLimited ||
    securityStatus !== "verified" ||
    !turnstileToken;

  // ==========================================================
  // 14. PAGE LAYOUT
  // ==========================================================

  return (
    <main className="flex-1 bg-[#FAF5F2] text-[#3A3531]">
      <div className="mx-auto max-w-7xl px-5 py-12 sm:px-8 sm:py-16 lg:px-12 lg:py-20">
        {/* PAGE INTRODUCTION */}

        <header className="mx-auto max-w-3xl text-center">
          <p className="text-[11px] font-medium uppercase tracking-[0.3em] text-[#77635B]">
            Atención al cliente
          </p>

          <h1 className="mt-5 font-serif text-4xl font-normal leading-tight tracking-tight sm:text-5xl lg:text-6xl">
            Estamos aquí para ti.
          </h1>

          <div
            className="mx-auto mt-6 h-px w-16 bg-[#CDB5B1]"
            aria-hidden="true"
          />

          <p className="mx-auto mt-6 max-w-xl text-sm leading-7 text-[#6D625B] sm:text-base">
            Cada detalle importa. También tus preguntas. Cuéntanos qué necesitas
            y nuestro equipo estará encantado de ayudarte.
          </p>
        </header>

        <div className="mt-12 grid gap-10 lg:mt-16 lg:grid-cols-[0.85fr_1.15fr] lg:items-start lg:gap-16">
          {/* SUPPORT INFORMATION */}

          <aside className="space-y-7">
            <div>
              <p className="text-[11px] font-medium uppercase tracking-[0.2em] text-[#77635B]">
                Cerca de ti
              </p>

              <h2 className="mt-3 font-serif text-3xl font-normal">
                ¿En qué podemos ayudarte?
              </h2>

              <p className="mt-3 text-sm leading-7 text-[#6D625B]">
                Desde elegir un regalo especial hasta resolver una duda sobre tu
                pedido, queremos acompañarte en cada paso.
              </p>
            </div>

            <div className="space-y-3">
              {supportTopics.map((topic) => (
                <article
                  key={topic.title}
                  className="flex items-start gap-4 rounded-2xl border border-[#3A3531]/5 p-5 sm:p-6"
                  style={{
                    backgroundColor: topic.background,
                  }}
                >
                  <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-white/45">
                    <SupportIcon kind={topic.icon} />
                  </div>

                  <div>
                    <h3 className="text-base font-medium">{topic.title}</h3>

                    <p className="mt-1.5 text-sm leading-6 text-[#514740]">
                      {topic.description}
                    </p>
                  </div>
                </article>
              ))}
            </div>

            <div className="rounded-2xl border border-[#D8CCC5] bg-white/50 p-6">
              <h3 className="font-serif text-xl">Un pequeño detalle</h3>

              <p className="mt-3 text-sm leading-7 text-[#6D625B]">
                No necesitas crear una cuenta para escribirnos. Si tu consulta
                está relacionada con un pedido, puedes indicarlo en tu mensaje.
              </p>

              <Link
                to="/products"
                className="mt-5 inline-flex items-center gap-2 text-sm font-medium underline decoration-[#CDB5B1] underline-offset-4 transition-colors hover:text-[#77635B] focus-visible:outline-2 focus-visible:outline-offset-4"
              >
                Descubre nuestra colección
                <span aria-hidden="true">→</span>
              </Link>
            </div>
          </aside>

          {/* CONTACT FORM CARD */}

          <section className="min-w-0 rounded-3xl border border-[#E6DCD6] bg-white p-5 shadow-[0_12px_45px_rgba(58,53,49,0.04)] sm:p-8 lg:p-10">
            {createdTicket ? (
              /* SUCCESS CONFIRMATION */

              <div
                ref={successRef}
                tabIndex={-1}
                role="status"
                className="py-8 text-center outline-none sm:py-14"
              >
                <div className="mx-auto flex size-20 items-center justify-center rounded-full bg-[#E4EBE2] text-[#52694E]">
                  <CheckIcon className="size-10" />
                </div>

                <p className="mt-7 text-[11px] font-medium uppercase tracking-[0.25em] text-[#52694E]">
                  Mensaje recibido
                </p>

                <h2 className="mt-4 font-serif text-4xl">¡Muchas gracias!</h2>

                <p className="mx-auto mt-4 max-w-sm text-sm leading-7 text-[#6D625B]">
                  Hemos recibido tu consulta. Nuestro equipo se pondrá en
                  contacto contigo a través de tu correo electrónico.
                </p>

                <div className="mx-auto mt-8 max-w-xs rounded-2xl border border-[#D8CCC5] bg-[#FAF5F2] p-6">
                  <p className="text-xs uppercase tracking-[0.15em] text-[#77635B]">
                    Tu número de consulta
                  </p>

                  <p className="mt-3 font-serif text-4xl tabular-nums">
                    #{createdTicket.ticketNumber}
                  </p>

                  <p className="mt-3 text-xs leading-5 text-[#6D625B]">
                    Guárdalo por si necesitas volver a contactar con nosotros.
                  </p>
                </div>

                <div className="mt-8 flex flex-col gap-3">
                  <Link
                    to="/products"
                    className="rounded-xl bg-[#3A3531] px-6 py-4 text-sm font-medium text-white transition-colors hover:bg-[#514740] focus-visible:outline-2 focus-visible:outline-offset-4"
                  >
                    Seguir descubriendo
                  </Link>

                  <button
                    type="button"
                    onClick={startNewMessage}
                    className="rounded-xl border border-[#D8CCC5] px-6 py-4 text-sm font-medium transition-colors hover:bg-[#FAF5F2] focus-visible:outline-2 focus-visible:outline-offset-4"
                  >
                    Enviar otro mensaje
                  </button>
                </div>
              </div>
            ) : (
              /* CONTACT FORM */

              <>
                <p className="text-[11px] font-medium uppercase tracking-[0.2em] text-[#77635B]">
                  Hablemos
                </p>

                <h2 className="mt-3 font-serif text-3xl font-normal sm:text-4xl">
                  Cuéntanos.
                </h2>

                <p className="mt-3 text-sm leading-6 text-[#6D625B]">
                  Rellena el formulario y te responderemos lo antes posible.
                </p>

                <form
                  onSubmit={handleSubmit}
                  noValidate
                  aria-busy={isSubmitting}
                  className="mt-8 space-y-6"
                >
                  {submitError && (
                    <div
                      role="alert"
                      className="rounded-xl border border-[#E8C8B9] bg-[#FFF5F0] p-4 text-sm leading-6 text-[#874B37]"
                    >
                      {submitError}

                      {isRateLimited && (
                        <p className="mt-2 font-medium">
                          Podrás intentarlo en{" "}
                          {formatWaitTime(remainingSeconds)}.
                        </p>
                      )}
                    </div>
                  )}

                  {uncertainSubmission && (
                    <div
                      role="status"
                      className="rounded-xl border border-[#EED4BB] bg-[#FAF5F2] p-4 text-sm leading-6 text-[#6D625B]"
                    >
                      Tu mensaje podría haberse recibido. Hemos conservado la
                      solicitud original para que puedas volver a intentarlo sin
                      crear otra consulta.
                    </div>
                  )}

                  {/* CUSTOMER NAME */}

                  <div>
                    <label htmlFor="customerName" className={labelClassName}>
                      Nombre completo
                      <span className="ml-1 text-[#77635B]">*</span>
                    </label>

                    <input
                      id="customerName"
                      name="customerName"
                      type="text"
                      value={form.customerName}
                      onChange={updateField}
                      disabled={fieldsDisabled}
                      required
                      minLength={2}
                      maxLength={100}
                      autoComplete="name"
                      aria-invalid={Boolean(fieldErrors.customerName)}
                      aria-describedby={
                        fieldErrors.customerName
                          ? "customerName-error"
                          : undefined
                      }
                      placeholder="Tu nombre"
                      className={getFieldClassName(fieldErrors.customerName)}
                    />

                    <FieldError
                      id="customerName-error"
                      message={fieldErrors.customerName}
                    />
                  </div>

                  {/* EMAIL */}

                  <div>
                    <label htmlFor="customerEmail" className={labelClassName}>
                      Correo electrónico
                      <span className="ml-1 text-[#77635B]">*</span>
                    </label>

                    <input
                      id="customerEmail"
                      name="customerEmail"
                      type="email"
                      value={form.customerEmail}
                      onChange={updateField}
                      disabled={fieldsDisabled}
                      required
                      maxLength={254}
                      autoComplete="email"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={Boolean(fieldErrors.customerEmail)}
                      aria-describedby={
                        fieldErrors.customerEmail
                          ? "customerEmail-error"
                          : "customerEmail-help"
                      }
                      placeholder="tu@email.com"
                      className={getFieldClassName(fieldErrors.customerEmail)}
                    />

                    <p
                      id="customerEmail-help"
                      className="mt-2 text-xs leading-5 text-[#77635B]"
                    >
                      Si tienes una sesión iniciada, utilizaremos el correo
                      asociado a tu cuenta.
                    </p>

                    <FieldError
                      id="customerEmail-error"
                      message={fieldErrors.customerEmail}
                    />
                  </div>

                  {/* SUBJECT */}

                  <div>
                    <label htmlFor="subject" className={labelClassName}>
                      Asunto
                      <span className="ml-1 text-[#77635B]">*</span>
                    </label>

                    <input
                      id="subject"
                      name="subject"
                      type="text"
                      value={form.subject}
                      onChange={updateField}
                      disabled={fieldsDisabled}
                      required
                      minLength={3}
                      maxLength={150}
                      aria-invalid={Boolean(fieldErrors.subject)}
                      aria-describedby={
                        fieldErrors.subject ? "subject-error" : undefined
                      }
                      placeholder="¿En qué podemos ayudarte?"
                      className={getFieldClassName(fieldErrors.subject)}
                    />

                    <FieldError
                      id="subject-error"
                      message={fieldErrors.subject}
                    />
                  </div>

                  {/* MESSAGE */}

                  <div>
                    <div className="mb-2 flex items-center justify-between gap-3">
                      <label htmlFor="message" className="text-sm font-medium">
                        Tu mensaje
                        <span className="ml-1 text-[#77635B]">*</span>
                      </label>

                      <span className="text-xs tabular-nums text-[#77635B]">
                        {form.message.length}/5000
                      </span>
                    </div>

                    <textarea
                      id="message"
                      name="message"
                      rows={6}
                      value={form.message}
                      onChange={updateField}
                      disabled={fieldsDisabled}
                      required
                      minLength={10}
                      maxLength={5000}
                      aria-invalid={Boolean(fieldErrors.message)}
                      aria-describedby={
                        fieldErrors.message ? "message-error" : undefined
                      }
                      placeholder="Escribe aquí tu mensaje..."
                      className={`${getFieldClassName(
                        fieldErrors.message,
                      )} min-h-40 resize-y leading-7`}
                    />

                    <FieldError
                      id="message-error"
                      message={fieldErrors.message}
                    />
                  </div>

                  {/* OPTIONAL ORDER REFERENCE */}

                  <details className="rounded-xl border border-[#E6DCD6] bg-[#FAF5F2]/60 p-4">
                    <summary className="cursor-pointer text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-4">
                      ¿Tu consulta está relacionada con un pedido?
                    </summary>

                    <div className="mt-4">
                      <label htmlFor="orderId" className={labelClassName}>
                        Referencia del pedido
                        <span className="ml-2 text-xs font-normal text-[#77635B]">
                          Opcional
                        </span>
                      </label>

                      <input
                        id="orderId"
                        name="orderId"
                        type="text"
                        value={form.orderId ?? ""}
                        onChange={updateField}
                        disabled={fieldsDisabled}
                        maxLength={36}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        aria-invalid={Boolean(fieldErrors.orderId)}
                        aria-describedby="orderId-help"
                        placeholder="Referencia de tu pedido"
                        className={getFieldClassName(fieldErrors.orderId)}
                      />

                      <p
                        id="orderId-help"
                        className="mt-2 text-xs leading-5 text-[#77635B]"
                      >
                        Para vincular un pedido, debes tener iniciada la sesión
                        de la cuenta con la que realizaste la compra. Si no
                        tienes una cuenta, deja este campo vacío y explica tu
                        consulta en el mensaje.
                      </p>

                      <FieldError
                        id="orderId-error"
                        message={fieldErrors.orderId}
                      />
                    </div>
                  </details>

                  {/* CLOUDFLARE TURNSTILE */}

                  <div className="border-t border-[#E6DCD6] pt-5">
                    <p className="mb-3 text-xs font-medium uppercase tracking-[0.12em] text-[#77635B]">
                      Verificación de seguridad
                    </p>

                    <div
                      ref={turnstileContainerRef}
                      className="min-w-0 max-w-full"
                    />

                    <div
                      aria-live="polite"
                      className="mt-2 text-xs leading-5 text-[#77635B]"
                    >
                      {securityStatus === "loading" &&
                        "Cargando la verificación de seguridad..."}

                      {securityStatus === "pending" &&
                        "Completa la verificación para continuar."}

                      {securityStatus === "verified" && (
                        <span className="inline-flex items-center gap-1.5 text-[#52694E]">
                          <CheckIcon className="size-4" />
                          Verificación completada
                        </span>
                      )}

                      {securityStatus === "expired" &&
                        "La verificación ha caducado."}

                      {securityStatus === "error" &&
                        "No se pudo cargar o completar la verificación."}
                    </div>

                    {(securityStatus === "error" ||
                      securityStatus === "expired") && (
                      <button
                        type="button"
                        onClick={retrySecurityVerification}
                        disabled={isSubmitting}
                        className="mt-3 rounded-lg border border-[#D8CCC5] px-4 py-2.5 text-xs font-medium transition-colors hover:bg-[#FAF5F2] disabled:opacity-50"
                      >
                        Reintentar verificación
                      </button>
                    )}
                  </div>

                  {/* SUBMIT BUTTON */}

                  <button
                    type="submit"
                    disabled={submitDisabled}
                    className="flex min-h-14 w-full items-center justify-center gap-3 rounded-xl bg-[#3A3531] px-6 py-4 text-sm font-medium tracking-wide text-white transition-colors hover:bg-[#514740] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531] disabled:cursor-not-allowed disabled:bg-[#A99E97]"
                  >
                    {isSubmitting && (
                      <span
                        aria-hidden="true"
                        className="size-4 animate-spin rounded-full border-2 border-white/40 border-t-white motion-reduce:animate-none"
                      />
                    )}

                    {isSubmitting
                      ? "Enviando tu mensaje..."
                      : isRateLimited
                        ? `Espera ${formatWaitTime(remainingSeconds)}`
                        : uncertainSubmission
                          ? "Reintentar envío"
                          : "Enviar mensaje"}

                    {!isSubmitting && !isRateLimited && (
                      <span aria-hidden="true">→</span>
                    )}
                  </button>

                  {/* PRIVACY INFORMATION */}

                  <p className="text-center text-xs leading-6 text-[#77635B]">
                    Utilizamos tus datos únicamente para gestionar y responder a
                    tu consulta. No incluyas contraseñas ni información de pago
                    en tu mensaje.
                  </p>

                  <p className="text-center text-xs text-[#77635B]">
                    * Campos obligatorios
                  </p>
                </form>
              </>
            )}
          </section>
        </div>

        {/* BRAND SIGNATURE */}

        <footer className="mt-16 border-t border-[#E6DCD6] pt-8 text-center">
          <p lang="ar" dir="rtl" className="font-serif text-3xl text-[#77635B]">
            سرور
          </p>

          <p className="mt-3 text-[10px] uppercase tracking-[0.3em] text-[#77635B]">
            SururHome
          </p>

          <p className="mt-3 text-xs tracking-wide text-[#77635B]">
            Hogar · Amor · Significado
          </p>
        </footer>
      </div>
    </main>
  );
}

export default ContactPage;
