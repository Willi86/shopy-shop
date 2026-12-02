import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { Session } from "@supabase/supabase-js";

import { supabase } from "../../lib/supabase";

import { AuthContext, type GithubAdmin, type UserRole } from "./authContext";

// ============================================================
// CONFIGURATION
// ============================================================

type AuthProviderProps = {
  children: ReactNode;
};

const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? "http://localhost:3001" : "")
).replace(/\/+$/, "");

const REQUEST_TIMEOUT_MS = 10_000;

const SESSION_REFRESH_INTERVAL_MS = 60_000;

// ============================================================
// GITHUB ADMINISTRATOR SESSION
// ============================================================

function parseGithubAdmin(value: unknown): GithubAdmin {
  if (
    typeof value !== "object" ||
    value === null ||
    !("id" in value) ||
    !("githubId" in value) ||
    !("login" in value) ||
    !("role" in value)
  ) {
    throw new Error("Invalid administrator session response.");
  }

  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.githubId !== "number" ||
    !Number.isSafeInteger(value.githubId) ||
    value.githubId <= 0 ||
    typeof value.login !== "string" ||
    value.login.length === 0 ||
    value.role !== "admin"
  ) {
    throw new Error("Invalid administrator identity.");
  }

  return {
    id: value.id,
    githubId: value.githubId,
    login: value.login,
    role: "admin",
  };
}

async function getGithubAdmin(
  signal?: AbortSignal,
): Promise<GithubAdmin | null> {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;

  const response = await fetch(`${API_BASE_URL}/api/auth/github/me`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    signal: requestSignal,
    headers: {
      Accept: "application/json",
    },
  });

  if (
    response.status === 204 ||
    response.status === 401 ||
    response.status === 403
  ) {
    return null;
  }

  if (!response.ok) {
    throw new Error("Administrator session verification failed.");
  }

  const data: unknown = await response.json();

  return parseGithubAdmin(data);
}

// ============================================================
// AUTHENTICATION PROVIDER
// ============================================================

export function AuthProvider({ children }: AuthProviderProps) {
  const [session, setSession] = useState<Session | null>(null);

  const [githubAdmin, setGithubAdmin] = useState<GithubAdmin | null>(null);

  const [isSupabaseLoading, setIsSupabaseLoading] = useState(true);

  const [isAdminLoading, setIsAdminLoading] = useState(true);

  const [adminSessionError, setAdminSessionError] = useState<string | null>(
    null,
  );

  const mountedRef = useRef(false);

  const signingOutRef = useRef(false);

  const adminRequestRef = useRef<AbortController | null>(null);

  // ==========================================================
  // DERIVED AUTHENTICATION STATE
  // ==========================================================

  const user = session?.user ?? null;

  const isAnonymous = user?.is_anonymous === true;

  const isAdmin = githubAdmin !== null;

  const hasSupabaseIdentity = user !== null && !isAnonymous;

  const role: UserRole | null = isAdmin
    ? "admin"
    : hasSupabaseIdentity
      ? "customer"
      : null;

  const isLoggedIn = isAdmin || hasSupabaseIdentity;

  const isLoading = isSupabaseLoading || isAdminLoading;

  // ==========================================================
  // ADMINISTRATOR SESSION VERIFICATION
  // ==========================================================

  const refreshAdminSession = useCallback(async (): Promise<void> => {
    if (!mountedRef.current || signingOutRef.current) {
      return;
    }

    // Cancel any previous verification request.

    adminRequestRef.current?.abort();

    const controller = new AbortController();

    adminRequestRef.current = controller;

    try {
      const admin = await getGithubAdmin(controller.signal);

      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        signingOutRef.current ||
        adminRequestRef.current !== controller
      ) {
        return;
      }

      setGithubAdmin(admin);

      setAdminSessionError(null);
    } catch {
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        signingOutRef.current ||
        adminRequestRef.current !== controller
      ) {
        return;
      }

      // Fail closed. An unverified session must
      // never grant administrator permissions.

      setGithubAdmin(null);

      setAdminSessionError(
        "No se ha podido verificar la sesión de administración.",
      );
    } finally {
      if (
        !controller.signal.aborted &&
        mountedRef.current &&
        !signingOutRef.current &&
        adminRequestRef.current === controller
      ) {
        adminRequestRef.current = null;

        setIsAdminLoading(false);
      }
    }
  }, []);

  // ==========================================================
  // INITIALIZE AUTHENTICATION
  // ==========================================================

  useEffect(() => {
    mountedRef.current = true;

    /*
     * Schedule the initial external session verification
     * outside the synchronous effect execution.
     *
     * Loading state is already initialized to true,
     * so no synchronous state update is necessary.
     *
     * The scheduled callback can be cancelled during
     * unmounting and React StrictMode cleanup.
     */

    const initialVerificationId = window.setTimeout(() => {
      if (mountedRef.current && !signingOutRef.current) {
        void refreshAdminSession();
      }
    }, 0);

    /*
     * Supabase authentication is independent from GitHub.
     *
     * INITIAL_SESSION provides the existing local session
     * when the subscription is initialized.
     *
     * No profile lookup is performed here.
     */

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!mountedRef.current) {
        return;
      }

      setSession(nextSession);

      setIsSupabaseLoading(false);
    });

    return () => {
      mountedRef.current = false;

      window.clearTimeout(initialVerificationId);

      adminRequestRef.current?.abort();

      adminRequestRef.current = null;

      subscription.unsubscribe();
    };
  }, [refreshAdminSession]);

  // ==========================================================
  // ADMINISTRATOR SESSION REVALIDATION
  // ==========================================================

  useEffect(() => {
    function handleWindowFocus() {
      if (githubAdmin !== null || adminSessionError !== null) {
        void refreshAdminSession();
      }
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "visible") {
        handleWindowFocus();
      }
    }

    window.addEventListener("focus", handleWindowFocus);

    document.addEventListener("visibilitychange", handleVisibilityChange);

    /*
     * Periodically revalidate an active administrator
     * session while the page is visible.
     *
     * Ordinary visitors do not generate recurring
     * administrator verification requests.
     */

    const intervalId =
      githubAdmin !== null
        ? window.setInterval(() => {
            if (document.visibilityState === "visible") {
              void refreshAdminSession();
            }
          }, SESSION_REFRESH_INTERVAL_MS)
        : null;

    return () => {
      window.removeEventListener("focus", handleWindowFocus);

      document.removeEventListener("visibilitychange", handleVisibilityChange);

      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
    };
  }, [githubAdmin, adminSessionError, refreshAdminSession]);

  // ==========================================================
  // SIGN OUT
  // ==========================================================

  async function signOut(): Promise<void> {
    if (signingOutRef.current) {
      return;
    }

    signingOutRef.current = true;

    adminRequestRef.current?.abort();

    adminRequestRef.current = null;

    const errors: string[] = [];

    try {
      /*
       * Revoke the backend administrator session.
       *
       * The HttpOnly session cookie cannot be
       * manipulated directly by frontend JavaScript.
       */

      if (githubAdmin || adminSessionError) {
        try {
          const response = await fetch(
            `${API_BASE_URL}/api/auth/github/logout`,
            {
              method: "POST",
              credentials: "include",
              cache: "no-store",
              signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
              headers: {
                Accept: "application/json",
              },
            },
          );

          if (!response.ok) {
            throw new Error("Administrator logout failed.");
          }

          if (mountedRef.current) {
            setGithubAdmin(null);

            setAdminSessionError(null);
          }
        } catch {
          errors.push(
            "No se ha podido cerrar la sesión de administración. Inténtalo de nuevo.",
          );
        }
      }

      /*
       * Preserve anonymous cart sessions.
       *
       * Signing out an administrator should not
       * unnecessarily destroy the guest cart identity.
       */

      if (session && !session.user.is_anonymous) {
        try {
          const { error } = await supabase.auth.signOut({
            scope: "local",
          });

          if (error) {
            throw error;
          }

          if (mountedRef.current) {
            setSession(null);
          }
        } catch {
          errors.push("No se ha podido cerrar la sesión local.");
        }
      }

      if (errors.length > 0) {
        throw new Error(errors.join(" "));
      }
    } finally {
      signingOutRef.current = false;

      if (mountedRef.current) {
        setIsAdminLoading(false);
      }
    }
  }

  // ==========================================================
  // CONTEXT
  // ==========================================================

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        role,
        githubAdmin,
        isAdmin,
        isLoading,
        isAnonymous,
        isLoggedIn,
        adminSessionError,
        refreshAdminSession,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
