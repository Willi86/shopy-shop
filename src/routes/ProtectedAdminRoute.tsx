import type { ReactNode } from "react";

import { Link, Navigate, useLocation } from "react-router";

import { useAuth } from "../features/auth/useAuth";

// ============================================================
// TYPES
// ============================================================

type ProtectedAdminRouteProps = {
  children: ReactNode;
};

// ============================================================
// PROTECTED ADMINISTRATOR ROUTE
// ============================================================

function ProtectedAdminRoute({ children }: ProtectedAdminRouteProps) {
  const {
    githubAdmin,
    isAdmin,
    isLoading,
    adminSessionError,
    refreshAdminSession,
  } = useAuth();

  const location = useLocation();

  // ==========================================================
  // SESSION LOADING
  // ==========================================================

  if (isLoading) {
    return (
      <main
        aria-busy="true"
        className="flex min-h-[65dvh] items-center justify-center bg-[#FAF5F2] px-4 py-16"
      >
        <div role="status" className="w-full max-w-sm text-center">
          <div className="mx-auto h-10 w-10 animate-spin rounded-full border-2 border-[#E8DFD9] border-t-[#89776D] motion-reduce:animate-none" />

          <h1 className="mt-6 text-lg font-semibold text-[#3A3531]">
            Verificando sesión
          </h1>

          <p className="mt-2 text-sm text-[#756A63]">
            Comprobando el acceso de administración.
          </p>
        </div>
      </main>
    );
  }

  // ==========================================================
  // BACKEND UNAVAILABLE
  // ==========================================================

  if (adminSessionError) {
    return (
      <main className="flex min-h-[65dvh] items-center justify-center bg-[#FAF5F2] px-4 py-16">
        <section
          aria-labelledby="admin-error-title"
          className="w-full max-w-md rounded-3xl border border-[#E8DFD9] bg-white p-8 text-center shadow-sm"
        >
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#EED4BB] text-[#654A30]">
            <svg
              aria-hidden="true"
              width="26"
              height="26"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="9" />

              <path d="M12 8v4" />

              <path d="M12 16h.01" />
            </svg>
          </div>

          <p className="mt-6 text-xs font-semibold uppercase tracking-[0.2em] text-[#89776D]">
            SururHome · Administración
          </p>

          <h1
            id="admin-error-title"
            className="mt-3 text-2xl font-semibold text-[#3A3531]"
          >
            No se ha podido verificar el acceso
          </h1>

          <p role="alert" className="mt-3 text-sm leading-6 text-[#756A63]">
            {adminSessionError} Comprueba tu conexión e inténtalo de nuevo.
          </p>

          <div className="mt-7 flex flex-col gap-3">
            <button
              type="button"
              onClick={() => {
                void refreshAdminSession();
              }}
              className="min-h-12 rounded-xl bg-[#3A3531] px-5 py-3 text-sm font-semibold text-white transition hover:bg-[#554A43] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#89776D]"
            >
              Volver a intentar
            </button>

            <Link
              to="/"
              className="inline-flex min-h-12 items-center justify-center rounded-xl border border-[#DED5CF] px-5 py-3 text-sm font-semibold text-[#3A3531] transition hover:bg-[#FAF5F2]"
            >
              Volver a la tienda
            </Link>
          </div>
        </section>
      </main>
    );
  }

  // ==========================================================
  // GITHUB ADMINISTRATOR REQUIRED
  // ==========================================================

  if (!isAdmin || githubAdmin === null || githubAdmin.role !== "admin") {
    return (
      <Navigate
        to="/login"
        replace
        state={{
          from: location.pathname,
          adminRequired: true,
        }}
      />
    );
  }

  // ==========================================================
  // AUTHORIZED ADMINISTRATOR
  // ==========================================================

  return children;
}

export default ProtectedAdminRoute;
