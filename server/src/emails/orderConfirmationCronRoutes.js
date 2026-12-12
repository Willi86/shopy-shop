import { Router } from "express";
import { timingSafeEqual } from "node:crypto";

import { processOrderConfirmation } from "./orderConfirmationWorker.js";

const SECRET_PATTERN = /^[a-f0-9]{64}$/;

function isAuthorized(authorization, secret) {
  if (
    typeof authorization !== "string" ||
    typeof secret !== "string" ||
    !SECRET_PATTERN.test(secret)
  ) {
    return false;
  }

  const match = /^Bearer ([a-f0-9]{64})$/.exec(authorization);

  if (!match) {
    return false;
  }

  return timingSafeEqual(
    Buffer.from(match[1], "hex"),
    Buffer.from(secret, "hex"),
  );
}

export function createOrderConfirmationCronRouter({
  paymentDb,
  processConfirmation = processOrderConfirmation,
  secret = process.env.ORDER_CONFIRMATION_CRON_SECRET,
} = {}) {
  if (typeof paymentDb !== "function") {
    throw new TypeError("paymentDb must be a function");
  }

  if (typeof processConfirmation !== "function") {
    throw new TypeError("processConfirmation must be a function");
  }

  const router = Router();

  router.post("/internal/jobs/order-confirmations", async (req, res) => {
    res.set("Cache-Control", "no-store");

    if (typeof secret !== "string" || !SECRET_PATTERN.test(secret)) {
      return res.status(503).json({
        error: "JOB_UNAVAILABLE",
      });
    }

    if (!isAuthorized(req.get("authorization"), secret)) {
      return res.status(401).json({
        error: "UNAUTHORIZED",
      });
    }

    try {
      const result = await processConfirmation({
        paymentDb,
      });

      if (!result || typeof result.status !== "string") {
        throw new Error("Invalid email processor result");
      }

      return res.status(200).json({
        ok: true,
        status: result.status,
      });
    } catch (error) {
      console.error("[ORDER CONFIRMATION CRON] Processing failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });

      return res.status(500).json({
        error: "JOB_PROCESSING_FAILED",
      });
    }
  });

  return router;
}
