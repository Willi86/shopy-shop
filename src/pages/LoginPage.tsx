import { useState } from "react";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";

import { useAuth } from "../features/auth/useAuth";

// ============================================================
// CONFIGURATION
// ============================================================

const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? "http://localhost:3001" : "")
).replace(/\/+$/, "");

const CURRENT_YEAR = new Date().getFullYear();

type LoginProvider = "google" | "github";

// ============================================================
// SAFE OAUTH ERROR MESSAGES
// ============================================================

function getOAuthErrorMessage(
  value: string | null,
): string | null {
  if (value === null) {
    return null;
  }

  switch (value) {
    case "Google login was cancelled":
    case "GitHub login was cancelled":
    case "access_denied":
      return "Has cancelado el inicio de sesión. Puedes volver a intentarlo cuando quieras.";

    case "Invalid or expired login request":
      return "La solicitud de acceso ha caducado o no es válida. Vuelve a iniciar sesión.";

    case "Your Google email is not verified":
      return "Debes verificar tu correo electrónico en Google antes de continuar.";

    case "Could not sign in with Google":
      return "No hemos podido iniciar sesión con Google. Inténtalo de nuevo.";

    default:
      return "No hemos podido completar el inicio de sesión. Inténtalo de nuevo.";
  }
}

// ============================================================
// ICONS
// ============================================================

function GoogleIcon() {
  return (
    <svg
      aria-hidden="true"
      width="22"
      height="22"
      viewBox="0 0 48 48"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />

      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.27 5.48-4.8 7.18l7.73 6C44.38 38.03 46.98 31.88 46.98 24.55z"
      />

      <path
        fill="#FBBC05"
        d="M10.53 28.59A14.4 14.4 0 0 1 9.75 24c0-1.59.27-3.13.76-4.59l-7.98-6.2A23.86 23.86 0 0 0 0 24c0 3.87.93 7.52 2.56 10.78l7.97-6.19z"
      />

      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.91-5.8l-7.73-6c-2.15 1.45-4.92 2.3-8.18 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

function GithubIcon() {
  return (
    <svg
      aria-hidden="true"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <path d="M12 2C6.477 2 2 6.477 2 12c0 4.418 2.865 8.167 6.839 9.49.5.092.682-.217.682-.482 0-.237-.009-.866-.013-1.7-2.782.604-3.369-1.341-3.369-1.341-.455-1.157-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.004.071 1.532 1.03 1.532 1.03.892 1.529 2.341 1.087 2.91.831.091-.646.349-1.087.635-1.338-2.22-.252-4.555-1.11-4.555-4.943 0-1.091.39-1.984 1.029-2.683-.103-.253-.446-1.27.098-2.646 0 0 .84-.269 2.75 1.025A9.564 9.564 0 0 1 12 6.844a9.58 9.58 0 0 1 2.504.337c1.909-1.294 2.748-1.025 2.748-1.025.546 1.376.202 2.393.1 2.646.64.699 1.028 1.592 1.028 2.683 0 3.842-2.339 4.687-4.566 4.935.359.309.678.919.678 1.852 0 1.336-.012 2.415-.012 2.744 0 .267.18.578.688.48A10.002 10.002 0 0 0 22 12c0-5.523-4.477-10-10-10Z" />
    </svg>
  );
}

function LoadingSpinner() {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5 animate-spin motion-reduce:animate-none"
      viewBox="0 0 24 24"
      fill="none"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        className="stroke-current opacity-25"
        strokeWidth="3"
      />

      <path
        d="M21 12a9 9 0 0 1-9 9"
        className="stroke-current"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="5" y="10" width="14" height="11" rx="2" />

      <path d="M8 10V7a4 4 0 0 1 8 0v3" />

      <path d="M12 14v3" />
    </svg>
  );
}

// ============================================================
// LOGIN PAGE
// ============================================================

function LoginPage() {
  const {
    isAdmin,
    isCustomer,
    isLoading,
    customerSessionError,
    adminSessionError,
  } = useAuth();

  const location = useLocation();

  const adminRequired =
    location.state?.adminRequired === true;

  const [searchParams, setSearchParams] = useSearchParams();

  const oauthError = getOAuthErrorMessage(
    searchParams.get("authError"),
  );

  const [pendingProvider, setPendingProvider] = useState<LoginProvider | null>(
    null,
  );

  const [error, setError] = useState<string | null>(null);

  const isRedirecting = pendingProvider !== null;

  const visibleError =
    error ??
    oauthError ??
    customerSessionError ??
    adminSessionError;

  // ==========================================================
  // AUTHENTICATION
  // ==========================================================

  function handleLogin(provider: LoginProvider) {
    if (isRedirecting || isLoading) {
      return;
    }

    setError(null);

    if (searchParams.has("authError")) {
      const nextParams = new URLSearchParams(searchParams);

      nextParams.delete("authError");

      setSearchParams(nextParams, {
        replace: true,
      });
    }

    setPendingProvider(provider);

    try {
      // OAuth authentication and session creation
      // are handled entirely by the backend.

      window.location.assign(`${API_BASE_URL}/api/auth/${provider}`);
    } catch {
      setPendingProvider(null);

      setError("No se ha podido iniciar sesión. Inténtalo de nuevo.");
    }
  }

  // ==========================================================
  // EXISTING VERIFIED APPLICATION SESSIONS
  // ==========================================================

  /*
   * Customer and administrator authentication are
   * verified by the Express backend.
   *
   * Supabase remains responsible for cart identity.
   *
   * Wait for initial session verification before
   * redirecting to a protected application page.
   */

  if (!isLoading && isAdmin) {
    return <Navigate to="/admin" replace />;
  }

  if (!isLoading && isCustomer && !adminRequired) {
    return <Navigate to="/my-account" replace />;
  }

  // ==========================================================
  // RENDER
  // ==========================================================

  return (
    <main className="relative flex min-h-[calc(100dvh-73px)] items-center justify-center overflow-hidden bg-[#FAF5F2] px-4 py-12 text-[#3A3531] sm:px-6 sm:py-20">
      {/* Decorative background */}

      <div
        aria-hidden="true"
        className="pointer-events-none absolute -left-32 -top-32 h-96 w-96 rounded-full bg-[#F2D3C9]/40 blur-3xl"
      />

      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-40 -right-32 h-105 w-105 rounded-full bg-[#C7D0C5]/40 blur-3xl"
      />

      <div className="relative z-10 w-full max-w-115">
        {/* Brand */}

        <div className="mb-9 text-center">
          <Link
            to="/"
            aria-label="SururHome, inicio"
            className="inline-flex flex-col items-center rounded-xl focus-visible:outline-2 focus-visible:outline-offset-8 focus-visible:outline-[#89776D]"
          >
            <span
              lang="ar"
              dir="rtl"
              className="font-serif text-5xl leading-tight text-[#3A3531]"
            >
              سرور
            </span>

            <span className="mt-2 text-xl font-medium tracking-[0.3em]">
              SURURHOME
            </span>
          </Link>

          <p className="mt-3 text-[10px] font-medium uppercase tracking-[0.25em] text-[#89776D]">
            Hogar · Amor · Significado
          </p>
        </div>

        {/* Login card */}

        <div className="rounded-4xl border border-[#E8DFD9] bg-white p-6 shadow-[0_12px_60px_rgba(58,53,49,0.06)] sm:p-10">
          <header className="text-center">
            <h1 className="font-serif text-4xl font-medium tracking-tight">
              Bienvenido
            </h1>

            <p className="mt-3 text-sm leading-6 text-[#756A63]">
              Un espacio para tus pedidos, tus detalles y tus momentos
              especiales.
            </p>
          </header>

          {/* Customer authentication */}

          <section aria-labelledby="customer-login-heading" className="mt-9">
            <h2 id="customer-login-heading" className="text-sm font-semibold">
              Accede a tu cuenta
            </h2>

            <p className="mt-2 text-sm leading-6 text-[#756A63]">
              Consulta tus pedidos y gestiona tu cuenta de forma sencilla.
            </p>

            <button
              type="button"
              disabled={isRedirecting || isLoading}
              onClick={() => handleLogin("google")}
              aria-busy={pendingProvider === "google"}
              className="mt-5 flex min-h-14 w-full items-center justify-center gap-3 rounded-2xl border border-[#DED5CF] bg-white px-5 py-4 text-sm font-semibold transition hover:border-[#CDB5B1] hover:bg-[#FAF5F2] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#89776D] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pendingProvider === "google" ? (
                <>
                  <LoadingSpinner />
                  Conectando con Google...
                </>
              ) : (
                <>
                  <GoogleIcon />
                  Continuar con Google
                </>
              )}
            </button>
          </section>

          {/* Security information */}

          <div className="mt-5 flex items-center justify-center gap-2 text-xs text-[#756A63]">
            <LockIcon />

            <span>Acceso seguro, sin contraseña propia</span>
          </div>

          {/* Error feedback */}

          {visibleError && !isRedirecting && (
            <div
              role="alert"
              className="mt-5 flex items-start gap-3 rounded-2xl border border-[#E6C7BB] bg-[#FAF0EB] p-4 text-sm leading-6 text-[#754438]"
            >
              <svg
                aria-hidden="true"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="mt-0.5 shrink-0"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 8v4" />
                <path d="M12 16h.01" />
              </svg>

              <div>
                <p className="font-semibold">
                  No se ha completado el acceso
                </p>

                <p className="mt-1">
                  {visibleError}
                </p>
              </div>
            </div>
          )}

          {isLoading && (
            <p
              role="status"
              className="mt-5 text-center text-xs text-[#756A63]"
            >
              Comprobando tu sesión...
            </p>
          )}

          {/* Guest shopping */}

          <div className="mt-8 border-t border-[#E8DFD9] pt-6 text-center">
            <p className="text-sm text-[#756A63]">
              ¿Prefieres seguir sin iniciar sesión?
            </p>

            <Link
              to="/products"
              className="mt-3 inline-flex min-h-11 items-center justify-center rounded-xl px-4 text-sm font-semibold underline decoration-[#CDB5B1] decoration-2 underline-offset-4 transition hover:text-[#89776D]"
            >
              Continuar comprando
            </Link>
          </div>
        </div>

        {/* Administrator authentication */}

        <details open={adminRequired || undefined} className="mt-6 rounded-2xl border border-[#E8DFD9] bg-white/70">
          <summary className="cursor-pointer select-none rounded-2xl px-5 py-4 text-center text-xs font-medium text-[#756A63] transition hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#89776D]">
            Acceso de administración
          </summary>

          <section
            aria-labelledby="admin-login-heading"
            className="border-t border-[#E8DFD9] px-5 pb-5 pt-4"
          >
            <h2 id="admin-login-heading" className="text-sm font-semibold">
              Administración de SururHome
            </h2>

            <p className="mt-2 text-xs leading-5 text-[#756A63]">
              Acceso exclusivo para cuentas de GitHub autorizadas.
            </p>

            <button
              type="button"
              disabled={isRedirecting || isLoading}
              onClick={() => handleLogin("github")}
              aria-busy={pendingProvider === "github"}
              className="mt-4 flex min-h-12 w-full items-center justify-center gap-3 rounded-xl bg-[#3A3531] px-5 py-3 text-sm font-semibold text-white transition hover:bg-[#554A43] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#89776D] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pendingProvider === "github" ? (
                <>
                  <LoadingSpinner />
                  Conectando con GitHub...
                </>
              ) : (
                <>
                  <GithubIcon />
                  Continuar con GitHub
                </>
              )}
            </button>
          </section>
        </details>

        {/* Footer */}

        <p className="mt-8 text-center text-xs leading-5 text-[#89776D]">
          © {CURRENT_YEAR} SururHome
        </p>
      </div>
    </main>
  );
}

export default LoginPage;
