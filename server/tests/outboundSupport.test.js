import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";

import express from "express";

import { createAdminSupportRouter } from "../src/admin/adminSupportRoutes.js";

import {
  createEmailPayload,
  sendPreparedEmail,
} from "../src/integrations/emailAdapter.js";

// ============================================================
// 1. ISOLATED TEST CONFIGURATION
// ============================================================

const ADMIN_ID = randomUUID();

const OTHER_ADMIN_ID = randomUUID();

const TICKET_ID = randomUUID();

const CUSTOMER_EMAIL = "customer@example.com";

const INBOUND_EMAIL = "support@example.com";

const TEST_API_KEY = "re_outbound_test_only";

const TEST_SECRET = randomBytes(32).toString("hex");

const PROVIDER_ID = randomUUID();

const REPLY_MESSAGE = "Gracias por contactar con SururHome.";

const RESEND_URL = "https://api.resend.com/emails";

const REPLY_PATH = `/api/admin/support/tickets/${TICKET_ID}/reply`;

const environment = {
  RESEND_API_KEY: TEST_API_KEY,
  SUPPORT_REPLY_TOKEN_SECRET: TEST_SECRET,
  SUPPORT_FROM_EMAIL: "hello@example.com",
  SUPPORT_REPLY_TO: INBOUND_EMAIL,
  SUPPORT_INBOUND_EMAIL: INBOUND_EMAIL,
  EMAIL_FROM: "SururHome <hello@example.com>",
};

const originalEnvironment = Object.fromEntries(
  Object.keys(environment).map((key) => [key, process.env[key]]),
);

const originalFetch = globalThis.fetch;

const httpFetch = originalFetch.bind(globalThis);

let server;
let baseUrl;
let state;

// ============================================================
// 2. FIXTURES
// ============================================================

function createTicket(overrides = {}) {
  const now = new Date().toISOString();

  return {
    id: TICKET_ID,
    ticket_number: 4,
    customer_name: "Cliente de prueba",
    customer_email: CUSTOMER_EMAIL,
    subject: "Consulta sobre regalos",
    status: "open",
    priority: "normal",
    user_id: null,
    order_id: null,
    assigned_to: null,
    created_at: now,
    updated_at: now,
    resolved_at: null,
    closed_at: null,
    last_message_at: now,
    ...overrides,
  };
}

function createState() {
  return {
    ticket: createTicket(),
    messages: [],
    databaseCalls: [],
    providerCalls: [],
    acceptedEmails: new Map(),
    replyTokenHash: null,
    providerStatus: 200,
    providerNetworkFailure: false,
    invalidProviderResponse: false,
    failSentUpdate: false,
    rejectTokenRegistration: false,
  };
}

function expectedReplyToken() {
  return createHmac("sha256", Buffer.from(TEST_SECRET, "hex"))
    .update(`sururhome:support:reply:v1:${TICKET_ID}`, "utf8")
    .digest("hex");
}

function expectedReplyTokenHash() {
  return createHash("sha256")
    .update(expectedReplyToken(), "utf8")
    .digest("hex");
}

// ============================================================
// 3. SIMULATED POSTGREST FILTERS
// ============================================================

function matchesFilters(row, params) {
  for (const [key, value] of params) {
    if (key === "select" || key === "limit" || key === "order") {
      continue;
    }

    assert.ok(value.startsWith("eq."), `Unexpected filter: ${key}=${value}`);

    if (String(row[key]) !== value.slice(3)) {
      return false;
    }
  }

  return true;
}

function selectRows(rows, params) {
  const columns = params.get("select");

  const limit = Number(params.get("limit") ?? rows.length);

  return rows.slice(0, limit).map((row) => {
    if (!columns || columns === "*") {
      return structuredClone(row);
    }

    return structuredClone(
      Object.fromEntries(
        columns.split(",").map((column) => [column, row[column]]),
      ),
    );
  });
}

// ============================================================
// 4. SIMULATED DATABASE
// ============================================================

async function paymentDb(path, options = {}) {
  const method = options.method ?? "GET";

  const body = options.body ? JSON.parse(options.body) : null;

  state.databaseCalls.push({
    path,
    method,
    body,
  });

  const url = new URL(path, "https://database.example.com");

  const params = url.searchParams;

  // ----------------------------------------------------------
  // REGISTER SECURE REPLY TOKEN
  // ----------------------------------------------------------

  if (url.pathname === "/rest/v1/rpc/register_support_reply_token") {
    assert.equal(method, "POST");

    assert.equal(body.p_ticket_id, TICKET_ID);

    assert.equal(body.p_reply_token_hash, expectedReplyTokenHash());

    if (state.rejectTokenRegistration) {
      return false;
    }

    if (
      state.replyTokenHash &&
      state.replyTokenHash !== body.p_reply_token_hash
    ) {
      return false;
    }

    state.replyTokenHash = body.p_reply_token_hash;

    return true;
  }

  // ----------------------------------------------------------
  // SUPPORT TICKETS
  // ----------------------------------------------------------

  if (url.pathname === "/rest/v1/support_tickets") {
    const rows = state.ticket ? [state.ticket] : [];

    const matched = rows.filter((row) => matchesFilters(row, params));

    if (method === "GET") {
      return selectRows(matched, params);
    }

    if (method === "PATCH") {
      for (const row of matched) {
        Object.assign(row, body);
      }

      return selectRows(matched, params);
    }
  }

  // ----------------------------------------------------------
  // SUPPORT MESSAGES
  // ----------------------------------------------------------

  if (url.pathname === "/rest/v1/support_ticket_messages") {
    if (method === "GET") {
      return selectRows(
        state.messages.filter((row) => matchesFilters(row, params)),
        params,
      );
    }

    if (method === "POST") {
      const existing = state.messages.find(
        (row) => row.reply_request_id === body.reply_request_id,
      );

      if (existing) {
        throw new Error("Simulated unique constraint violation");
      }

      const message = {
        id: randomUUID(),
        created_at: new Date().toISOString(),
        email_provider_id: null,
        email_sent_at: null,
        email_error_code: null,
        email_last_attempt_at: null,
        ...structuredClone(body),
      };

      state.messages.push(message);

      return selectRows([message], params);
    }

    if (method === "PATCH") {
      if (state.failSentUpdate && body.email_delivery_status === "sent") {
        throw new Error("Simulated database update failure");
      }

      const matched = state.messages.filter((row) =>
        matchesFilters(row, params),
      );

      for (const row of matched) {
        Object.assign(row, structuredClone(body));
      }

      return selectRows(matched, params);
    }
  }

  throw new Error(`Unexpected database operation: ${method} ${path}`);
}

// ============================================================
// 5. SIMULATED RESEND API
// ============================================================

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

async function mockProviderFetch(input, options = {}) {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;

  // Prevent every unexpected external request.

  assert.equal(url, RESEND_URL);

  assert.equal(options.method, "POST");

  assert.equal(options.headers.Authorization, `Bearer ${TEST_API_KEY}`);

  assert.equal(options.headers["Content-Type"], "application/json");

  assert.equal(options.redirect, "error");

  const key = options.headers["Idempotency-Key"];

  assert.ok(key);

  const payload = JSON.parse(options.body);

  state.providerCalls.push({
    key,
    payload,
    rawBody: options.body,
  });

  if (state.providerNetworkFailure) {
    throw new Error("Simulated network failure");
  }

  if (state.providerStatus !== 200) {
    return jsonResponse(
      { error: "Simulated provider rejection" },
      state.providerStatus,
    );
  }

  if (state.invalidProviderResponse) {
    return jsonResponse({
      unexpected: true,
    });
  }

  // Simulate provider idempotency.
  // Same key and payload return the original ID.

  const previous = state.acceptedEmails.get(key);

  if (previous) {
    if (previous.rawBody !== options.body) {
      return jsonResponse({ error: "Idempotency conflict" }, 409);
    }

    return jsonResponse({
      id: previous.id,
    });
  }

  state.acceptedEmails.set(key, {
    id: PROVIDER_ID,
    rawBody: options.body,
  });

  return jsonResponse({
    id: PROVIDER_ID,
  });
}

// ============================================================
// 6. TEST-ONLY AUTHENTICATION
// ============================================================

// This middleware exists exclusively in the isolated
// test server. Production authentication is unchanged.

function requireTestAdmin(req, res, next) {
  const adminId = req.get("x-test-admin-id");

  if (!adminId) {
    return res.status(401).json({
      code: "ADMIN_AUTH_REQUIRED",
    });
  }

  res.locals.githubAdmin = {
    id: adminId,
  };

  next();
}

// ============================================================
// 7. HTTP HELPERS
// ============================================================

async function sendReply({
  requestId = randomUUID(),
  message = REPLY_MESSAGE,
  adminId = ADMIN_ID,
  path = REPLY_PATH,
} = {}) {
  const headers = {
    "Content-Type": "application/json",
  };

  if (adminId) {
    headers["x-test-admin-id"] = adminId;
  }

  const response = await httpFetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      requestId,
      message,
    }),
    signal: AbortSignal.timeout(5000),
  });

  return {
    status: response.status,
    body: await response.json(),
    requestId,
  };
}

function assertStatus(result, expected) {
  assert.equal(result.status, expected, JSON.stringify(result.body));
}

async function getMessages() {
  const response = await httpFetch(
    `${baseUrl}/api/admin/support/tickets/${TICKET_ID}/messages`,
    {
      headers: {
        "x-test-admin-id": ADMIN_ID,
      },
      signal: AbortSignal.timeout(5000),
    },
  );

  return {
    status: response.status,
    body: await response.json(),
  };
}

function createAdapterPayload() {
  return createEmailPayload({
    from: "SururHome <hello@example.com>",
    to: CUSTOMER_EMAIL,
    replyTo: INBOUND_EMAIL,
    subject: "Prueba de correo",
    html: "<p>Hola</p>",
    text: "Hola",
  });
}

// ============================================================
// 8. TEST LIFECYCLE
// ============================================================

before(async () => {
  Object.assign(process.env, environment);

  globalThis.fetch = mockProviderFetch;

  const app = express();

  app.use(express.json({ limit: "100kb" }));

  app.use(
    "/api",
    createAdminSupportRouter({
      paymentDb,
      requireAdmin: requireTestAdmin,
    }),
  );

  server = app.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  assert.ok(address);

  assert.equal(typeof address, "object");

  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  Object.assign(process.env, environment);

  state = createState();
});

after(async () => {
  globalThis.fetch = originalFetch;

  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  if (server) {
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });

      server.closeAllConnections();
    });
  }
});

// ============================================================
// 9. AUTHORIZATION AND VALIDATION
// ============================================================

test("01 - Missing administrator is rejected", async () => {
  const result = await sendReply({
    adminId: null,
  });

  assertStatus(result, 401);

  assert.equal(state.databaseCalls.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("02 - Invalid request ID is rejected", async () => {
  const result = await sendReply({
    requestId: "invalid-id",
  });

  assertStatus(result, 400);

  assert.equal(state.messages.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("03 - Empty reply is rejected", async () => {
  const result = await sendReply({
    message: "   ",
  });

  assertStatus(result, 400);

  assert.equal(state.messages.length, 0);
});

test("04 - Closed ticket cannot receive a new reply", async () => {
  state.ticket.status = "closed";

  const result = await sendReply();

  assertStatus(result, 409);

  assert.equal(result.body.code, "TICKET_CLOSED");

  assert.equal(state.messages.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("05 - Missing ticket returns HTTP 404", async () => {
  state.ticket = null;

  const result = await sendReply();

  assertStatus(result, 404);

  assert.equal(state.providerCalls.length, 0);
});

// ============================================================
// 10. SUCCESSFUL DELIVERY
// ============================================================

test("06 - Reply is stored and accepted by provider", async () => {
  const result = await sendReply();

  assertStatus(result, 200);

  assert.equal(result.body.success, true);

  assert.equal(result.body.recovered, false);

  assert.equal(state.messages.length, 1);

  assert.equal(state.providerCalls.length, 1);

  assert.equal(state.acceptedEmails.size, 1);

  const stored = state.messages[0];

  assert.equal(stored.email_delivery_status, "sent");

  assert.equal(stored.email_attempts, 1);

  assert.equal(stored.email_provider_id, PROVIDER_ID);

  assert.equal(stored.github_admin_id, ADMIN_ID);

  assert.equal(stored.reply_request_id, result.requestId);

  assert.ok(stored.email_sent_at);

  assert.deepEqual(stored.email_payload, state.providerCalls[0].payload);

  assert.equal(state.providerCalls[0].key, `support-reply/${stored.id}`);
});

test("07 - Reply token is registered as SHA-256 hash", async () => {
  const result = await sendReply();

  assertStatus(result, 200);

  assert.equal(state.replyTokenHash, expectedReplyTokenHash());

  const payload = state.providerCalls[0].payload;

  assert.ok(
    payload.subject.startsWith(`[SururHome #4 ref:${expectedReplyToken()}]`),
  );

  assert.equal(payload.reply_to, INBOUND_EMAIL);

  assert.deepEqual(payload.to, [CUSTOMER_EMAIL]);
});

test("08 - HTML and subject content are safely escaped", async () => {
  state.ticket.customer_name = "<script>customer</script>";

  state.ticket.subject = "[Untrusted marker]\r\nConsulta";

  const result = await sendReply({
    message: "<img src=x onerror=alert(1)>",
  });

  assertStatus(result, 200);

  const payload = state.providerCalls[0].payload;

  assert.ok(payload.html.includes("&lt;script&gt;customer&lt;/script&gt;"));

  assert.ok(payload.html.includes("&lt;img src=x onerror=alert(1)&gt;"));

  assert.equal(payload.html.includes("<script>"), false);

  assert.equal(payload.html.includes("<img src=x"), false);

  assert.equal(payload.subject.includes("\r"), false);

  assert.equal(payload.subject.includes("\n"), false);

  assert.ok(payload.subject.includes("(Untrusted marker)"));
});

test("09 - Internal email payload is never exposed", async () => {
  const result = await sendReply();

  assertStatus(result, 200);

  assert.equal(Object.hasOwn(result.body.message, "email_payload"), false);

  assert.equal(
    JSON.stringify(result.body).includes(expectedReplyToken()),
    false,
  );

  const messages = await getMessages();

  assertStatus(messages, 200);

  assert.equal(messages.body.messages.length, 1);

  assert.equal(
    Object.hasOwn(messages.body.messages[0], "email_payload"),
    false,
  );

  assert.equal(
    JSON.stringify(messages.body).includes(expectedReplyToken()),
    false,
  );
});

// ============================================================
// 11. IDEMPOTENCY AND OWNERSHIP
// ============================================================

test("10 - Repeated successful request does not send again", async () => {
  const requestId = randomUUID();

  const first = await sendReply({ requestId });

  const second = await sendReply({ requestId });

  assertStatus(first, 200);

  assertStatus(second, 200);

  assert.equal(second.body.recovered, true);

  assert.equal(state.messages.length, 1);

  assert.equal(state.providerCalls.length, 1);

  assert.equal(first.body.message.id, second.body.message.id);
});

test("11 - Reused request ID with changed message is rejected", async () => {
  const requestId = randomUUID();

  assertStatus(await sendReply({ requestId }), 200);

  const result = await sendReply({
    requestId,
    message: "Contenido diferente",
  });

  assertStatus(result, 409);

  assert.equal(result.body.code, "REPLY_REQUEST_CONFLICT");

  assert.equal(state.messages.length, 1);

  assert.equal(state.providerCalls.length, 1);
});

test("12 - Another administrator cannot reuse a request ID", async () => {
  const requestId = randomUUID();

  assertStatus(await sendReply({ requestId }), 200);

  const result = await sendReply({
    requestId,
    adminId: OTHER_ADMIN_ID,
  });

  assertStatus(result, 409);

  assert.equal(result.body.code, "REPLY_REQUEST_CONFLICT");

  assert.equal(state.providerCalls.length, 1);
});

test("13 - Concurrent identical requests send at most once", async () => {
  const requestId = randomUUID();

  const results = await Promise.all([
    sendReply({ requestId }),
    sendReply({ requestId }),
  ]);

  for (const result of results) {
    assert.ok([200, 409].includes(result.status), JSON.stringify(result.body));
  }

  assert.ok(results.some((result) => result.status === 200));

  assert.equal(state.messages.length, 1);

  assert.equal(state.providerCalls.length, 1);

  assert.equal(state.acceptedEmails.size, 1);
});

// ============================================================
// 12. FAILURE AND RETRY PROTECTION
// ============================================================

test("14 - Provider failure preserves the reply", async () => {
  state.providerStatus = 503;

  const result = await sendReply();

  assertStatus(result, 502);

  assert.equal(result.body.code, "SUPPORT_EMAIL_FAILED");

  assert.equal(state.messages.length, 1);

  assert.equal(state.messages[0].email_delivery_status, "unknown");

  assert.equal(state.messages[0].email_error_code, "EMAIL_PROVIDER_REJECTED");

  assert.equal(state.messages[0].email_attempts, 1);

  assert.ok(state.messages[0].email_payload);
});

test("15 - Retry preserves exact payload and idempotency key", async () => {
  const requestId = randomUUID();

  state.providerStatus = 503;

  const first = await sendReply({ requestId });

  assertStatus(first, 502);

  const originalCall = structuredClone(state.providerCalls[0]);

  // Changing configuration or ticket information
  // must not change an already prepared email.

  process.env.SUPPORT_FROM_EMAIL = "different@example.com";

  state.ticket.subject = "Asunto actualizado";

  state.ticket.customer_name = "Nombre actualizado";

  state.providerStatus = 200;

  const second = await sendReply({ requestId });

  assertStatus(second, 200);

  assert.equal(state.messages.length, 1);

  assert.equal(state.providerCalls.length, 2);

  assert.equal(state.providerCalls[1].key, originalCall.key);

  assert.equal(state.providerCalls[1].rawBody, originalCall.rawBody);

  assert.equal(state.messages[0].email_attempts, 2);

  assert.equal(state.messages[0].email_delivery_status, "sent");
});

test("16 - Network failure is recorded as uncertain", async () => {
  state.providerNetworkFailure = true;

  const result = await sendReply();

  assertStatus(result, 502);

  assert.equal(state.messages[0].email_delivery_status, "unknown");

  assert.equal(state.messages[0].email_error_code, "EMAIL_NETWORK_ERROR");
});

test("17 - Invalid provider success response is not marked sent", async () => {
  state.invalidProviderResponse = true;

  const result = await sendReply();

  assertStatus(result, 502);

  assert.equal(state.messages[0].email_delivery_status, "unknown");

  assert.equal(state.messages[0].email_error_code, "EMAIL_RESPONSE_INVALID");

  assert.equal(state.messages[0].email_provider_id, null);
});

test("18 - Expired retry window prevents another send", async () => {
  const requestId = randomUUID();

  state.providerStatus = 503;

  assertStatus(await sendReply({ requestId }), 502);

  state.messages[0].created_at = new Date(
    Date.now() - 24 * 60 * 60 * 1000,
  ).toISOString();

  state.providerStatus = 200;

  const result = await sendReply({ requestId });

  assertStatus(result, 409);

  assert.equal(result.body.code, "REPLY_RETRY_EXPIRED");

  assert.equal(state.providerCalls.length, 1);
});

test("19 - Active delivery attempt cannot be claimed again", async () => {
  const requestId = randomUUID();

  state.providerStatus = 503;

  assertStatus(await sendReply({ requestId }), 502);

  state.messages[0].email_delivery_status = "pending";

  state.messages[0].email_last_attempt_at = new Date().toISOString();

  state.providerStatus = 200;

  const result = await sendReply({ requestId });

  assertStatus(result, 409);

  assert.equal(result.body.code, "REPLY_IN_PROGRESS");

  assert.equal(state.providerCalls.length, 1);
});

test("20 - Accepted email recovers after database update failure", async () => {
  const requestId = randomUUID();

  state.failSentUpdate = true;

  const first = await sendReply({ requestId });

  assertStatus(first, 502);

  assert.equal(first.body.code, "SUPPORT_REPLY_UNCONFIRMED");

  assert.equal(state.acceptedEmails.size, 1);

  assert.equal(state.messages.length, 1);

  // Simulate expiration of the two-minute attempt lease.

  state.messages[0].email_last_attempt_at = new Date(
    Date.now() - 121_000,
  ).toISOString();

  state.failSentUpdate = false;

  const second = await sendReply({ requestId });

  assertStatus(second, 200);

  assert.equal(state.providerCalls.length, 2);

  assert.equal(state.acceptedEmails.size, 1);

  assert.equal(state.providerCalls[0].key, state.providerCalls[1].key);

  assert.equal(state.providerCalls[0].rawBody, state.providerCalls[1].rawBody);

  assert.equal(state.messages[0].email_delivery_status, "sent");

  assert.equal(state.messages[0].email_provider_id, PROVIDER_ID);
});

test("21 - Legacy reply without stored payload is not resent", async () => {
  const requestId = randomUUID();

  state.providerStatus = 503;

  assertStatus(await sendReply({ requestId }), 502);

  state.messages[0].email_payload = null;

  const result = await sendReply({ requestId });

  assertStatus(result, 409);

  assert.equal(result.body.code, "LEGACY_REPLY_REQUIRES_REVIEW");

  assert.equal(state.providerCalls.length, 1);
});

// ============================================================
// 13. CONFIGURATION SECURITY
// ============================================================

test("22 - Mismatched reply address prevents sending", async () => {
  process.env.SUPPORT_REPLY_TO = "different@example.com";

  const result = await sendReply();

  assertStatus(result, 502);

  assert.equal(state.messages.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("23 - Failed token registration prevents sending", async () => {
  state.rejectTokenRegistration = true;

  const result = await sendReply();

  assertStatus(result, 502);

  assert.equal(state.messages.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

// ============================================================
// 14. EMAIL ADAPTER VALIDATION
// ============================================================

test("24 - Invalid recipient is rejected before provider request", () => {
  assert.throws(() =>
    createEmailPayload({
      from: "SururHome <hello@example.com>",
      to: "invalid-email",
      subject: "Prueba",
      html: "<p>Hola</p>",
      text: "Hola",
    }),
  );

  assert.equal(state.providerCalls.length, 0);
});

test("25 - Missing provider key is rejected safely", async () => {
  delete process.env.RESEND_API_KEY;

  await assert.rejects(
    () =>
      sendPreparedEmail({
        payload: createAdapterPayload(),
        idempotencyKey: "test-missing-key",
      }),
    {
      code: "EMAIL_PROVIDER_NOT_CONFIGURED",
      retryable: false,
    },
  );

  assert.equal(state.providerCalls.length, 0);
});

test("26 - Invalid idempotency key prevents provider request", async () => {
  await assert.rejects(() =>
    sendPreparedEmail({
      payload: createAdapterPayload(),
      idempotencyKey: "",
    }),
  );

  assert.equal(state.providerCalls.length, 0);
});

test("27 - Provider HTTP 400 is classified as non-retryable", async () => {
  state.providerStatus = 400;

  await assert.rejects(
    () =>
      sendPreparedEmail({
        payload: createAdapterPayload(),
        idempotencyKey: "test-provider-400",
      }),
    {
      code: "EMAIL_PROVIDER_REJECTED",
      statusCode: 400,
      retryable: false,
    },
  );
});

test("28 - Provider HTTP 429 is classified as retryable", async () => {
  state.providerStatus = 429;

  await assert.rejects(
    () =>
      sendPreparedEmail({
        payload: createAdapterPayload(),
        idempotencyKey: "test-provider-429",
      }),
    {
      code: "EMAIL_PROVIDER_REJECTED",
      statusCode: 429,
      retryable: true,
    },
  );
});
