import { randomBytes, createHash } from "node:crypto";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

// ============================================================
// 2. TOKEN VALIDATION
// ============================================================

export function isValidOrderAccessToken(value) {
  return (
    typeof value === "string" &&
    value.length === TOKEN_BYTES * 2 &&
    TOKEN_PATTERN.test(value)
  );
}

// ============================================================
// 3. TOKEN HASHING
// ============================================================

export function hashOrderAccessToken(token) {
  if (!isValidOrderAccessToken(token)) {
    throw new TypeError("Invalid order access token");
  }

  return createHash("sha256").update(token, "utf8").digest("hex");
}

// ============================================================
// 4. SECURE TOKEN GENERATION
// ============================================================

export function createOrderAccessToken() {
  const token = randomBytes(TOKEN_BYTES).toString("hex");

  const tokenHash = hashOrderAccessToken(token);

  return {
    token,
    tokenHash,
  };
}
