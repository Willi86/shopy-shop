import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";

import { createOrderConfirmationCronRouter } from "../../src/emails/orderConfirmationCronRoutes.js";

const SECRET = "a".repeat(64);

async function withServer(
  { secret = SECRET, processor = async () => ({ status: "no_job" }) },
  callback,
) {
  const app = express();

  let calls = 0;

  app.use(
    "/api",
    createOrderConfirmationCronRouter({
      secret,
      paymentDb: async () => {
        throw new Error("Unexpected database call");
      },
      processConfirmation: async (options) => {
        calls++;
        return processor(options);
      },
    }),
  );

  const server = app.listen(0, "127.0.0.1");

  try {
    await once(server, "listening");

    const { port } = server.address();

    const url =
      `http://127.0.0.1:${port}` + "/api/internal/jobs/order-confirmations";

    await callback(url, () => calls);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

function request(url, authorization, method = "POST") {
  return fetch(url, {
    method,
    headers: authorization ? { Authorization: authorization } : {},
  });
}

test("cron rejects missing authorization", async () => {
  await withServer({}, async (url, calls) => {
    const response = await request(url);

    assert.equal(response.status, 401);
    assert.equal(calls(), 0);
  });
});

test("cron rejects incorrect secret", async () => {
  await withServer({}, async (url, calls) => {
    const response = await request(url, `Bearer ${"b".repeat(64)}`);

    assert.equal(response.status, 401);
    assert.equal(calls(), 0);
  });
});

test("cron rejects malformed authorization", async () => {
  await withServer({}, async (url, calls) => {
    const response = await request(url, "Bearer invalid");

    assert.equal(response.status, 401);
    assert.equal(calls(), 0);
  });
});

test("cron fails securely without configured secret", async () => {
  await withServer({ secret: "" }, async (url, calls) => {
    const response = await request(url, `Bearer ${SECRET}`);

    assert.equal(response.status, 503);
    assert.equal(calls(), 0);
  });
});

test("cron processes one eligible job", async () => {
  await withServer(
    {
      processor: async () => ({
        status: "sent",
        privateData: "must-not-be-exposed",
      }),
    },
    async (url, calls) => {
      const response = await request(url, `Bearer ${SECRET}`);

      assert.equal(response.status, 200);
      assert.equal(calls(), 1);

      assert.deepEqual(await response.json(), {
        ok: true,
        status: "sent",
      });

      assert.equal(response.headers.get("cache-control"), "no-store");
    },
  );
});

test("cron handles an empty queue", async () => {
  await withServer({}, async (url, calls) => {
    const response = await request(url, `Bearer ${SECRET}`);

    assert.equal(response.status, 200);
    assert.equal(calls(), 1);

    assert.deepEqual(await response.json(), {
      ok: true,
      status: "no_job",
    });
  });
});

test("cron handles processing exceptions safely", async () => {
  await withServer(
    {
      processor: async () => {
        throw new Error("Sensitive internal error");
      },
    },
    async (url, calls) => {
      const response = await request(url, `Bearer ${SECRET}`);

      assert.equal(response.status, 500);
      assert.equal(calls(), 1);

      assert.deepEqual(await response.json(), {
        error: "JOB_PROCESSING_FAILED",
      });
    },
  );
});

test("cron rejects invalid processor results", async () => {
  await withServer(
    {
      processor: async () => null,
    },
    async (url) => {
      const response = await request(url, `Bearer ${SECRET}`);

      assert.equal(response.status, 500);
    },
  );
});

test("cron does not accept GET requests", async () => {
  await withServer({}, async (url, calls) => {
    const response = await request(url, `Bearer ${SECRET}`, "GET");

    assert.equal(response.status, 404);
    assert.equal(calls(), 0);
  });
});
