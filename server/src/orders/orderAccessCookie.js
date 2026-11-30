import { z } from "zod";

import { isValidOrderAccessToken } from "./orderAccessToken.js";

const orderIdSchema = z.uuid();

const COOKIE_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

function isProduction() {
  return process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);
}

function getCookieName(orderId) {
  const validatedOrderId = orderIdSchema.parse(orderId);

  return `sururhome_order_${validatedOrderId}`;
}

function getCookieOptions() {
  return {
    httpOnly: true,
    secure: isProduction(),
    sameSite: "lax",
    path: "/api/orders",
  };
}

export function setOrderAccessCookie(res, orderId, accessToken) {
  if (!isValidOrderAccessToken(accessToken)) {
    throw new TypeError("Invalid order access token");
  }

  res.cookie(getCookieName(orderId), accessToken, {
    ...getCookieOptions(),
    maxAge: COOKIE_MAX_AGE_MS,
  });
}

export function readOrderAccessCookie(req, orderId) {
  const cookieName = getCookieName(orderId);

  const cookies = req.headers.cookie;

  if (typeof cookies !== "string") {
    return null;
  }

  const matchingCookies = cookies
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`));

  if (matchingCookies.length !== 1) {
    return null;
  }

  const token = matchingCookies[0].slice(cookieName.length + 1);

  return isValidOrderAccessToken(token) ? token : null;
}

export function clearOrderAccessCookie(res, orderId) {
  res.clearCookie(getCookieName(orderId), getCookieOptions());
}
