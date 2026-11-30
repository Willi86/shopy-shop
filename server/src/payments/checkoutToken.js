import {
  randomBytes,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const TOKEN_BYTES = 32;

const TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TOKEN_NAMESPACE = "sururhome:checkout:v1";

// ============================================================
// 2. TOKEN HASHING
// ============================================================

function hashCheckoutToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

// ============================================================
// 3. TOKEN SIGNING SECRET
// ============================================================

function getCheckoutTokenSecret() {
  const secret = process.env.CHECKOUT_TOKEN_SECRET;

  if (typeof secret !== "string" || !TOKEN_PATTERN.test(secret)) {
    throw new Error("CHECKOUT_TOKEN_SECRET is missing or invalid");
  }

  return Buffer.from(secret, "hex");
}

// ============================================================
// 4. BUILD CHECKOUT AUTHORIZATION
// ============================================================

function buildCheckoutAuthorization(token) {
  return {
    token,

    tokenHash: hashCheckoutToken(token),

    expiresAt: new Date(Date.now() + TOKEN_LIFETIME_MS).toISOString(),
  };
}

// ============================================================
// 5. ORIGINAL RANDOM CHECKOUT TOKEN
// ============================================================

export function createCheckoutToken() {
  const token = randomBytes(TOKEN_BYTES).toString("hex");

  return buildCheckoutAuthorization(token);
}

// ============================================================
// 6. RECOVERABLE CHECKOUT TOKEN
// ============================================================

export function createRecoverableCheckoutToken({
  attemptId,
  cartId,
  cartUserId,
  requestHash,
}) {
  if (
    typeof attemptId !== "string" ||
    !UUID_PATTERN.test(attemptId) ||
    typeof cartId !== "string" ||
    !UUID_PATTERN.test(cartId) ||
    typeof cartUserId !== "string" ||
    !UUID_PATTERN.test(cartUserId) ||
    typeof requestHash !== "string" ||
    !TOKEN_PATTERN.test(requestHash)
  ) {
    throw new Error("Invalid checkout attempt information");
  }

  const secret = getCheckoutTokenSecret();

  const tokenPayload = JSON.stringify([
    TOKEN_NAMESPACE,
    attemptId.toLowerCase(),
    cartId.toLowerCase(),
    cartUserId.toLowerCase(),
    requestHash,
  ]);

  const token = createHmac("sha256", secret)
    .update(tokenPayload, "utf8")
    .digest("hex");

  return buildCheckoutAuthorization(token);
}

// ============================================================
// 7. VERIFY CHECKOUT TOKEN
// ============================================================

export function verifyCheckoutToken({ token, tokenHash, expiresAt }) {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    return false;
  }

  if (typeof tokenHash !== "string" || !TOKEN_PATTERN.test(tokenHash)) {
    return false;
  }

  if (typeof expiresAt !== "string") {
    return false;
  }

  const expirationTime = Date.parse(expiresAt);

  if (!Number.isFinite(expirationTime) || expirationTime <= Date.now()) {
    return false;
  }

  const providedHash = hashCheckoutToken(token);

  return timingSafeEqual(
    Buffer.from(providedHash, "hex"),
    Buffer.from(tokenHash, "hex"),
  );
}
