import { Router } from "express";
import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

// ============================================================
// CONFIGURATION
// ============================================================

const router = Router();

const SESSION_COOKIE = "sururhome_admin_session";
const STATE_COOKIE = "sururhome_github_state";

const STATE_MAX_AGE = 10 * 60 * 1000;
const SESSION_MAX_AGE = 8 * 60 * 60 * 1000;

const REQUEST_TIMEOUT_MS = 8000;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// ============================================================
// VALIDATION
// ============================================================

const githubTokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string(),
  scope: z.string().optional(),
});

const githubProfileSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
});

const adminRecordSchema = z.object({
  id: z.uuid(),
  github_id: z.number().int().positive(),
  github_login: z.string().min(1),
});

const sessionRecordSchema = z.object({
  id: z.uuid(),
  admin_id: z.uuid(),
  expires_at: z.string(),
  revoked_at: z.string().nullable(),
});

// ============================================================
// ENVIRONMENT
// ============================================================

function isProduction() {
  return process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
}

function getFrontendUrl() {
  return new URL(process.env.FRONTEND_ORIGIN ?? "http://localhost:5173").origin;
}

function getConfig() {
  const config = {
    clientId: process.env.GITHUB_CLIENT_ID,

    clientSecret: process.env.GITHUB_CLIENT_SECRET,

    callbackUrl: process.env.GITHUB_CALLBACK_URL,

    allowedIds: process.env.ADMIN_GITHUB_IDS,

    frontendUrl: getFrontendUrl(),

    supabaseUrl: process.env.SUPABASE_URL?.replace(/\/$/, ""),

    supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY,

    sessionSecret: process.env.ADMIN_SESSION_SECRET,
  };

  if (
    !config.clientId ||
    !config.clientSecret ||
    !config.callbackUrl ||
    !config.allowedIds ||
    !config.supabaseUrl ||
    !config.supabaseKey ||
    !config.sessionSecret ||
    !TOKEN_PATTERN.test(config.sessionSecret)
  ) {
    throw new Error("Administrator authentication configuration is invalid");
  }

  const allowedIds = config.allowedIds
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (
    allowedIds.length === 0 ||
    allowedIds.some((value) => !/^[1-9]\d*$/.test(value))
  ) {
    throw new Error("Administrator GitHub ID allowlist is invalid");
  }

  return {
    ...config,
    allowedIds,
  };
}

function isAllowedAdmin(githubId) {
  return getConfig().allowedIds.includes(String(githubId));
}

// ============================================================
// COOKIE MANAGEMENT
// ============================================================

function baseCookieOptions() {
  return {
    httpOnly: true,

    secure: isProduction(),

    // Preserve compatibility with the current
    // cross-site production deployment.
    sameSite: isProduction() ? "none" : "lax",

    path: "/",
  };
}

function cookieOptions(maxAge) {
  return {
    ...baseCookieOptions(),
    maxAge,
  };
}

function readCookie(req, name) {
  const matches = (req.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));

  // Reject ambiguous duplicate cookies.
  if (matches.length !== 1) {
    return null;
  }

  return matches[0].slice(name.length + 1);
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, baseCookieOptions());

  // Remove the previous JWT-based cookie.
  res.clearCookie("github_admin_session", baseCookieOptions());
}

function preventCaching(res) {
  res.setHeader("Cache-Control", "no-store");
}

// ============================================================
// SESSION TOKEN SECURITY
// ============================================================

function createSessionToken() {
  return randomBytes(32).toString("hex");
}

function hashSessionToken(token) {
  const config = getConfig();

  return createHmac("sha256", Buffer.from(config.sessionSecret, "hex"))
    .update(token, "utf8")
    .digest("hex");
}

function matchesState(expected, actual) {
  if (
    typeof expected !== "string" ||
    typeof actual !== "string" ||
    !TOKEN_PATTERN.test(expected) ||
    !TOKEN_PATTERN.test(actual)
  ) {
    return false;
  }

  return timingSafeEqual(
    Buffer.from(expected, "hex"),
    Buffer.from(actual, "hex"),
  );
}

// ============================================================
// CSRF PROTECTION
// ============================================================

function hasTrustedOrigin(req) {
  const origin = req.headers.origin;

  if (typeof origin !== "string") {
    return false;
  }

  return origin === getFrontendUrl();
}

function validateMutationOrigin(req, res) {
  if (SAFE_METHODS.has(req.method)) {
    return true;
  }

  if (!hasTrustedOrigin(req)) {
    res.status(403).json({
      error: "El origen de la solicitud no está autorizado.",
      code: "INVALID_REQUEST_ORIGIN",
    });

    return false;
  }

  return true;
}

// ============================================================
// HTTP REQUEST HELPERS
// ============================================================

async function githubRequest(url, options = {}) {
  const response = await fetch(url, {
    ...options,

    headers: {
      Accept: "application/vnd.github+json",

      "X-GitHub-Api-Version": "2022-11-28",

      ...options.headers,
    },

    cache: "no-store",

    redirect: "error",

    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`GitHub request failed: ${response.status}`);
  }

  return response.json();
}

async function supabaseRequest(path, options = {}) {
  const config = getConfig();

  const headers = {
    apikey: config.supabaseKey,

    "Content-Type": "application/json",

    ...options.headers,
  };

  if (!config.supabaseKey.startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${config.supabaseKey}`;
  }

  const response = await fetch(`${config.supabaseUrl}/rest/v1/${path}`, {
    ...options,

    headers,

    cache: "no-store",

    redirect: "error",

    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Supabase request failed: ${response.status}`);
  }

  const body = await response.text();

  return body ? JSON.parse(body) : null;
}

function redirectWithError(res, message) {
  const url = new URL("/login", getFrontendUrl());

  url.searchParams.set("authError", message);

  return res.redirect(url.toString());
}

function logError(operation, error) {
  console.error("Administrator authentication operation failed", {
    operation,

    errorName: error instanceof Error ? error.name : "UnknownError",
  });
}

// ============================================================
// ADMINISTRATOR IDENTITY
// ============================================================

async function findOrCreateAdmin(profile) {
  if (!isAllowedAdmin(profile.id)) {
    throw new Error("GitHub account is not authorized");
  }

  const params = new URLSearchParams({
    on_conflict: "github_id",

    select: "id,github_id,github_login",
  });

  const rows = await supabaseRequest(`github_admins?${params.toString()}`, {
    method: "POST",

    headers: {
      Prefer: "resolution=merge-duplicates,return=representation",
    },

    body: JSON.stringify({
      github_id: profile.id,

      github_login: profile.login,
    }),
  });

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error("Invalid administrator record");
  }

  return adminRecordSchema.parse(rows[0]);
}

async function findAdminById(adminId) {
  const params = new URLSearchParams({
    id: `eq.${adminId}`,

    select: "id,github_id,github_login",

    limit: "1",
  });

  const rows = await supabaseRequest(`github_admins?${params.toString()}`);

  if (!Array.isArray(rows) || rows.length === 0) {
    return null;
  }

  return adminRecordSchema.parse(rows[0]);
}

// ============================================================
// SESSION CREATION
// ============================================================

async function createAdminSession(adminId) {
  const token = createSessionToken();

  const tokenHash = hashSessionToken(token);

  const params = new URLSearchParams({
    select: "id,admin_id,expires_at,revoked_at",
  });

  const rows = await supabaseRequest(
    `github_admin_sessions?${params.toString()}`,
    {
      method: "POST",

      headers: {
        Prefer: "return=representation",
      },

      body: JSON.stringify({
        admin_id: adminId,

        token_hash: tokenHash,
      }),
    },
  );

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error("Administrator session could not be created");
  }

  const session = sessionRecordSchema.parse(rows[0]);

  const expiresAt = Date.parse(session.expires_at);

  const remainingTime = expiresAt - Date.now();

  if (
    session.admin_id !== adminId ||
    session.revoked_at !== null ||
    !Number.isFinite(expiresAt) ||
    remainingTime <= 0
  ) {
    throw new Error("Invalid administrator session");
  }

  return {
    token,

    maxAge: Math.min(SESSION_MAX_AGE, remainingTime),
  };
}

// ============================================================
// SESSION VERIFICATION
// ============================================================

async function getAdminFromSession(req) {
  const token = readCookie(req, SESSION_COOKIE);

  if (!token || !TOKEN_PATTERN.test(token)) {
    return null;
  }

  const tokenHash = hashSessionToken(token);

  const params = new URLSearchParams({
    token_hash: `eq.${tokenHash}`,

    revoked_at: "is.null",

    expires_at: `gt.${new Date().toISOString()}`,

    select: "id,admin_id,expires_at,revoked_at",

    limit: "1",
  });

  const rows = await supabaseRequest(
    `github_admin_sessions?${params.toString()}`,
  );

  if (!Array.isArray(rows) || rows.length === 0) {
    return null;
  }

  const session = sessionRecordSchema.parse(rows[0]);

  const expiresAt = Date.parse(session.expires_at);

  if (
    session.revoked_at !== null ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  ) {
    return null;
  }

  const admin = await findAdminById(session.admin_id);

  if (!admin || !isAllowedAdmin(admin.github_id)) {
    return null;
  }

  return {
    admin,
    session,
  };
}

// ============================================================
// SESSION REVOCATION
// ============================================================

async function revokeAdminSession(req) {
  const token = readCookie(req, SESSION_COOKIE);

  if (!token || !TOKEN_PATTERN.test(token)) {
    return;
  }

  const tokenHash = hashSessionToken(token);

  const params = new URLSearchParams({
    token_hash: `eq.${tokenHash}`,

    revoked_at: "is.null",
  });

  await supabaseRequest(`github_admin_sessions?${params.toString()}`, {
    method: "PATCH",

    headers: {
      Prefer: "return=minimal",
    },

    body: JSON.stringify({
      revoked_at: new Date().toISOString(),
    }),
  });
}

// ============================================================
// ADMINISTRATOR MIDDLEWARE
// ============================================================

export async function requireGithubAdmin(req, res, next) {
  preventCaching(res);

  if (!validateMutationOrigin(req, res)) {
    return;
  }

  try {
    const result = await getAdminFromSession(req);

    if (!result) {
      return res.status(401).json({
        error: "Se requiere una sesión de administrador.",

        code: "ADMIN_AUTH_REQUIRED",
      });
    }

    // Preserve compatibility with existing
    // administrator order routes.
    res.locals.githubAdmin = result.admin;

    res.locals.githubAdminSessionId = result.session.id;

    return next();
  } catch (error) {
    logError("verify_admin_session", error);

    return res.status(503).json({
      error: "No se ha podido verificar la sesión de administrador.",

      code: "ADMIN_AUTH_UNAVAILABLE",
    });
  }
}

// ============================================================
// GET /api/auth/github
// Begin GitHub OAuth authorization.
// ============================================================

router.get("/github", (_req, res) => {
  preventCaching(res);

  try {
    const config = getConfig();

    const state = randomBytes(32).toString("hex");

    res.cookie(STATE_COOKIE, state, cookieOptions(STATE_MAX_AGE));

    const githubUrl = new URL("https://github.com/login/oauth/authorize");

    githubUrl.searchParams.set("client_id", config.clientId);

    githubUrl.searchParams.set("redirect_uri", config.callbackUrl);

    githubUrl.searchParams.set("response_type", "code");

    githubUrl.searchParams.set("scope", "read:user");

    githubUrl.searchParams.set("state", state);

    return res.redirect(githubUrl.toString());
  } catch (error) {
    logError("start_github_oauth", error);

    return res.status(503).json({
      error: "El acceso con GitHub no está disponible en este momento.",

      code: "GITHUB_AUTH_UNAVAILABLE",
    });
  }
});

// ============================================================
// GET /api/auth/github/callback
// Complete GitHub OAuth authorization.
// ============================================================

router.get("/github/callback", async (req, res) => {
  preventCaching(res);

  res.setHeader("Referrer-Policy", "no-referrer");

  const expectedState = readCookie(req, STATE_COOKIE);

  res.clearCookie(STATE_COOKIE, baseCookieOptions());

  if (!matchesState(expectedState, req.query.state)) {
    return redirectWithError(
      res,
      "La solicitud de acceso ha caducado o no es válida.",
    );
  }

  if (
    req.query.error ||
    typeof req.query.code !== "string" ||
    req.query.code.length === 0 ||
    req.query.code.length > 2048
  ) {
    return redirectWithError(res, "El acceso con GitHub ha sido cancelado.");
  }

  try {
    const config = getConfig();

    const tokenData = githubTokenSchema.parse(
      await githubRequest("https://github.com/login/oauth/access_token", {
        method: "POST",

        headers: {
          Accept: "application/json",

          "Content-Type": "application/x-www-form-urlencoded",
        },

        body: new URLSearchParams({
          client_id: config.clientId,

          client_secret: config.clientSecret,

          code: req.query.code,

          redirect_uri: config.callbackUrl,
        }),
      }),
    );

    const profile = githubProfileSchema.parse(
      await githubRequest("https://api.github.com/user", {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
        },
      }),
    );

    if (!isAllowedAdmin(profile.id)) {
      return redirectWithError(
        res,
        "Esta cuenta no está autorizada como administrador.",
      );
    }

    const admin = await findOrCreateAdmin(profile);

    // Revoke the current browser session before
    // issuing a new session token.
    await revokeAdminSession(req);

    const session = await createAdminSession(admin.id);

    clearSessionCookie(res);

    res.cookie(SESSION_COOKIE, session.token, cookieOptions(session.maxAge));

    return res.redirect(new URL("/admin", config.frontendUrl).toString());
  } catch (error) {
    logError("github_oauth_callback", error);

    return redirectWithError(res, "No se ha podido iniciar sesión con GitHub.");
  }
});

// ============================================================
// GET /api/auth/github/me
// Return the authenticated administrator.
// ============================================================

router.get("/github/me", async (req, res) => {
  preventCaching(res);

  try {
    const result = await getAdminFromSession(req);

    if (!result) {
      return res.status(204).end();
    }

    const { admin } = result;

    return res.status(200).json({
      id: admin.id,

      githubId: admin.github_id,

      login: admin.github_login,

      role: "admin",
    });
  } catch (error) {
    logError("get_current_admin", error);

    return res.status(503).json({
      error: "No se ha podido verificar la sesión.",

      code: "ADMIN_AUTH_UNAVAILABLE",
    });
  }
});

// ============================================================
// POST /api/auth/github/logout
// Revoke the session and remove its cookie.
// ============================================================

router.post("/github/logout", async (req, res) => {
  preventCaching(res);

  if (!validateMutationOrigin(req, res)) {
    return;
  }

  try {
    await revokeAdminSession(req);

    clearSessionCookie(res);

    return res.status(204).end();
  } catch (error) {
    logError("revoke_admin_session", error);

    return res.status(503).json({
      error: "No se ha podido cerrar la sesión. Inténtalo de nuevo.",

      code: "ADMIN_LOGOUT_FAILED",
    });
  }
});

export default router;
