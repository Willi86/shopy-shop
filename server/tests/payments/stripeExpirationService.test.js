import test from "node:test";
import assert from "node:assert/strict";

import {
  createStripeExpirationService,
  StripeExpirationError,
} from "../../src/payments/stripeExpirationService.js";

// ============================================================
// 1. TEST FIXTURES
// ============================================================

const ORDER_ID = "20000000-0000-4000-8000-000000000001";

const DIFFERENT_ORDER_ID = "20000000-0000-4000-8000-000000000002";

const SESSION_ID = "cs_test_expiration123";

const EXPIRATION_RPC = "/rest/v1/rpc/reconcile_stripe_expiration";

function createOrder(overrides = {}) {
  return {
    id: ORDER_ID,
    currency: "EUR",
    total_price: 34.9,
    payment_status: "pending",
    order_status: "active",
    stock_deducted: false,
    paid_at: null,

    ...overrides,
  };
}

function createStoredSession(overrides = {}) {
  return {
    order_id: ORDER_ID,
    session_id: SESSION_ID,
    status: "open",

    ...overrides,
  };
}

function createSession(overrides = {}) {
  return {
    object: "checkout.session",
    id: SESSION_ID,
    mode: "payment",
    livemode: false,

    client_reference_id: ORDER_ID,

    metadata: {
      orderId: ORDER_ID,
    },

    currency: "eur",
    amount_total: 3490,

    status: "open",
    payment_status: "unpaid",
    payment_intent: null,

    url: "https://checkout.stripe.com/test",

    ...overrides,
  };
}

function createExpiredSession(overrides = {}) {
  return createSession({
    status: "expired",
    payment_status: "unpaid",
    payment_intent: null,
    url: null,

    ...overrides,
  });
}

function createPaidSession() {
  return createSession({
    status: "complete",
    payment_status: "paid",
    payment_intent: "pi_test_paid123",
    url: null,
  });
}

function createExpirationResult(overrides = {}) {
  return {
    status: "expired",
    orderId: ORDER_ID,
    sessionId: SESSION_ID,
    source: "stripe_api",
    alreadyCancelled: false,

    ...overrides,
  };
}

// ============================================================
// 2. ISOLATED TEST HARNESS
// ============================================================

function createHarness({
  order = createOrder(),

  storedSession = createStoredSession(),

  stripeSessions = [createSession()],

  expirationError = null,

  expirationResult = createExpirationResult(),
} = {}) {
  const calls = {
    database: [],
    retrieve: [],
    expire: [],
    persist: [],
  };

  let retrievalIndex = 0;

  async function paymentDb(path, options) {
    calls.database.push({
      path,
      options,
    });

    if (path.startsWith("/rest/v1/orders?")) {
      return order ? [order] : [];
    }

    if (path.startsWith("/rest/v1/stripe_checkout_sessions?")) {
      return storedSession ? [storedSession] : [];
    }

    if (path === EXPIRATION_RPC) {
      calls.persist.push(JSON.parse(options.body));

      return expirationResult;
    }

    throw new Error(`Unexpected database request: ${path}`);
  }

  const stripe = {
    checkout: {
      sessions: {
        async retrieve(sessionId) {
          calls.retrieve.push(sessionId);

          const index = Math.min(retrievalIndex, stripeSessions.length - 1);

          const response = stripeSessions[index];

          retrievalIndex += 1;

          if (response instanceof Error) {
            throw response;
          }

          return response;
        },

        async expire(sessionId) {
          calls.expire.push(sessionId);

          if (expirationError) {
            throw expirationError;
          }

          return createExpiredSession();
        },
      },
    },
  };

  const service = createStripeExpirationService({
    stripe,
    paymentDb,
  });

  return {
    calls,

    reconcile(overrides = {}) {
      return service.reconcileExpiration({
        orderId: ORDER_ID,
        sessionId: SESSION_ID,
        expireOpenSession: true,

        ...overrides,
      });
    },
  };
}

function assertNoCancellation(harness) {
  assert.equal(harness.calls.expire.length, 0);

  assert.equal(harness.calls.persist.length, 0);
}

// ============================================================
// 3. VALID EXPIRATION
// ============================================================

test("expires an unpaid open session and records verified expiration", async () => {
  const harness = createHarness({
    stripeSessions: [createSession(), createExpiredSession()],
  });

  const result = await harness.reconcile();

  assert.deepEqual(result, {
    status: "expired",
    orderId: ORDER_ID,
    sessionId: SESSION_ID,
    alreadyCancelled: false,
  });

  assert.equal(harness.calls.retrieve.length, 2);

  assert.equal(harness.calls.expire.length, 1);

  assert.equal(harness.calls.persist.length, 1);

  assert.deepEqual(harness.calls.persist[0], {
    p_order_id: ORDER_ID,
    p_session_id: SESSION_ID,
    p_livemode: false,
    p_amount_total: 3490,
    p_currency: "eur",
  });
});

test("records an already expired session without expiring it again", async () => {
  const harness = createHarness({
    stripeSessions: [createExpiredSession()],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "expired");

  assert.equal(harness.calls.expire.length, 0);

  assert.equal(harness.calls.persist.length, 1);
});

test("preserves an already cancelled expiration result", async () => {
  const harness = createHarness({
    order: createOrder({
      order_status: "cancelled",
    }),

    stripeSessions: [createExpiredSession()],

    expirationResult: createExpirationResult({
      alreadyCancelled: true,
    }),
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "expired");

  assert.equal(result.alreadyCancelled, true);
});

test("background reconciliation does not expire an open session", async () => {
  const harness = createHarness();

  const result = await harness.reconcile({
    expireOpenSession: false,
  });

  assert.equal(result.status, "open");

  assertNoCancellation(harness);
});

// ============================================================
// 4. PAID AND REFUNDED ORDER PROTECTION
// ============================================================

test("never expires a paid Stripe session", async () => {
  const harness = createHarness({
    stripeSessions: [createPaidSession()],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "paid");

  assertNoCancellation(harness);
});

test("never expires an already paid local order", async () => {
  const harness = createHarness({
    order: createOrder({
      payment_status: "paid",
      stock_deducted: true,

      paid_at: "2026-12-10T10:00:00.000Z",
    }),
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "processing");

  assertNoCancellation(harness);
});

test("preserves fully refunded orders", async () => {
  const harness = createHarness({
    order: createOrder({
      payment_status: "refunded",
    }),
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "refunded");

  assertNoCancellation(harness);
});

test("preserves partially refunded orders", async () => {
  const harness = createHarness({
    order: createOrder({
      payment_status: "partially_refunded",
    }),
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "partially_refunded");

  assertNoCancellation(harness);
});

test("protects orders whose stock was already deducted", async () => {
  const harness = createHarness({
    order: createOrder({
      stock_deducted: true,
    }),
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "processing");

  assertNoCancellation(harness);
});

test("protects locally completed Stripe sessions", async () => {
  const harness = createHarness({
    storedSession: createStoredSession({
      status: "complete",
    }),
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "processing");

  assertNoCancellation(harness);
});

// ============================================================
// 5. CONCURRENT PAYMENT AND EXPIRATION
// ============================================================

test("protects payment completed during an expiration request", async () => {
  const harness = createHarness({
    stripeSessions: [createSession(), createPaidSession()],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "paid");

  assert.equal(harness.calls.retrieve.length, 2);

  assert.equal(harness.calls.expire.length, 1);

  assert.equal(harness.calls.persist.length, 0);
});

test("rechecks Stripe after a failed expiration request", async () => {
  const harness = createHarness({
    expirationError: new Error("Simulated expiration timeout"),

    stripeSessions: [createSession(), createPaidSession()],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "paid");

  assert.equal(harness.calls.retrieve.length, 2);

  assert.equal(harness.calls.persist.length, 0);
});

test("does not assume expiration succeeded after a timeout", async () => {
  const harness = createHarness({
    expirationError: new Error("Simulated expiration timeout"),

    stripeSessions: [createSession(), createSession()],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "open");

  assert.equal(harness.calls.persist.length, 0);
});

test("records expiration when Stripe confirms it after a timeout", async () => {
  const harness = createHarness({
    expirationError: new Error("Simulated expiration timeout"),

    stripeSessions: [createSession(), createExpiredSession()],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "expired");

  assert.equal(harness.calls.persist.length, 1);
});

test("respects database rejection when payment wins the race", async () => {
  const harness = createHarness({
    stripeSessions: [createExpiredSession()],

    expirationResult: {
      status: "payment_not_cancellable",
    },
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "processing");

  assert.equal(harness.calls.persist.length, 1);
});

// ============================================================
// 6. UNCERTAIN PAYMENT PROTECTION
// ============================================================

test("does not expire an open session with a payment intent", async () => {
  const harness = createHarness({
    stripeSessions: [
      createSession({
        payment_intent: "pi_test_processing123",
      }),
    ],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "processing");

  assertNoCancellation(harness);
});

test("does not cancel an expired session with a payment intent", async () => {
  const harness = createHarness({
    stripeSessions: [
      createExpiredSession({
        payment_intent: "pi_test_processing123",
      }),
    ],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "processing");

  assertNoCancellation(harness);
});

test("does not cancel an expired session that still has a payment URL", async () => {
  const harness = createHarness({
    stripeSessions: [
      createExpiredSession({
        url: "https://checkout.stripe.com/test",
      }),
    ],
  });

  const result = await harness.reconcile();

  assert.equal(result.status, "processing");

  assertNoCancellation(harness);
});

// ============================================================
// 7. PAYMENT IDENTITY VERIFICATION
// ============================================================

test("rejects a Stripe session belonging to another order", async () => {
  const harness = createHarness({
    stripeSessions: [
      createSession({
        client_reference_id: DIFFERENT_ORDER_ID,
      }),
    ],
  });

  await assert.rejects(
    () => harness.reconcile(),

    {
      name: "StripeExpirationError",
      code: "SESSION_VERIFICATION_FAILED",
    },
  );

  assertNoCancellation(harness);
});

test("rejects mismatched payment amounts", async () => {
  const harness = createHarness({
    stripeSessions: [
      createSession({
        amount_total: 100,
      }),
    ],
  });

  await assert.rejects(
    () => harness.reconcile(),

    {
      name: "StripeExpirationError",
      code: "PAYMENT_DETAILS_MISMATCH",
    },
  );

  assertNoCancellation(harness);
});

test("rejects mismatched payment currency", async () => {
  const harness = createHarness({
    stripeSessions: [
      createSession({
        currency: "usd",
      }),
    ],
  });

  await assert.rejects(
    () => harness.reconcile(),

    {
      name: "StripeExpirationError",
      code: "PAYMENT_DETAILS_MISMATCH",
    },
  );

  assertNoCancellation(harness);
});

test("rejects live-mode Stripe sessions", async () => {
  const harness = createHarness({
    stripeSessions: [
      createSession({
        livemode: true,
      }),
    ],
  });

  await assert.rejects(
    () => harness.reconcile(),

    {
      name: "StripeExpirationError",
      code: "SESSION_VERIFICATION_FAILED",
    },
  );

  assertNoCancellation(harness);
});

test("rejects mismatched stored session ownership", async () => {
  const harness = createHarness({
    storedSession: createStoredSession({
      order_id: DIFFERENT_ORDER_ID,
    }),
  });

  await assert.rejects(
    () => harness.reconcile(),

    {
      name: "StripeExpirationError",
      code: "SESSION_OWNERSHIP_MISMATCH",
    },
  );

  assert.equal(harness.calls.retrieve.length, 0);

  assertNoCancellation(harness);
});

// ============================================================
// 8. NETWORK AND DATABASE FAILURES
// ============================================================

test("reports Stripe retrieval failures as retryable", async () => {
  const harness = createHarness({
    stripeSessions: [new Error("Simulated network failure")],
  });

  await assert.rejects(
    () => harness.reconcile(),

    (error) =>
      error instanceof StripeExpirationError &&
      error.code === "STRIPE_UNAVAILABLE" &&
      error.retryable === true,
  );

  assertNoCancellation(harness);
});

test("rejects unverified database expiration results", async () => {
  const harness = createHarness({
    stripeSessions: [createExpiredSession()],

    expirationResult: createExpirationResult({
      source: "unverified",
    }),
  });

  await assert.rejects(
    () => harness.reconcile(),

    (error) =>
      error instanceof StripeExpirationError &&
      error.code === "EXPIRATION_FINALIZATION_FAILED" &&
      error.retryable === true,
  );

  assert.equal(harness.calls.persist.length, 1);
});

test("rejects invalid expiration input before external requests", async () => {
  const harness = createHarness();

  await assert.rejects(
    () =>
      harness.reconcile({
        sessionId: "invalid-session",
      }),

    {
      name: "StripeExpirationError",
      code: "INVALID_EXPIRATION_REQUEST",
    },
  );

  assert.equal(harness.calls.database.length, 0);

  assert.equal(harness.calls.retrieve.length, 0);

  assertNoCancellation(harness);
});
