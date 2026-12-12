import test from "node:test";
import assert from "node:assert/strict";

import { recoverGuestCheckout } from "../../src/payments/guestCheckoutRecovery.js";

// ============================================================
// 1. TEST FIXTURES
// ============================================================
//
// Synthetic identifiers only.
//
// These tests never connect to the real database or Stripe.
// ============================================================

const ATTEMPT_ID = "10000000-0000-4000-8000-000000000001";

const CART_USER_ID = "10000000-0000-4000-8000-000000000002";

const CUSTOMER_A_ID = "10000000-0000-4000-8000-000000000003";

const CUSTOMER_B_ID = "10000000-0000-4000-8000-000000000004";

const ORDER_ID = "10000000-0000-4000-8000-000000000005";

const REPLACEMENT_ID = "10000000-0000-4000-8000-000000000006";

const DIFFERENT_ATTEMPT_ID = "10000000-0000-4000-8000-000000000007";

const TOKEN_HASH = "a".repeat(64);

const REGISTRATION_PATH = "/rest/v1/rpc/register_guest_checkout_replacement";

const SESSION_PATH = "/rest/v1/stripe_checkout_sessions?";

// ============================================================
// 2. TEST HELPERS
// ============================================================

function createInput(overrides = {}) {
  return {
    attemptId: ATTEMPT_ID,
    cartUserId: CART_USER_ID,
    customerId: CUSTOMER_A_ID,
    orderId: ORDER_ID,

    checkoutTokenHash: TOKEN_HASH,

    checkoutTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),

    ...overrides,
  };
}

function registeredResponse(overrides = {}) {
  return {
    status: "registered",

    originalAttemptId: ATTEMPT_ID,

    replacementAttemptId: REPLACEMENT_ID,

    reused: false,

    ...overrides,
  };
}

function expectedReplacement() {
  return {
    status: "guest_replaced",

    originalAttemptId: ATTEMPT_ID,

    replacementAttemptId: REPLACEMENT_ID,
  };
}

function createHarness({
  registrationResult = registeredResponse(),

  sessions = [],
} = {}) {
  const calls = [];

  async function paymentDb(path, options) {
    calls.push({
      path,
      options,
    });

    if (path === REGISTRATION_PATH) {
      return typeof registrationResult === "function"
        ? registrationResult(JSON.parse(options.body))
        : registrationResult;
    }

    if (path.startsWith(SESSION_PATH)) {
      return sessions;
    }

    throw new Error(`Unexpected database request: ${path}`);
  }

  const stripe = {
    checkout: {
      sessions: {
        async retrieve() {
          assert.fail("Unexpected Stripe session retrieval");
        },

        async expire() {
          assert.fail("Unexpected Stripe session expiration");
        },

        async create() {
          assert.fail("Guest recovery must not create a Stripe session");
        },
      },
    },
  };

  return {
    stripe,
    paymentDb,
    calls,

    recover(input = createInput()) {
      return recoverGuestCheckout({
        stripe,
        paymentDb,
        input,
      });
    },
  };
}

// ============================================================
// 3. SUCCESSFUL REPLACEMENT
// ============================================================

test("returns a registered customer-bound replacement", async () => {
  const harness = createHarness();

  const result = await harness.recover();

  assert.deepEqual(result, expectedReplacement());

  assert.equal(harness.calls.length, 1);
});

test("passes the exact customer and checkout authorization to the RPC", async () => {
  const harness = createHarness();

  await harness.recover();

  const request = harness.calls[0];

  assert.equal(request.path, REGISTRATION_PATH);

  assert.equal(request.options.method, "POST");

  assert.deepEqual(JSON.parse(request.options.body), {
    p_cart_user_id: CART_USER_ID,

    p_original_attempt_id: ATTEMPT_ID,

    p_checkout_token_hash: TOKEN_HASH,

    p_target_customer_id: CUSTOMER_A_ID,
  });
});

test("does not expose original order or payment credentials", async () => {
  const harness = createHarness();

  const result = await harness.recover();

  assert.deepEqual(
    Object.keys(result).sort(),
    ["status", "originalAttemptId", "replacementAttemptId"].sort(),
  );

  const serialized = JSON.stringify(result);

  assert.equal(serialized.includes(TOKEN_HASH), false);

  assert.equal(serialized.includes(ORDER_ID), false);

  assert.equal(serialized.includes(CUSTOMER_A_ID), false);
});

// ============================================================
// 4. INVALID AUTHORIZATION
// ============================================================

test("rejects a missing authenticated customer", async () => {
  const harness = createHarness();

  const result = await harness.recover(
    createInput({
      customerId: null,
    }),
  );

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 0);
});

test("rejects an invalid customer identifier", async () => {
  const harness = createHarness();

  const result = await harness.recover(
    createInput({
      customerId: "invalid-customer",
    }),
  );

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 0);
});

test("rejects an invalid checkout token hash", async () => {
  const harness = createHarness();

  const result = await harness.recover(
    createInput({
      checkoutTokenHash: "invalid-hash",
    }),
  );

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 0);
});

test("rejects an invalid original attempt identifier", async () => {
  const harness = createHarness();

  const result = await harness.recover(
    createInput({
      attemptId: "invalid-attempt",
    }),
  );

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 0);
});

test("rejects unexpected input properties", async () => {
  const harness = createHarness();

  const result = await harness.recover(
    createInput({
      paymentStatus: "paid",
    }),
  );

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 0);
});

test("preserves database authorization rejection", async () => {
  const harness = createHarness({
    registrationResult: {
      status: "unauthorized",
    },
  });

  const result = await harness.recover();

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 1);
});

// ============================================================
// 5. EXPIRATION AND UNRESOLVED PAYMENTS
// ============================================================

test("allows a previously registered replacement after token expiration", async () => {
  const harness = createHarness({
    registrationResult: registeredResponse({
      reused: true,
    }),
  });

  const result = await harness.recover(
    createInput({
      checkoutTokenExpiresAt: "2000-01-01T00:00:00.000Z",
    }),
  );

  assert.deepEqual(result, expectedReplacement());

  assert.equal(harness.calls.length, 1);
});

test("does not initiate expiration with expired authorization", async () => {
  const harness = createHarness({
    registrationResult: {
      status: "expiration_not_confirmed",
    },
  });

  const result = await harness.recover(
    createInput({
      checkoutTokenExpiresAt: "2000-01-01T00:00:00.000Z",
    }),
  );

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 1);
});

test("rejects missing expiration authorization", async () => {
  const harness = createHarness({
    registrationResult: {
      status: "expiration_not_confirmed",
    },
  });

  const result = await harness.recover(
    createInput({
      checkoutTokenExpiresAt: null,
    }),
  );

  assert.deepEqual(result, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 1);
});

test("blocks replacement when the original Stripe session is missing", async () => {
  const harness = createHarness({
    registrationResult: {
      status: "expiration_not_confirmed",
    },

    sessions: [],
  });

  const result = await harness.recover();

  assert.deepEqual(result, {
    status: "processing",
  });

  assert.equal(harness.calls.length, 2);

  assert.ok(harness.calls[1].path.startsWith(SESSION_PATH));
});

// ============================================================
// 6. INVALID DATABASE RESPONSES
// ============================================================

test("does not accept a replacement for a different original attempt", async () => {
  const harness = createHarness({
    registrationResult: registeredResponse({
      originalAttemptId: DIFFERENT_ATTEMPT_ID,
    }),
  });

  const result = await harness.recover();

  assert.deepEqual(result, {
    status: "processing",
  });

  assert.equal(harness.calls.length, 2);
});

test("does not accept the original attempt as its own replacement", async () => {
  const harness = createHarness({
    registrationResult: registeredResponse({
      replacementAttemptId: ATTEMPT_ID,
    }),
  });

  const result = await harness.recover();

  assert.deepEqual(result, {
    status: "processing",
  });

  assert.equal(harness.calls.length, 2);
});

test("does not accept unexpected private fields in the RPC response", async () => {
  const harness = createHarness({
    registrationResult: registeredResponse({
      checkoutToken: "private-token",
      sessionId: "cs_test_private",
    }),
  });

  const result = await harness.recover();

  assert.deepEqual(result, {
    status: "processing",
  });

  assert.equal(harness.calls.length, 2);
});

// ============================================================
// 7. REPEATED RECOVERY CONTRACT
// ============================================================

test("returns the same replacement when the RPC reuses it", async () => {
  let registrationCount = 0;

  const harness = createHarness({
    registrationResult() {
      registrationCount += 1;

      return registeredResponse({
        reused: registrationCount > 1,
      });
    },
  });

  const first = await harness.recover();

  const second = await harness.recover();

  assert.deepEqual(first, expectedReplacement());

  assert.deepEqual(second, first);

  assert.equal(registrationCount, 2);
});

// ============================================================
// 8. CUSTOMER B AUTHORIZATION CONTRACT
// ============================================================

test("does not expose a replacement when the RPC rejects another customer", async () => {
  const harness = createHarness({
    registrationResult(body) {
      if (body.p_target_customer_id !== CUSTOMER_A_ID) {
        return {
          status: "unauthorized",
        };
      }

      return registeredResponse({
        reused: true,
      });
    },
  });

  const authorized = await harness.recover();

  const unauthorized = await harness.recover(
    createInput({
      customerId: CUSTOMER_B_ID,
    }),
  );

  assert.deepEqual(authorized, expectedReplacement());

  assert.deepEqual(unauthorized, {
    status: "unauthorized",
  });

  assert.equal(harness.calls.length, 2);
});

// ============================================================
// 9. CONCURRENT SERVICE RESPONSE CONTRACT
// ============================================================
//
// This verifies the JavaScript service contract only.
//
// PostgreSQL locking and transaction concurrency must be
// verified independently using integration tests.
// ============================================================

test("preserves one replacement across concurrent RPC responses", async () => {
  const harness = createHarness({
    registrationResult: registeredResponse({
      reused: true,
    }),
  });

  const results = await Promise.all(
    Array.from({ length: 10 }, () => harness.recover()),
  );

  for (const result of results) {
    assert.deepEqual(result, expectedReplacement());
  }

  const replacementIds = new Set(
    results.map((result) => result.replacementAttemptId),
  );

  assert.equal(replacementIds.size, 1);

  assert.equal(harness.calls.length, 10);
});
