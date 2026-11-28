import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

const TOKEN_BYTES = 32;
const TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

function hashCheckoutToken(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createCheckoutToken() {
  const token = randomBytes(TOKEN_BYTES).toString("hex");

  const tokenHash = hashCheckoutToken(token);

  const expiresAt = new Date(Date.now() + TOKEN_LIFETIME_MS).toISOString();

  return {
    token,
    tokenHash,
    expiresAt,
  };
}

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
