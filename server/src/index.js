import "dotenv/config";

// ============================================================
// 1. IMPORTS
// ============================================================

import express from "express";
import cors from "cors";
import helmet from "helmet";
import multer from "multer";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import Stripe from "stripe";
import { algoliasearch } from "algoliasearch";

import { createProductSearchRouter } from "./catalog/productSearchRoutes.js";
import { createAdminCatalogRouter } from "./catalog/adminCatalogRoutes.js";
import { createAdminProductRouter } from "./catalog/adminProductRoutes.js";

import { createStripeWebhookRouter } from "./payments/stripeWebhookRoutes.js";
import { createStripeCheckoutRouter } from "./payments/stripeCheckoutRoutes.js";
import { createCheckoutRecoveryRouter } from "./payments/checkoutRecoveryRoutes.js";
import { createStripeCheckoutStatusRouter } from "./payments/stripeCheckoutStatusRoutes.js";

import { createOrderConfirmationRouter } from "./orders/orderConfirmationRoutes.js";
import { startOrderConfirmationWorker } from "./emails/orderConfirmationWorker.js";

import { createCustomerSupportRouter } from "./support/customerSupportRoutes.js";
import { createInboundSupportRouter } from "./support/inboundSupportRoutes.js";
import { createAdminSupportRouter } from "./admin/adminSupportRoutes.js";
import { createAdminOrderRouter } from "./admin/adminOrderRoutes.js";
import { createCustomerOrderRouter } from "./customers/customerOrderRoutes.js";

import { createProductImageRouter } from "./integrations/productImageRoutes.js";
import { createSupplierRouter } from "./integrations/supplierRoutes.js";
import { createAlgoliaRouter } from "./integrations/algoliaRoutes.js";
import { syncProduct } from "./integrations/algoliaSync.js";

import {
  getServicePoints,
  getEstimatedDelivery,
  normalizePostalCode,
  shippingConfig,
} from "./shipping/shippingService.js";

import googleAuthRoutes, {
  optionalCustomer,
} from "../auth/googleAuthRoutes.js";

import githubAuthRoutes, {
  requireGithubAdmin,
} from "../auth/githubAuthRoutes.js";

// ============================================================
// 2. APPLICATION AND ENVIRONMENT CONFIGURATION
// ============================================================

const app = express();

const PORT = Number(process.env.PORT ?? 3001);

const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN ?? "http://localhost:5173";

// Supabase configuration.

const SUPABASE_URL = process.env.SUPABASE_URL?.replace(/\/$/, "");

const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;

const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Stripe configuration.

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;

const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

// Algolia configuration.

const ALGOLIA_APP_ID = process.env.ALGOLIA_APP_ID;

// Prefer the dedicated search key when available.

const ALGOLIA_API_KEY =
  process.env.ALGOLIA_SEARCH_API_KEY || process.env.ALGOLIA_WRITE_API_KEY;

const ALGOLIA_INDEX_NAME = process.env.ALGOLIA_INDEX_NAME || "products";

// Inbound support email configuration.
//
// Disabled by default until the production webhook
// endpoint and signing secret are configured.
//
// When enabled, the inbound router validates all
// required credentials and rejects invalid configuration.

const supportInboundConfig = z
  .enum(["true", "false"])
  .safeParse(process.env.SUPPORT_INBOUND_ENABLED ?? "false");

if (!supportInboundConfig.success) {
  throw new Error("SUPPORT_INBOUND_ENABLED must be either true or false");
}

const SUPPORT_INBOUND_ENABLED = supportInboundConfig.data === "true";

// ============================================================
// 3. VALIDATE REQUIRED ENVIRONMENT VARIABLES
// ============================================================

if (!STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
  throw new Error("Missing or invalid Stripe test secret key");
}

if (!STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) {
  throw new Error("Missing or invalid STRIPE_WEBHOOK_SECRET");
}

if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Missing Supabase environment variables");
}

if (!ALGOLIA_APP_ID || !ALGOLIA_API_KEY) {
  throw new Error("Missing Algolia environment variables");
}

// ============================================================
// 4. INITIALIZE EXTERNAL SERVICES
// ============================================================

const stripe = new Stripe(STRIPE_SECRET_KEY);

const algolia = algoliasearch(ALGOLIA_APP_ID, ALGOLIA_API_KEY);

// ============================================================
// 5. SECURITY AND CORS MIDDLEWARE
// ============================================================

app.disable("x-powered-by");

app.use(helmet());

app.use(
  cors({
    origin: FRONTEND_ORIGIN,

    credentials: true,

    // Allow browser clients to read the server-provided
    // waiting time after a rate-limited request.

    exposedHeaders: ["Retry-After"],
  }),
);

// ============================================================
// 6. SUPABASE DATABASE HELPER
// ============================================================

// Uses the service-role key for trusted backend operations.
// The service-role key must never be exposed to the frontend.

async function paymentDb(path, options = {}) {
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,

    "Content-Type": "application/json",

    ...options.headers,
  };

  // Legacy service_role keys are JWTs.
  // Modern sb_secret_ keys must not be used as JWTs.

  if (!SUPABASE_SERVICE_ROLE_KEY.startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`;
  }

  const response = await fetch(`${SUPABASE_URL}${path}`, {
    ...options,

    headers,

    signal: AbortSignal.timeout(10000),
  });

  const text = await response.text();

  let data;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!response.ok) {
    // Do not log full database responses.
    // They may contain customer data or private email payloads.

    console.error("Supabase database error:", {
      status: response.status,

      code:
        typeof data?.code === "string" ? data.code : "DATABASE_REQUEST_FAILED",
    });

    throw new Error(`Supabase request failed: ${response.status}`);
  }

  return data;
}

// ============================================================
// 7. RAW-BODY WEBHOOK ROUTES
// ============================================================

// All signature-verified webhook routes must be registered
// before express.json() consumes the original request body.

// Stripe payment webhook.

app.use(
  "/api",
  createStripeWebhookRouter({
    stripe,

    paymentDb,

    webhookSecret: STRIPE_WEBHOOK_SECRET,
  }),
);

// Resend inbound support webhook.
//
// The router is mounted only when explicitly enabled.
// Its signature verification is never bypassed.

if (SUPPORT_INBOUND_ENABLED) {
  app.use(
    "/api",
    createInboundSupportRouter({
      paymentDb,
    }),
  );

  console.info("[SUPPORT] Inbound email webhook enabled");
} else {
  console.info("[SUPPORT] Inbound email webhook disabled");
}

// ============================================================
// 8. STANDARD JSON MIDDLEWARE
// ============================================================

// Register the JSON parser only once, after raw-body webhooks.

app.use(
  express.json({
    limit: "100kb",
  }),
);

// ============================================================
// 9. AUTHENTICATION
// ============================================================

// Google customer authentication.

app.use("/api/auth", googleAuthRoutes);

// GitHub administrator authentication.

app.use("/api/auth", githubAuthRoutes);

// All administrator operations use GitHub sessions.

function requireAdmin(req, res, next) {
  return requireGithubAdmin(req, res, next);
}

// ============================================================
// 10. ORDER MANAGEMENT
// ============================================================

// GitHub administrator order management.

app.use(
  "/api/admin",
  requireGithubAdmin,
  createAdminOrderRouter({
    paymentDb,
  }),
);

// Customer order history requires Google authentication.

app.use(
  "/api/customers",
  createCustomerOrderRouter({
    paymentDb,
  }),
);

// ============================================================
// 11. HEALTH CHECK
// ============================================================

app.get("/api/health", (_req, res) => {
  return res.json({
    status: "ok",

    service: "shopy-shop-api",
  });
});

// ============================================================
// 12. SHIPPING API
// ============================================================

// The current adapter is a PostNord mock.
// Real PostNord API credentials are not configured yet.

const shippingPostalCodeSchema = z.object({
  postalCode: z.string().trim().min(1).max(10),
});

// GET /api/shipping/options?postalCode=11122

app.get("/api/shipping/options", async (req, res) => {
  const parsed = shippingPostalCodeSchema.safeParse(req.query);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid shipping request",
    });
  }

  try {
    const postalCode = normalizePostalCode(parsed.data.postalCode);

    const [servicePoints, estimatedDelivery] = await Promise.all([
      getServicePoints(postalCode),

      getEstimatedDelivery(postalCode),
    ]);

    return res.json({
      provider: shippingConfig.provider,

      postalCode,

      methods: [
        {
          id: "pickup",

          name: "Hämta hos ombud",

          price: shippingConfig.prices.pickup,
        },
        {
          id: "home",

          name: "Hemleverans",

          price: shippingConfig.prices.home,
        },
      ],

      freeShippingThreshold: shippingConfig.freeShippingThreshold,

      servicePoints,

      estimatedDelivery,

      isMock: true,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({
        error: "Invalid Swedish postal code",
      });
    }

    console.error("Shipping options failed:", error);

    return res.status(502).json({
      error: "Could not load shipping options",
    });
  }
});

// ============================================================
// 13. PRODUCT SEARCH
// ============================================================

// Supabase is authoritative for public product availability.
// Algolia provides typo-tolerant search.

app.use(
  "/api",
  createProductSearchRouter({
    supabaseUrl: SUPABASE_URL,

    supabasePublishableKey: SUPABASE_PUBLISHABLE_KEY,

    algolia,

    algoliaIndexName: ALGOLIA_INDEX_NAME,
  }),
);

// ============================================================
// 14. ADMIN CATALOG AND PRODUCTS
// ============================================================

// Category and collection management.

app.use(
  "/api",
  createAdminCatalogRouter({
    paymentDb,

    requireAdmin,
  }),
);

// Product administration and publication management.

app.use(
  "/api",
  createAdminProductRouter({
    paymentDb,

    requireAdmin,

    syncProduct,
  }),
);

// ============================================================
// 15. CUSTOMER SUPPORT
// ============================================================

// Administrator support management.

app.use(
  "/api",
  createAdminSupportRouter({
    paymentDb,

    requireAdmin,
  }),
);

// Public customer support with Turnstile, rate limiting,
// request idempotency and optional customer authentication.

app.use(
  "/api",
  createCustomerSupportRouter({
    paymentDb,
  }),
);

// ============================================================
// 16. EXTERNAL INTEGRATIONS
// ============================================================

// Supplier imports require a valid GitHub administrator session.

app.use(
  "/api/supplier",
  createSupplierRouter({
    requireAdmin,

    paymentDb,
  }),
);

// Algolia administration.

app.use(
  "/api/algolia",
  createAlgoliaRouter({
    requireAdmin,

    paymentDb,
  }),
);

// Product image storage.

app.use(
  "/api/product-images",
  createProductImageRouter({
    express,

    requireAdmin,
  }),
);

// ============================================================
// 17. CSV PRODUCT IMPORT PARSER
// ============================================================

// Supports quoted fields and comma-separated values.

function parseCsv(text) {
  const rows = [];

  let row = [];
  let field = "";
  let quoted = false;

  const input = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }

      continue;
    }

    if (char === '"') {
      if (field.length > 0) {
        throw new Error("Invalid CSV quoting");
      }

      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field.replace(/\r$/, ""));

      rows.push(row);

      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (quoted) {
    throw new Error("Unclosed quoted CSV field");
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r$/, ""));

    rows.push(row);
  }

  const nonEmptyRows = rows.filter((cells) =>
    cells.some((cell) => cell.trim() !== ""),
  );

  if (nonEmptyRows.length < 2) {
    throw new Error("CSV must contain headers and products");
  }

  const headers = nonEmptyRows[0].map((value) => value.trim());

  const requiredHeaders = ["name", "description", "price", "stock", "category"];

  if (
    new Set(headers).size !== headers.length ||
    requiredHeaders.some((header) => !headers.includes(header))
  ) {
    throw new Error(
      "CSV headers must include name,description,price,stock,category",
    );
  }

  return nonEmptyRows.slice(1).map((cells) => {
    if (cells.length !== headers.length) {
      return {
        __invalidCsv: true,
      };
    }

    return Object.fromEntries(
      headers.map((header, index) => [header, cells[index]]),
    );
  });
}

// ============================================================
// 18. XML PRODUCT IMPORT PARSER
// ============================================================

function parseXml(text) {
  const validation = XMLValidator.validate(text);

  if (validation !== true) {
    throw new Error("Invalid XML document");
  }

  const parser = new XMLParser({
    ignoreAttributes: false,

    attributeNamePrefix: "@_",

    parseTagValue: false,

    trimValues: true,

    processEntities: false,
  });

  const parsed = parser.parse(text);

  if (!parsed?.products || parsed.products.product === undefined) {
    throw new Error(
      "XML must contain <products><product>...</product></products>",
    );
  }

  const products = parsed.products.product;

  return Array.isArray(products) ? products : [products];
}

// ============================================================
// 19. PRODUCT IMPORT — CSV AND XML
// ============================================================

const upload = multer({
  storage: multer.memoryStorage(),

  limits: {
    fileSize: 1024 * 1024,

    files: 1,
  },
});

const productSchema = z.object({
  name: z.string().trim().min(1).max(200),

  description: z.string().trim().max(5000),

  price: z.coerce.number().finite().min(0).max(99999999.99),

  stock: z.coerce.number().int().min(0),

  category: z.string().trim().min(1).max(100),

  image_url: z.union([z.url().max(2048), z.literal("")]).optional(),
});

function validateProduct(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return productSchema.safeParse({});
  }

  return productSchema.safeParse({
    name: input.name,

    description: input.description ?? "",

    price: input.price,

    stock: input.stock,

    category: input.category,

    image_url: input.image_url ?? "",
  });
}

// POST /api/products/import

app.post(
  "/api/products/import",

  requireAdmin,

  upload.single("file"),

  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({
        error: "Upload a CSV or XML file using the field name 'file'",
      });
    }

    const filename = req.file.originalname.toLowerCase();

    if (!filename.endsWith(".csv") && !filename.endsWith(".xml")) {
      return res.status(400).json({
        error: "Only CSV and XML files are supported",
      });
    }

    let records;

    try {
      const content = req.file.buffer.toString("utf8");

      records = filename.endsWith(".csv")
        ? parseCsv(content)
        : parseXml(content);
    } catch (error) {
      return res.status(400).json({
        error: "Could not parse import file",

        details: error.message,
      });
    }

    if (records.length === 0 || records.length > 500) {
      return res.status(400).json({
        error: "Import must contain between 1 and 500 products",
      });
    }

    const validProducts = [];

    const errors = [];

    records.forEach((record, index) => {
      const result = validateProduct(record);

      if (!result.success) {
        errors.push({
          row: index + 1,

          details: z.treeifyError(result.error),
        });

        return;
      }

      validProducts.push({
        name: result.data.name,

        description: result.data.description,

        price: result.data.price,

        stock: result.data.stock,

        category: result.data.category,

        image_url: result.data.image_url || "",
      });
    });

    if (validProducts.length === 0) {
      return res.status(422).json({
        error: "No valid products found",

        imported: 0,

        rejected: errors.length,

        errors,
      });
    }

    try {
      const inserted = await paymentDb("/rest/v1/products", {
        method: "POST",

        headers: {
          Prefer: "return=representation",
        },

        body: JSON.stringify(validProducts),
      });

      return res.status(201).json({
        message: "Product import completed",

        imported: inserted.length,

        rejected: errors.length,

        errors,

        products: inserted,
      });
    } catch (error) {
      console.error("Product import failed:", error);

      return res.status(502).json({
        error: "Could not save imported products",
      });
    }
  },
);

// ============================================================
// 20. SECURE CHECKOUT AND ORDER CONFIRMATION
// ============================================================

app.use(
  "/api",
  createStripeCheckoutRouter({
    stripe,

    paymentDb,

    optionalCustomer,

    frontendOrigin: FRONTEND_ORIGIN,
  }),
);

app.use(
  "/api",
  createStripeCheckoutStatusRouter({
    stripe,

    paymentDb,

    optionalCustomer,
  }),
);

app.use(
  "/api",
  createOrderConfirmationRouter({
    paymentDb,

    optionalCustomer,
  }),
);

app.use(
  "/api",
  createCheckoutRecoveryRouter({
    stripe,

    paymentDb,

    optionalCustomer,
  }),
);

// ============================================================
// 21. GLOBAL ERROR HANDLER
// ============================================================

app.use((error, _req, res, _next) => {
  if (error instanceof multer.MulterError) {
    return res.status(400).json({
      error: error.message,
    });
  }

  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({
      error: "Invalid JSON request body",
    });
  }

  // Preserve safe HTTP errors generated by body parsers.

  if (error?.type === "entity.too.large") {
    return res.status(413).json({
      error: "Request body is too large",
    });
  }

  if (error?.type === "encoding.unsupported") {
    return res.status(415).json({
      error: "Unsupported request encoding",
    });
  }

  // Avoid logging raw webhook bodies, customer data,
  // email authorization tokens or request credentials.

  console.error("[API ERROR]", {
    errorName: error instanceof Error ? error.name : "UnknownError",
  });

  return res.status(500).json({
    error: "Unexpected server error",
  });
});

// ============================================================
// 22. SERVER STARTUP AND VERCEL EXPORT
// ============================================================

// Export the Express app for serverless deployment.

export default app;

// Start a local HTTP server only outside Vercel.

if (!process.env.VERCEL) {
  const server = app.listen(PORT, () => {
    console.log(`SururHome API running on http://localhost:${PORT}`);

    const stopWorker = startOrderConfirmationWorker({
      paymentDb,
    });

    server.once("close", stopWorker);
  });
}
