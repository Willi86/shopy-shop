import assert from "node:assert/strict";
import { test, before, after, beforeEach } from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";

import express from "express";
import { Webhook } from "svix";

import { createInboundSupportRouter } from "../src/support/inboundSupportRoutes.js";

// ============================================================
// 1. ISOLATED TEST CONFIGURATION
// ============================================================

const TEST_SECRET = `whsec_${randomBytes(32).toString("base64")}`;

const TEST_API_KEY = "re_local_test_only";

const INBOUND_EMAIL = "support@example.com";

const CUSTOMER_EMAIL = "customer@example.com";

const EMAIL_ID = "64fd40f7-86f3-4f4d-8a63-dbb2a23f0091";

const TICKET_ID = "4130635f-1697-4215-a0d1-a288d1b64b1b";

const MESSAGE_ID = "0e1e06bd-4eb9-4c28-a622-dc1bd8bbfe27";

const TICKET_NUMBER = 4;

const REPLY_TOKEN = "a".repeat(64);

const REPLY_TOKEN_HASH = createHash("sha256")
  .update(REPLY_TOKEN, "utf8")
  .digest("hex");

const SUBJECT =
  `[SururHome #${TICKET_NUMBER} ref:${REPLY_TOKEN}] ` +
  "Consulta sobre productos";

const WEBHOOK_PATH = "/api/webhooks/resend/inbound";

const EXPECTED_RESEND_URL = `https://api.resend.com/emails/receiving/${EMAIL_ID}`;

const originalFetch = globalThis.fetch.bind(globalThis);

const environmentKeys = [
  "RESEND_INBOUND_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "SUPPORT_INBOUND_EMAIL",
];

const originalEnvironment = Object.fromEntries(
  environmentKeys.map((key) => [key, process.env[key]]),
);

const signer = new Webhook(TEST_SECRET);

let server;

let baseUrl;

let state;

// ============================================================
// 2. TEST FIXTURES
// ============================================================

function createEvent(overrides = {}) {
  return {
    type: "email.received",

    data: {
      email_id: EMAIL_ID,

      from: `Cliente <${CUSTOMER_EMAIL}>`,

      to: [INBOUND_EMAIL],

      subject: `Re: ${SUBJECT}`,

      ...overrides,
    },
  };
}

function createReceivedEmail(overrides = {}) {
  return {
    from: `Cliente <${CUSTOMER_EMAIL}>`,

    to: [INBOUND_EMAIL],

    subject: `Re: ${SUBJECT}`,

    text: [
      "Muchas gracias por vuestra respuesta.",
      "",
      "Me gustaría personalizar el producto.",
      "",
      "El lunes escribió:",
      "> Mensaje anterior.",
    ].join("\n"),

    html: null,

    ...overrides,
  };
}

function createState() {
  return {
    databaseCalls: [],

    providerCalls: [],

    processedMessages: [],

    processedEmailIds: new Set(),

    processedWebhookIds: new Set(),

    receivedEmail: createReceivedEmail(),

    providerStatus: 200,

    databaseFailure: false,

    rpcFailure: false,

    forceRpcDuplicate: false,
  };
}

// ============================================================
// 3. SIMULATED DATABASE
// ============================================================

async function paymentDb(path, options = {}) {
  state.databaseCalls.push({
    path,
    options,
  });

  if (state.databaseFailure) {
    throw new Error("Simulated database outage");
  }

  if (path.startsWith("/rest/v1/support_inbound_events?")) {
    const query = path.split("?")[1];

    const params = new URLSearchParams(query);

    const emailId = params.get("resend_email_id")?.replace(/^eq\./, "");

    return state.processedEmailIds.has(emailId) ? [{ id: randomUUID() }] : [];
  }

  if (path === "/rest/v1/rpc/process_support_inbound_email") {
    assert.equal(options.method, "POST");

    const body = JSON.parse(options.body);

    if (state.rpcFailure) {
      throw new Error("Simulated RPC failure");
    }

    if (
      state.forceRpcDuplicate ||
      state.processedEmailIds.has(body.p_resend_email_id) ||
      state.processedWebhookIds.has(body.p_webhook_id)
    ) {
      return [
        {
          outcome: "duplicate",

          ticket_id: TICKET_ID,

          message_id: null,
        },
      ];
    }

    // Simulate the database authorization contract.
    // The real SQL function was tested separately.

    if (
      body.p_ticket_number !== TICKET_NUMBER ||
      body.p_sender_email !== CUSTOMER_EMAIL ||
      body.p_reply_token_hash !== REPLY_TOKEN_HASH
    ) {
      return [
        {
          outcome: "ignored",

          ticket_id: null,

          message_id: null,
        },
      ];
    }

    state.processedEmailIds.add(body.p_resend_email_id);

    state.processedWebhookIds.add(body.p_webhook_id);

    state.processedMessages.push(body);

    return [
      {
        outcome: "processed",

        ticket_id: TICKET_ID,

        message_id: MESSAGE_ID,
      },
    ];
  }

  throw new Error(`Unexpected database operation: ${path}`);
}

// ============================================================
// 4. SIMULATED RESEND RECEIVING API
// ============================================================

async function mockProviderFetch(input, options = {}) {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;

  // Never allow an unexpected external network request.

  assert.equal(url, EXPECTED_RESEND_URL);

  assert.equal(options.method, "GET");

  assert.equal(options.headers.Authorization, `Bearer ${TEST_API_KEY}`);

  assert.equal(options.redirect, "error");

  state.providerCalls.push({
    url,
    method: options.method,
  });

  if (state.providerStatus !== 200) {
    return new Response(
      JSON.stringify({
        error: "Simulated provider failure",
      }),
      {
        status: state.providerStatus,

        headers: {
          "Content-Type": "application/json",
        },
      },
    );
  }

  return new Response(JSON.stringify(state.receivedEmail), {
    status: 200,

    headers: {
      "Content-Type": "application/json",
    },
  });
}

// ============================================================
// 5. HTTP REQUEST HELPER
// ============================================================

async function sendWebhook(event = createEvent(), options = {}) {
  const body = options.rawBody ?? JSON.stringify(event);

  const webhookId = options.webhookId ?? `msg_${randomUUID()}`;

  const timestamp = options.timestamp ?? new Date();

  const headers = {
    "Content-Type": options.contentType ?? "application/json",
  };

  if (options.signed !== false) {
    const signature = signer.sign(webhookId, timestamp, body);

    headers["svix-id"] = webhookId;

    headers["svix-timestamp"] = String(Math.floor(timestamp.getTime() / 1000));

    headers["svix-signature"] = options.invalidSignature
      ? "v1,invalid-signature"
      : signature;
  }

  // Use the original fetch exclusively for the
  // isolated loopback HTTP request.

  const response = await originalFetch(`${baseUrl}${WEBHOOK_PATH}`, {
    method: "POST",

    headers,

    body,

    signal: AbortSignal.timeout(5000),
  });

  return {
    status: response.status,

    body: await response.json(),
  };
}

// ============================================================
// 6. TEST LIFECYCLE
// ============================================================

before(async () => {
  process.env.RESEND_INBOUND_API_KEY = TEST_API_KEY;

  process.env.RESEND_WEBHOOK_SECRET = TEST_SECRET;

  process.env.SUPPORT_INBOUND_EMAIL = INBOUND_EMAIL;

  globalThis.fetch = mockProviderFetch;

  const app = express();

  // Match production middleware ordering.

  app.use(
    "/api",
    createInboundSupportRouter({
      paymentDb,
    }),
  );

  app.use(express.json({ limit: "100kb" }));

  app.use((error, _req, res, _next) => {
    if (error?.type === "entity.too.large") {
      return res.status(413).json({
        error: "Request body is too large",
      });
    }

    return res.status(500).json({
      error: "Unexpected test server error",
    });
  });

  // Bind exclusively to the local computer.
  // Port zero requests an available ephemeral port.

  server = app.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();

  assert.ok(address);

  assert.equal(typeof address, "object");

  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  state = createState();
});

after(async () => {
  globalThis.fetch = originalFetch;

  for (const key of environmentKeys) {
    const originalValue = originalEnvironment[key];

    if (originalValue === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalValue;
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
// 7. CONFIGURATION TEST
// ============================================================

test("01 - Missing webhook configuration is rejected", () => {
  delete process.env.RESEND_WEBHOOK_SECRET;

  try {
    assert.throws(
      () =>
        createInboundSupportRouter({
          paymentDb,
        }),

      /Missing or invalid inbound support configuration/,
    );
  } finally {
    process.env.RESEND_WEBHOOK_SECRET = TEST_SECRET;
  }
});

// ============================================================
// 8. SIGNATURE AND REQUEST SECURITY
// ============================================================

test("02 - Unsigned webhook is rejected", async () => {
  const result = await sendWebhook(createEvent(), { signed: false });

  assert.equal(result.status, 400);

  assert.equal(result.body.error, "Missing webhook signature headers");

  assert.equal(state.databaseCalls.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("03 - Invalid signature is rejected", async () => {
  const result = await sendWebhook(createEvent(), { invalidSignature: true });

  assert.equal(result.status, 400);

  assert.equal(result.body.error, "Invalid webhook signature");

  assert.equal(state.databaseCalls.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("04 - Expired signature timestamp is rejected", async () => {
  const result = await sendWebhook(createEvent(), {
    timestamp: new Date(Date.now() - 15 * 60 * 1000),
  });

  assert.equal(result.status, 400);

  assert.equal(state.databaseCalls.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("05 - Unsupported content type is rejected", async () => {
  const result = await sendWebhook(createEvent(), {
    contentType: "text/plain",
  });

  assert.equal(result.status, 415);

  assert.equal(state.databaseCalls.length, 0);
});

test("06 - Oversized webhook body is rejected", async () => {
  const result = await sendWebhook({
    ...createEvent(),

    oversized: "x".repeat(300 * 1024),
  });

  assert.equal(result.status, 413);

  assert.equal(state.databaseCalls.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

// ============================================================
// 9. EVENT VALIDATION
// ============================================================

test("07 - Unrelated event type is ignored", async () => {
  const result = await sendWebhook({
    type: "email.delivered",
  });

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.databaseCalls.length, 0);
});

test("08 - Invalid received email event is rejected", async () => {
  const result = await sendWebhook({
    type: "email.received",

    data: {},
  });

  assert.equal(result.status, 400);

  assert.equal(state.databaseCalls.length, 0);
});

test("09 - Incorrect inbound recipient is ignored", async () => {
  const result = await sendWebhook(
    createEvent({
      to: ["another@example.com"],
    }),
  );

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.databaseCalls.length, 0);

  assert.equal(state.providerCalls.length, 0);
});

test("10 - Missing reply token is ignored", async () => {
  const result = await sendWebhook(
    createEvent({
      subject: "Re: Consulta sobre productos",
    }),
  );

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.providerCalls.length, 0);

  assert.equal(state.processedMessages.length, 0);
});

test("11 - Multiple authorization markers are rejected", async () => {
  const result = await sendWebhook(
    createEvent({
      subject: `${SUBJECT} ${SUBJECT}`,
    }),
  );

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.providerCalls.length, 0);
});

// ============================================================
// 10. RECEIVED EMAIL AUTHORIZATION
// ============================================================

test("12 - Retrieved sender mismatch is ignored", async () => {
  state.receivedEmail = createReceivedEmail({
    from: "different@example.com",
  });

  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.processedMessages.length, 0);
});

test("13 - Retrieved recipient mismatch is ignored", async () => {
  state.receivedEmail = createReceivedEmail({
    to: ["different@example.com"],
  });

  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.processedMessages.length, 0);
});

test("14 - Retrieved reply token mismatch is ignored", async () => {
  state.receivedEmail = createReceivedEmail({
    subject: SUBJECT.replace(REPLY_TOKEN, "b".repeat(64)),
  });

  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.processedMessages.length, 0);
});

test("15 - Incorrect conversation token is ignored by RPC", async () => {
  const invalidSubject = SUBJECT.replace(REPLY_TOKEN, "b".repeat(64));

  state.receivedEmail = createReceivedEmail({
    subject: invalidSubject,
  });

  const result = await sendWebhook(
    createEvent({
      subject: invalidSubject,
    }),
  );

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.processedMessages.length, 0);

  assert.equal(
    state.databaseCalls.some(
      ({ path }) => path === "/rest/v1/rpc/process_support_inbound_email",
    ),
    true,
  );
});

test("16 - Unauthorized customer email is ignored by RPC", async () => {
  state.receivedEmail = createReceivedEmail({
    from: "unauthorized@example.com",
  });

  const result = await sendWebhook(
    createEvent({
      from: "unauthorized@example.com",
    }),
  );

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.processedMessages.length, 0);
});

// ============================================================
// 11. SUCCESSFUL EMAIL PROCESSING
// ============================================================

test("17 - Valid signed email is processed correctly", async () => {
  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.deepEqual(result.body, {
    success: true,
    processed: true,
  });

  assert.equal(state.providerCalls.length, 1);

  assert.equal(state.processedMessages.length, 1);

  const message = state.processedMessages[0];

  assert.equal(message.p_ticket_number, TICKET_NUMBER);

  assert.equal(message.p_sender_email, CUSTOMER_EMAIL);

  assert.equal(message.p_reply_token_hash, REPLY_TOKEN_HASH);

  assert.equal(message.p_resend_email_id, EMAIL_ID);

  assert.equal(
    message.p_message,
    [
      "Muchas gracias por vuestra respuesta.",
      "",
      "Me gustaría personalizar el producto.",
    ].join("\n"),
  );
});

test("18 - HTML-only email is converted to plain text", async () => {
  state.receivedEmail = createReceivedEmail({
    text: null,

    html: [
      "<html>",
      "<head><style>body{color:red}</style></head>",
      "<body>",
      "<p>Hola &amp; gracias.</p>",
      "<p>Quiero una lámpara.</p>",
      "<blockquote>Mensaje anterior</blockquote>",
      "</body>",
      "</html>",
    ].join(""),
  });

  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.equal(result.body.processed, true);

  assert.equal(
    state.processedMessages[0].p_message,
    "Hola & gracias.\nQuiero una lámpara.",
  );
});

test("19 - Empty email content is ignored", async () => {
  state.receivedEmail = createReceivedEmail({
    text: "   ",

    html: null,
  });

  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.equal(result.body.ignored, true);

  assert.equal(state.processedMessages.length, 0);
});

test("20 - Long Unicode message is safely truncated", async () => {
  state.receivedEmail = createReceivedEmail({
    text: "🌙".repeat(6000),
  });

  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.equal(result.body.processed, true);

  assert.equal(Array.from(state.processedMessages[0].p_message).length, 5000);

  assert.equal(state.processedMessages[0].p_message, "🌙".repeat(5000));
});

// ============================================================
// 12. DUPLICATE PROTECTION
// ============================================================

test("21 - Repeated webhook does not create another message", async () => {
  const webhookId = `msg_${randomUUID()}`;

  const first = await sendWebhook(createEvent(), { webhookId });

  const second = await sendWebhook(createEvent(), { webhookId });

  assert.equal(first.body.processed, true);

  assert.equal(second.body.duplicate, true);

  assert.equal(state.processedMessages.length, 1);

  assert.equal(state.providerCalls.length, 1);
});

test("22 - Same email with a new webhook ID is duplicate", async () => {
  const first = await sendWebhook();

  const second = await sendWebhook();

  assert.equal(first.body.processed, true);

  assert.equal(second.body.duplicate, true);

  assert.equal(state.processedMessages.length, 1);

  assert.equal(state.providerCalls.length, 1);
});

test("23 - Duplicate detected during atomic RPC is handled", async () => {
  state.forceRpcDuplicate = true;

  const result = await sendWebhook();

  assert.equal(result.status, 200);

  assert.equal(result.body.duplicate, true);

  assert.equal(state.processedMessages.length, 0);
});

// ============================================================
// 13. UPSTREAM FAILURE AND RECOVERY
// ============================================================

test("24 - Resend API failure returns retryable HTTP 503", async () => {
  state.providerStatus = 503;

  const result = await sendWebhook();

  assert.equal(result.status, 503);

  assert.equal(state.processedMessages.length, 0);
});

test("25 - Database failure returns retryable HTTP 503", async () => {
  state.databaseFailure = true;

  const result = await sendWebhook();

  assert.equal(result.status, 503);

  assert.equal(state.providerCalls.length, 0);

  assert.equal(state.processedMessages.length, 0);
});

test("26 - Failed RPC can recover on webhook retry", async () => {
  const webhookId = `msg_${randomUUID()}`;

  state.rpcFailure = true;

  const first = await sendWebhook(createEvent(), { webhookId });

  assert.equal(first.status, 503);

  assert.equal(state.processedMessages.length, 0);

  state.rpcFailure = false;

  const second = await sendWebhook(createEvent(), { webhookId });

  assert.equal(second.status, 200);

  assert.equal(second.body.processed, true);

  assert.equal(state.processedMessages.length, 1);
});

test("27 - Invalid provider response is rejected safely", async () => {
  state.receivedEmail = {
    unexpected: true,
  };

  const result = await sendWebhook();

  assert.equal(result.status, 503);

  assert.equal(state.processedMessages.length, 0);
});
