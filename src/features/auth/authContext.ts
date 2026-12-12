import { createContext } from "react";

import type { Session, User } from "@supabase/supabase-js";

// ============================================================
// AUTHENTICATION TYPES
// ============================================================

export type UserRole = "customer" | "admin";

/**
 * Verified customer identity returned by the Express backend.
 *
 * Independent from the Supabase shopping cart identity.
 */
export type Customer = {
  id: string;
  email: string;
  name: string;
};

/**
 * Verified administrator identity returned by the Express backend.
 */
export type GithubAdmin = {
  id: string;
  githubId: number;
  login: string;
  role: "admin";
};

// ============================================================
// AUTHENTICATION CONTEXT
// ============================================================

export type AuthContextValue = {
  /**
   * Supabase identity used by existing cart functionality.
   *
   * This identity never grants customer or administrator
   * permissions by itself.
   */
  user: User | null;

  session: Session | null;

  /**
   * Customer identity verified through /api/auth/me.
   */
  customer: Customer | null;

  /**
   * Administrator identity verified through
   * /api/auth/github/me.
   */
  githubAdmin: GithubAdmin | null;

  /**
   * Display role derived from verified backend identities.
   *
   * Backend authorization remains the final authority.
   */
  role: UserRole | null;

  isCustomer: boolean;

  isAdmin: boolean;

  isLoading: boolean;

  isCustomerLoading: boolean;

  isAnonymous: boolean;

  isLoggedIn: boolean;

  /**
   * Customer session verification failed.
   *
   * A network failure must not be confused with a
   * confirmed unauthenticated session.
   */
  customerSessionError: string | null;

  /**
   * Administrator session verification failed.
   */
  adminSessionError: string | null;

  /**
   * Revalidate the customer session with the backend.
   */
  refreshCustomerSession: () => Promise<void>;

  /**
   * Revalidate the administrator session with the backend.
   */
  refreshAdminSession: () => Promise<void>;

  /**
   * Sign out the customer without destroying the cart.
   */
  signOutCustomer: () => Promise<void>;

  /**
   * Sign out authenticated application identities.
   */
  signOut: () => Promise<void>;
};

export const AuthContext = createContext<
  AuthContextValue | undefined
>(undefined);
