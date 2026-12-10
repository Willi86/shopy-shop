import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { Session } from "@supabase/supabase-js";

import { supabase } from "../../lib/supabase";

import {
  AuthContext,
  type Customer,
  type GithubAdmin,
  type UserRole,
} from "./authContext";

// ============================================================
// 1. CONFIGURATION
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

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================
// 2. RESPONSE VALIDATION
// ============================================================

function parseCustomer(value: unknown): Customer {
  if (
    typeof value !== "object" ||
    value === null ||
    !("id" in value) ||
    !("email" in value) ||
    !("name" in value)
  ) {
    throw new Error("Invalid customer session response.");
  }

  if (
    typeof value.id !== "string" ||
    !UUID_PATTERN.test(value.id) ||
    typeof value.email !== "string" ||
    value.email.trim().length === 0 ||
    typeof value.name !== "string"
  ) {
    throw new Error("Invalid customer identity.");
  }

  return {
    id: value.id,
    email: value.email,
    name: value.name,
  };
}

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

// ============================================================
// 3. BACKEND SESSION REQUESTS
// ============================================================

async function getVerifiedSession<T>(
  path: string,
  parser: (value: unknown) => T,
  signal: AbortSignal,
): Promise<T | null> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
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
    throw new Error("Session verification failed.");
  }

  const data: unknown = await response.json();

  return parser(data);
}

async function getCustomer(signal: AbortSignal): Promise<Customer | null> {
  return getVerifiedSession("/api/auth/me", parseCustomer, signal);
}

async function getGithubAdmin(
  signal: AbortSignal,
): Promise<GithubAdmin | null> {
  return getVerifiedSession("/api/auth/github/me", parseGithubAdmin, signal);
}

async function logoutBackendSession(path: string): Promise<void> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    throw new Error("Session logout failed.");
  }
}

// ============================================================
// 4. AUTHENTICATION PROVIDER
// ============================================================

export function AuthProvider({ children }: AuthProviderProps) {
  // Supabase identity: shopping cart.
  const [session, setSession] = useState<Session | null>(null);

  // Express identity: Google customer.
  const [customer, setCustomer] = useState<Customer | null>(null);

  // Express identity: GitHub administrator.
  const [githubAdmin, setGithubAdmin] = useState<GithubAdmin | null>(null);

  const [isSupabaseLoading, setIsSupabaseLoading] = useState(true);

  const [isCustomerLoading, setIsCustomerLoading] = useState(true);

  const [isAdminLoading, setIsAdminLoading] = useState(true);

  const [customerSessionError, setCustomerSessionError] = useState<
    string | null
  >(null);

  const [adminSessionError, setAdminSessionError] = useState<string | null>(
    null,
  );

  const mountedRef = useRef(false);

  const signingOutRef = useRef(false);

  const customerLogoutRef = useRef<Promise<void> | null>(null);

  const customerRequestRef = useRef<AbortController | null>(null);

  const adminRequestRef = useRef<AbortController | null>(null);

  // ==========================================================
  // 5. DERIVED AUTHENTICATION STATE
  // ==========================================================

  const user = session?.user ?? null;

  const isAnonymous = user?.is_anonymous === true;

  const isCustomer = customer !== null;

  const isAdmin = githubAdmin !== null;

  const role: UserRole | null = isAdmin
    ? "admin"
    : isCustomer
      ? "customer"
      : null;

  const isLoggedIn = isCustomer || isAdmin;

  const isLoading = isSupabaseLoading || isCustomerLoading || isAdminLoading;

  // ==========================================================
  // 6. CUSTOMER SESSION VERIFICATION
  // ==========================================================

  const refreshCustomerSession = useCallback(async (): Promise<void> => {
    if (
      !mountedRef.current ||
      signingOutRef.current ||
      customerLogoutRef.current
    ) {
      return;
    }

    customerRequestRef.current?.abort();

    const controller = new AbortController();

    customerRequestRef.current = controller;

    function isCurrentRequest(): boolean {
      return (
        mountedRef.current &&
        !controller.signal.aborted &&
        !signingOutRef.current &&
        !customerLogoutRef.current &&
        customerRequestRef.current === controller
      );
    }

    try {
      const verifiedCustomer = await getCustomer(controller.signal);

      if (!isCurrentRequest()) {
        return;
      }

      setCustomer(verifiedCustomer);

      setCustomerSessionError(null);
    } catch {
      if (!isCurrentRequest()) {
        return;
      }

      // Fail closed when identity cannot be verified.
      setCustomer(null);

      setCustomerSessionError(
        "No hemos podido verificar tu sesión. Inténtalo de nuevo.",
      );
    } finally {
      if (isCurrentRequest()) {
        customerRequestRef.current = null;

        setIsCustomerLoading(false);
      }
    }
  }, []);

  // ==========================================================
  // 7. ADMINISTRATOR SESSION VERIFICATION
  // ==========================================================

  const refreshAdminSession = useCallback(async (): Promise<void> => {
    if (!mountedRef.current || signingOutRef.current) {
      return;
    }

    adminRequestRef.current?.abort();

    const controller = new AbortController();

    adminRequestRef.current = controller;

    function isCurrentRequest(): boolean {
      return (
        mountedRef.current &&
        !controller.signal.aborted &&
        !signingOutRef.current &&
        adminRequestRef.current === controller
      );
    }

    try {
      const admin = await getGithubAdmin(controller.signal);

      if (!isCurrentRequest()) {
        return;
      }

      setGithubAdmin(admin);

      setAdminSessionError(null);
    } catch {
      if (!isCurrentRequest()) {
        return;
      }

      // Never grant unverified administrator access.
      setGithubAdmin(null);

      setAdminSessionError(
        "No se ha podido verificar la sesión de administración.",
      );
    } finally {
      if (isCurrentRequest()) {
        adminRequestRef.current = null;

        setIsAdminLoading(false);
      }
    }
  }, []);

  // ==========================================================
  // 8. INITIALIZE AUTHENTICATION
  // ==========================================================

  useEffect(() => {
    mountedRef.current = true;

    const initialVerificationId = window.setTimeout(() => {
      if (mountedRef.current && !signingOutRef.current) {
        void refreshCustomerSession();

        void refreshAdminSession();
      }
    }, 0);

    /*
     * Supabase remains responsible for the cart identity.
     *
     * A Supabase session must never be interpreted as
     * proof of a Google customer or GitHub administrator
     * session.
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

      customerRequestRef.current?.abort();

      adminRequestRef.current?.abort();

      customerRequestRef.current = null;

      adminRequestRef.current = null;

      subscription.unsubscribe();
    };
  }, [refreshCustomerSession, refreshAdminSession]);

  // ==========================================================
  // 9. SESSION REVALIDATION
  // ==========================================================

  useEffect(() => {
    function handleWindowFocus() {
      if (customer !== null || customerSessionError !== null) {
        void refreshCustomerSession();
      }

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
     * Periodically revalidate authenticated sessions.
     *
     * Ordinary guest visitors do not generate recurring
     * authentication verification requests.
     */

    const intervalId =
      customer !== null || githubAdmin !== null
        ? window.setInterval(() => {
            if (document.visibilityState === "visible") {
              handleWindowFocus();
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
  }, [
    customer,
    githubAdmin,
    customerSessionError,
    adminSessionError,
    refreshCustomerSession,
    refreshAdminSession,
  ]);

  // ==========================================================
  // 10. CUSTOMER LOGOUT
  // ==========================================================

  const signOutCustomer = useCallback(async (): Promise<void> => {
    if (customerLogoutRef.current) {
      return customerLogoutRef.current;
    }

    customerRequestRef.current?.abort();

    customerRequestRef.current = null;

    const operation = (async () => {
      try {
        await logoutBackendSession("/api/auth/logout");

        if (mountedRef.current) {
          setCustomer(null);

          setCustomerSessionError(null);
        }
      } catch {
        throw new Error(
          "No hemos podido cerrar tu sesión. Inténtalo de nuevo.",
        );
      } finally {
        if (mountedRef.current) {
          setIsCustomerLoading(false);
        }
      }
    })();

    customerLogoutRef.current = operation;

    try {
      await operation;
    } finally {
      customerLogoutRef.current = null;
    }
  }, []);

  // ==========================================================
  // 11. GLOBAL APPLICATION LOGOUT
  // ==========================================================

  async function signOut(): Promise<void> {
    if (signingOutRef.current) {
      return;
    }

    signingOutRef.current = true;

    customerRequestRef.current?.abort();

    adminRequestRef.current?.abort();

    customerRequestRef.current = null;

    adminRequestRef.current = null;

    const errors: string[] = [];

    try {
      if (
        customer ||
        customerSessionError ||
        customerLogoutRef.current ||
        isCustomerLoading
      ) {
        try {
          await signOutCustomer();
        } catch {
          errors.push("No se ha podido cerrar la sesión de cliente.");
        }
      }

      if (githubAdmin || adminSessionError || isAdminLoading) {
        try {
          await logoutBackendSession("/api/auth/github/logout");

          if (mountedRef.current) {
            setGithubAdmin(null);

            setAdminSessionError(null);
          }
        } catch {
          errors.push("No se ha podido cerrar la sesión de administración.");
        }
      }

      /*
       * IMPORTANT:
       *
       * Do not call supabase.auth.signOut() here.
       *
       * Supabase owns the independent shopping cart
       * identity. Destroying that session could make
       * the cart unavailable after customer logout.
       *
       * Do not clear localStorage or sessionStorage.
       * Existing checkout recovery data must survive.
       */

      if (errors.length > 0) {
        throw new Error(errors.join(" "));
      }
    } finally {
      signingOutRef.current = false;

      if (mountedRef.current) {
        setIsCustomerLoading(false);

        setIsAdminLoading(false);
      }
    }
  }

  // ==========================================================
  // 12. AUTHENTICATION CONTEXT
  // ==========================================================

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        customer,
        githubAdmin,
        role,
        isCustomer,
        isAdmin,
        isLoading,
        isCustomerLoading,
        isAnonymous,
        isLoggedIn,
        customerSessionError,
        adminSessionError,
        refreshCustomerSession,
        refreshAdminSession,
        signOutCustomer,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
