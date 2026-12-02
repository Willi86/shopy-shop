import { createContext } from "react";

import type { Session, User } from "@supabase/supabase-js";

// ============================================================
// AUTHENTICATION TYPES
// ============================================================

export type UserRole = "customer" | "admin";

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
   * This identity never grants administrator permissions.
   */
  user: User | null;

  session: Session | null;

  /**
   * Administrator permissions are derived exclusively
   * from a verified backend GitHub session.
   */
  role: UserRole | null;

  githubAdmin: GithubAdmin | null;

  isAdmin: boolean;

  isLoading: boolean;

  isAnonymous: boolean;

  isLoggedIn: boolean;

  /**
   * Indicates that the administrator session could
   * not be verified because the backend was unavailable.
   */
  adminSessionError: string | null;

  /**
   * Revalidate the administrator session with the backend.
   */
  refreshAdminSession: () => Promise<void>;

  signOut: () => Promise<void>;
};

export const AuthContext = createContext<
  AuthContextValue | undefined
>(undefined);
