import { z } from "zod";

import {
  createPaymentReconciliationService,
  PaymentReconciliationError,
} from "./paymentReconciliationService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_MAX_PAGES = 5;

const INITIAL_DELAY_MS = 5_000;
const MAX_RUN_DURATION_MS = 45_000;
const ERROR_LOG_INTERVAL_MS = 300_000;
const MAX_ERROR_LOG_ENTRIES = 1_000;

// ============================================================
// 2. VALIDATION
// ============================================================

const candidateSchema = z.object({
  order_id: z.uuid(),

  session_id: z
    .string()
    .max(255)
    .regex(/^cs_test_[a-zA-Z0-9]+$/),

  status: z.string(),
});

const configurationSchema = z.object({
  intervalMs: z.number().int().min(15_000).max(900_000),

  batchSize: z.number().int().min(1).max(50),

  maxPages: z.number().int().min(1).max(20),
});

// ============================================================
// 3. DATABASE CANDIDATE DISCOVERY
// ============================================================

async function findCandidates({ paymentDb, batchSize, cursor }) {
  const response = await paymentDb(
    "/rest/v1/rpc/get_payment_reconciliation_candidates",
    {
      method: "POST",

      body: JSON.stringify({
        p_limit: batchSize,
        p_after_order_id: cursor,
      }),
    },
  );

  const candidates = z.array(candidateSchema).max(batchSize).parse(response);

  const uniqueOrders = new Set();

  for (const candidate of candidates) {
    if (uniqueOrders.has(candidate.order_id)) {
      throw new Error("Duplicate reconciliation candidate");
    }

    uniqueOrders.add(candidate.order_id);
  }

  return candidates;
}

// ============================================================
// 4. WORKER FACTORY
// ============================================================

export function createPaymentReconciliationWorker({
  stripe,
  paymentDb,

  intervalMs = DEFAULT_INTERVAL_MS,

  batchSize = DEFAULT_BATCH_SIZE,

  maxPages = DEFAULT_MAX_PAGES,
}) {
  const configuration = configurationSchema.parse({
    intervalMs,
    batchSize,
    maxPages,
  });

  const paymentReconciliation = createPaymentReconciliationService({
    stripe,
    paymentDb,
  });

  const recentErrors = new Map();

  let timer = null;
  let started = false;
  let activeRun = null;
  let cursor = null;
  let generation = 0;
  let lastRun = null;

  // ==========================================================
  // 5. RATE-LIMITED ERROR LOGGING
  // ==========================================================

  function logCandidateError(candidate, error) {
    const code =
      error instanceof PaymentReconciliationError
        ? error.code
        : "UNEXPECTED_ERROR";

    const key = `${candidate.order_id}:${code}`;
    const now = Date.now();

    const previousLog = recentErrors.get(key);

    if (
      previousLog !== undefined &&
      now - previousLog < ERROR_LOG_INTERVAL_MS
    ) {
      return;
    }

    if (recentErrors.size >= MAX_ERROR_LOG_ENTRIES) {
      const oldestKey = recentErrors.keys().next().value;

      if (oldestKey !== undefined) {
        recentErrors.delete(oldestKey);
      }
    }

    recentErrors.set(key, now);

    console.error("Background payment reconciliation failed", {
      orderId: candidate.order_id,
      code,

      errorType: error instanceof Error ? error.name : "UnknownError",

      retryable:
        error instanceof PaymentReconciliationError ? error.retryable : true,
    });
  }

  function pruneErrorHistory() {
    const now = Date.now();

    for (const [key, timestamp] of recentErrors) {
      if (now - timestamp >= ERROR_LOG_INTERVAL_MS) {
        recentErrors.delete(key);
      }
    }
  }

  // ==========================================================
  // 6. PROCESS INDIVIDUAL PAYMENT
  // ==========================================================

  async function processCandidate(candidate, statistics) {
    statistics.checked += 1;

    try {
      const result = await paymentReconciliation.reconcilePayment({
        orderId: candidate.order_id,

        sessionId: candidate.session_id,
      });

      if (
        result.orderId !== candidate.order_id ||
        result.sessionId !== candidate.session_id
      ) {
        throw new Error("Unexpected reconciliation identity");
      }

      switch (result.status) {
        case "paid": {
          statistics.paid += 1;

          console.info("Background payment reconciliation completed", {
            orderId: candidate.order_id,

            paymentStatus: result.paymentResult?.status,

            cartStatus: result.cartResult?.status,
          });

          break;
        }

        case "pending":
        case "processing": {
          statistics.pending += 1;
          break;
        }

        case "expired":
        case "failed":
        case "cancelled": {
          statistics.inactive += 1;
          break;
        }

        case "refunded":
        case "partially_refunded": {
          statistics.refunded += 1;
          break;
        }

        default: {
          throw new Error("Unexpected reconciliation status");
        }
      }
    } catch (error) {
      statistics.errors += 1;

      logCandidateError(candidate, error);
    }
  }

  // ==========================================================
  // 7. BOUNDED RECONCILIATION RUN
  // ==========================================================

  async function executeRun(shouldContinue) {
    const startedAt = Date.now();

    const statistics = {
      checked: 0,
      paid: 0,
      pending: 0,
      inactive: 0,
      refunded: 0,
      errors: 0,
      pages: 0,
    };

    function canContinue() {
      return shouldContinue() && Date.now() - startedAt < MAX_RUN_DURATION_MS;
    }

    pruneErrorHistory();

    for (let page = 0; page < configuration.maxPages; page += 1) {
      if (!canContinue()) {
        break;
      }

      const candidates = await findCandidates({
        paymentDb,

        batchSize: configuration.batchSize,

        cursor,
      });

      statistics.pages += 1;

      if (candidates.length === 0) {
        cursor = null;
        break;
      }

      let processedEntirePage = true;

      for (const candidate of candidates) {
        if (!canContinue()) {
          processedEntirePage = false;
          break;
        }

        await processCandidate(candidate, statistics);

        // Failed candidates are revisited on a
        // subsequent pass through the queue.

        cursor = candidate.order_id;
      }

      if (!processedEntirePage) {
        break;
      }

      if (candidates.length < configuration.batchSize) {
        cursor = null;
        break;
      }
    }

    const result = {
      ...statistics,

      durationMs: Date.now() - startedAt,

      completedAt: new Date().toISOString(),
    };

    lastRun = result;

    if (result.paid > 0) {
      console.info("Payment reconciliation batch finished", result);
    }

    return result;
  }

  // ==========================================================
  // 8. PREVENT OVERLAPPING EXECUTION
  // ==========================================================

  function runOnce({ scheduled = false } = {}) {
    if (activeRun) {
      return activeRun;
    }

    const currentGeneration = generation;

    const shouldContinue = () =>
      !scheduled || (started && generation === currentGeneration);

    activeRun = executeRun(shouldContinue).finally(() => {
      activeRun = null;
    });

    return activeRun;
  }

  // ==========================================================
  // 9. BACKGROUND SCHEDULER
  // ==========================================================

  function scheduleNext(delayMs, currentGeneration) {
    if (!started || generation !== currentGeneration) {
      return;
    }

    if (timer !== null) {
      clearTimeout(timer);
    }

    timer = setTimeout(async () => {
      timer = null;

      if (!started || generation !== currentGeneration) {
        return;
      }

      try {
        await runOnce({
          scheduled: true,
        });
      } catch (error) {
        console.error("Payment reconciliation worker failed", {
          errorType: error instanceof Error ? error.name : "UnknownError",
        });
      } finally {
        if (started && generation === currentGeneration) {
          scheduleNext(
            configuration.intervalMs,

            currentGeneration,
          );
        }
      }
    }, delayMs);

    timer.unref?.();
  }

  // ==========================================================
  // 10. START WORKER
  // ==========================================================

  function start() {
    if (started || activeRun) {
      return false;
    }

    started = true;
    generation += 1;

    console.info("Payment reconciliation worker started", {
      intervalMs: configuration.intervalMs,

      batchSize: configuration.batchSize,

      maxPages: configuration.maxPages,
    });

    scheduleNext(
      INITIAL_DELAY_MS,

      generation,
    );

    return true;
  }

  // ==========================================================
  // 11. STOP WORKER
  // ==========================================================

  async function stop() {
    started = false;
    generation += 1;

    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }

    if (activeRun) {
      try {
        await activeRun;
      } catch {
        // Worker shutdown must not fail because
        // an individual reconciliation run failed.
      }
    }
  }

  // ==========================================================
  // 12. WORKER STATUS
  // ==========================================================

  function getStatus() {
    return {
      started,

      running: activeRun !== null,

      intervalMs: configuration.intervalMs,

      batchSize: configuration.batchSize,

      maxPages: configuration.maxPages,

      lastRun: lastRun === null ? null : { ...lastRun },
    };
  }

  return Object.freeze({
    start,
    stop,
    runOnce,
    getStatus,
  });
}
