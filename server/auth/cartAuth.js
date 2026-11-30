import { createClient } from "@supabase/supabase-js";
import { z } from "zod";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const uuidSchema = z.uuid();

let supabaseAuthClient = null;

function getSupabaseAuthClient() {
  if (supabaseAuthClient) {
    return supabaseAuthClient;
  }

  const supabaseUrl = process.env.SUPABASE_URL;

  const supabaseKey =
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error("Supabase authentication configuration is missing");
  }

  supabaseAuthClient = createClient(supabaseUrl, supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  return supabaseAuthClient;
}

// ============================================================
// 2. EXTRACT CART AUTHORIZATION
// ============================================================

function readCartAccessToken(req) {
  const authorization = req.get("authorization");

  if (typeof authorization !== "string") {
    return null;
  }

  const match = /^Bearer ([^\s]+)$/i.exec(authorization);

  if (!match) {
    return null;
  }

  const token = match[1];

  if (typeof token !== "string" || token.length > 8192) {
    return null;
  }

  return token;
}

// ============================================================
// 3. VERIFY SUPABASE CART IDENTITY
// ============================================================

export async function requireCartUser(req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  const accessToken = readCartAccessToken(req);

  if (!accessToken) {
    return res.status(401).json({
      code: "CART_AUTH_REQUIRED",
      error: "Cart authentication is required",
    });
  }

  try {
    const supabase = getSupabaseAuthClient();

    const { data, error } = await supabase.auth.getUser(accessToken);

    if (error) {
      if (
        error.status === 400 ||
        error.status === 401 ||
        error.status === 403
      ) {
        return res.status(401).json({
          code: "CART_AUTH_INVALID",
          error: "Invalid or expired cart session",
        });
      }

      console.error("Cart authentication service unavailable", {
        status: error.status ?? null,
      });

      return res.status(503).json({
        code: "CART_AUTH_UNAVAILABLE",
        error: "Cart authentication is unavailable",
      });
    }

    const user = data.user;

    if (!user || !uuidSchema.safeParse(user.id).success) {
      return res.status(401).json({
        code: "CART_AUTH_INVALID",
        error: "Invalid cart identity",
      });
    }

    // Only the verified Supabase user ID is trusted.
    // Never accept a cart owner ID from the request body.

    res.locals.cartUserId = user.id;

    return next();
  } catch (error) {
    console.error("Cart authentication failed", {
      errorName: error instanceof Error ? error.name : "UnknownError",
    });

    return res.status(503).json({
      code: "CART_AUTH_UNAVAILABLE",
      error: "Could not verify cart authentication",
    });
  }
}
