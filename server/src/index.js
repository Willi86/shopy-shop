import {
  CheckoutAttemptRetiredError,
  isCheckoutAttemptRetirementRejection,
} from "./payments/checkoutAttemptRetiredError.js";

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

import {
  createCommerceService,
  CommerceConfigurationError,
  moneySchema,
} from "./commerce/commerceService.js";

import { createShippingService } from "./shipping/shippingService.js";

import { createProductSearchRouter } from "./catalog/productSearchRoutes.js";
import { createAdminCatalogRouter } from "./catalog/adminCatalogRoutes.js";
import { createAdminProductRouter } from "./catalog/adminProductRoutes.js";

import { createStripeWebhookRouter } from "./payments/stripeWebhookRoutes.js";
import { createStripeCheckoutRouter } from "./payments/stripeCheckoutRoutes.js";
import { createCheckoutRecoveryRouter } from "./payments/checkoutRecoveryRoutes.js";
import { createStripeCheckoutStatusRouter } from "./payments/stripeCheckoutStatusRoutes.js";
import { createPaymentReconciliationWorker } from "./payments/paymentReconciliationWorker.js";

import { createOrderConfirmationRouter } from "./orders/orderConfirmationRoutes.js";
import { startOrderConfirmationWorker } from "./emails/orderConfirmationWorker.js";
import { createOrderConfirmationCronRouter } from "./emails/orderConfirmationCronRoutes.js";

import { createCustomerSupportRouter } from "./support/customerSupportRoutes.js";
import { createInboundSupportRouter } from "./support/inboundSupportRoutes.js";
import { createAdminSupportRouter } from "./admin/adminSupportRoutes.js";
import { createAdminOrderRouter } from "./admin/adminOrderRoutes.js";
import { createCustomerOrderRouter } from "./customers/customerOrderRoutes.js";

import { createProductImageRouter } from "./integrations/productImageRoutes.js";
import { createSupplierRouter } from "./integrations/supplierRoutes.js";
import { createAlgoliaRouter } from "./integrations/algoliaRoutes.js";
import { syncProduct } from "./integrations/algoliaSync.js";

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

const ALGOLIA_API_KEY =
  process.env.ALGOLIA_SEARCH_API_KEY || process.env.ALGOLIA_WRITE_API_KEY;

const ALGOLIA_INDEX_NAME = process.env.ALGOLIA_INDEX_NAME || "products";

// Inbound support email configuration.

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

    exposedHeaders: ["Retry-After"],
  }),
);

// ============================================================
// 6. SUPABASE DATABASE HELPER
// ============================================================

// Uses the service-role key for trusted backend operations.
// Never expose this key to the frontend.

async function paymentDb(path, options = {}) {
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,

    "Content-Type": "application/json",

    ...options.headers,
  };

  // Legacy service-role keys are JWTs.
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
    console.error("Supabase database error:", {
      status: response.status,

      code:
        typeof data?.code === "string" ? data.code : "DATABASE_REQUEST_FAILED",
    });

    // Only classify the exact retirement protection
    // rejection from the order creation RPC.

    if (
      path ===
        "/rest/v1/rpc/create_idempotent_checkout_order" &&
      isCheckoutAttemptRetirementRejection(data)
    ) {
      throw new CheckoutAttemptRetiredError();
    }

    throw new Error(`Supabase request failed: ${response.status}`);
  }

  return data;
}

// ============================================================
// 7. CENTRALIZED COMMERCE SERVICES
// ============================================================

// Currency, market and shipping configuration
// are loaded from the commerce_settings table.

const commerceService = createCommerceService({
  paymentDb,
});

const shippingService = createShippingService({
  paymentDb,
});

// ============================================================
// 8. RAW-BODY WEBHOOK ROUTES
// ============================================================

// Signature-verified webhooks must be registered
// before express.json() consumes the raw body.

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
// 9. STANDARD JSON MIDDLEWARE
// ============================================================

app.use(
  express.json({
    limit: "100kb",
  }),
);

// ============================================================
// INTERNAL SCHEDULED EMAIL JOBS
// ============================================================

app.use(
  "/api",

  createOrderConfirmationCronRouter({
    paymentDb,
  }),
);

// ============================================================
// 10. AUTHENTICATION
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
// 11. ORDER MANAGEMENT
// ============================================================

// Administrator order management.

app.use(
  "/api/admin",

  requireGithubAdmin,

  createAdminOrderRouter({
    paymentDb,
  }),
);

// Customer order history.

app.use(
  "/api/customers",

  createCustomerOrderRouter({
    paymentDb,
  }),
);

// ============================================================
// 12. HEALTH CHECK
// ============================================================

app.get("/api/health", (_req, res) => {
  return res.json({
    status: "ok",

    service: "shopy-shop-api",
  });
});

// ============================================================
// 13. PUBLIC COMMERCE CONFIGURATION
// ============================================================

// GET /api/commerce/settings
//
// Returns public market configuration.
// No credentials or private database information
// are included in the response.

app.get(
  "/api/commerce/settings",

  async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");

    try {
      const settings = await commerceService.getPublicSettings();

      return res.json(settings);
    } catch (error) {
      console.error("[COMMERCE] Configuration unavailable", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });

      return res.status(503).json({
        code: "COMMERCE_UNAVAILABLE",

        error: "No se ha podido cargar la configuración de la tienda.",
      });
    }
  },
);

// ============================================================
// 14. SHIPPING API
// ============================================================

// Shipping prices and currency are controlled
// by the centralized commerce configuration.
//
// The current shipping provider remains simulated.
// Real carrier integration is required before launch.
//
// Spain is the initial enabled shipping market.
// Additional European destinations will be introduced
// through the shipping service in Phase 5.

const shippingPostalCodeSchema = z
  .object({
    postalCode: z.string().trim().min(1).max(10),
  })
  .strict();

// GET /api/shipping/options?postalCode=12593

app.get(
  "/api/shipping/options",

  async (req, res) => {
    res.setHeader("Cache-Control", "no-store");

    const parsed = shippingPostalCodeSchema.safeParse(req.query);

    if (!parsed.success) {
      return res.status(400).json({
        code: "INVALID_SHIPPING_REQUEST",

        error: "Introduce un código postal válido.",
      });
    }

    try {
      const options = await shippingService.getShippingOptions(
        parsed.data.postalCode,
      );

      return res.json(options);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          code: "INVALID_POSTAL_CODE",

          error: "El código postal no es válido para el mercado actual.",
        });
      }

      if (error instanceof CommerceConfigurationError) {
        console.error("[SHIPPING] Commerce configuration unavailable");

        return res.status(503).json({
          code: "COMMERCE_UNAVAILABLE",

          error: "Las opciones de envío no están disponibles temporalmente.",
        });
      }

      console.error("[SHIPPING] Unable to load shipping options", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });

      return res.status(502).json({
        code: "SHIPPING_UNAVAILABLE",

        error: "No se han podido cargar las opciones de envío.",
      });
    }
  },
);

// ============================================================
// 15. PRODUCT SEARCH
// ============================================================

// Supabase is authoritative for public availability.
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
// 16. ADMIN CATALOG AND PRODUCTS
// ============================================================

// Category and collection management.

app.use(
  "/api",

  createAdminCatalogRouter({
    paymentDb,

    requireAdmin,
  }),
);

// Product administration.

app.use(
  "/api",

  createAdminProductRouter({
    paymentDb,

    requireAdmin,

    syncProduct,
  }),
);

// ============================================================
// 17. CUSTOMER SUPPORT
// ============================================================

// Administrator support management.

app.use(
  "/api",

  createAdminSupportRouter({
    paymentDb,

    requireAdmin,
  }),
);

// Public support with Turnstile, rate limiting,
// request idempotency and optional authentication.

app.use(
  "/api",

  createCustomerSupportRouter({
    paymentDb,
  }),
);

// ============================================================
// 18. EXTERNAL INTEGRATIONS
// ============================================================

// Supplier imports.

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
// 19. CSV PRODUCT IMPORT PARSER
// ============================================================

// Supports standard comma-separated CSV files
// and semicolon-separated European CSV files.
//
// Quoted fields and multiline descriptions are supported.

function detectCsvDelimiter(input) {
  let quoted = false;

  let commas = 0;

  let semicolons = 0;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (char === '"') {
      if (quoted && input[i + 1] === '"') {
        i++;
      } else {
        quoted = !quoted;
      }

      continue;
    }

    if (quoted) {
      continue;
    }

    if (char === "\n") {
      break;
    }

    if (char === ",") {
      commas++;
    }

    if (char === ";") {
      semicolons++;
    }
  }

  return semicolons > commas ? ";" : ",";
}

function parseCsv(text) {
  const rows = [];

  let row = [];

  let field = "";

  let quoted = false;

  let closedQuote = false;

  const input = text.replace(/^\uFEFF/, "");

  const delimiter = detectCsvDelimiter(input);

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (quoted) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';

          i++;
        } else {
          quoted = false;

          closedQuote = true;
        }
      } else {
        field += char;
      }

      continue;
    }

    if (closedQuote && char !== delimiter && char !== "\n" && char !== "\r") {
      throw new Error(
        "Contenido no válido después de un campo entre comillas.",
      );
    }

    if (char === '"') {
      if (field.length > 0 || closedQuote) {
        throw new Error("Formato de comillas CSV no válido.");
      }

      quoted = true;
    } else if (char === delimiter) {
      row.push(field);

      field = "";

      closedQuote = false;
    } else if (char === "\n") {
      row.push(field.replace(/\r$/, ""));

      rows.push(row);

      row = [];

      field = "";

      closedQuote = false;
    } else {
      field += char;
    }
  }

  if (quoted) {
    throw new Error("El archivo CSV contiene un campo sin cerrar.");
  }

  if (field.length > 0 || row.length > 0 || closedQuote) {
    row.push(field.replace(/\r$/, ""));

    rows.push(row);
  }

  const nonEmptyRows = rows.filter((cells) =>
    cells.some((cell) => cell.trim() !== ""),
  );

  if (nonEmptyRows.length < 2) {
    throw new Error("El archivo CSV debe contener encabezados y productos.");
  }

  const headers = nonEmptyRows[0].map((value) => value.trim());

  const requiredHeaders = ["name", "description", "price", "stock", "category"];

  if (
    new Set(headers).size !== headers.length ||
    requiredHeaders.some((header) => !headers.includes(header))
  ) {
    throw new Error(
      "El archivo CSV debe incluir name, description, price, stock y category.",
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
// 20. XML PRODUCT IMPORT PARSER
// ============================================================

function parseXml(text) {
  // Imported product catalogs do not require
  // document type declarations or custom entities.

  if (/<!DOCTYPE|<!ENTITY/i.test(text)) {
    throw new Error("No se permiten declaraciones DOCTYPE o ENTITY.");
  }

  const validation = XMLValidator.validate(text);

  if (validation !== true) {
    throw new Error("El documento XML no es válido.");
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
    throw new Error("El archivo XML debe contener products y product.");
  }

  const products = parsed.products.product;

  return Array.isArray(products) ? products : [products];
}

// ============================================================
// 21. PRODUCT IMPORT — CSV AND XML
// ============================================================

const upload = multer({
  storage: multer.memoryStorage(),

  limits: {
    fileSize: 1024 * 1024,

    files: 1,

    fields: 5,

    fieldSize: 1024,

    parts: 6,
  },
});

// ------------------------------------------------------------
// 21.1. IMPORT CONFIGURATION
// ------------------------------------------------------------

const IMPORT_CURRENCY = "EUR";

const MAX_IMPORT_PRODUCTS = 500;

// ------------------------------------------------------------
// 21.2. MONETARY VALIDATION
// ------------------------------------------------------------

// Accepts decimal points and European decimal commas.
//
// Examples:
// 19.95
// 19,95
// 20
//
// Rejects empty values, scientific notation,
// negative values and excessive decimal precision.

const importPriceSchema = z.preprocess(
  (value) => {
    if (typeof value !== "string") {
      return value;
    }

    const normalized = value.trim();

    if (!/^\d+(?:[.,]\d{1,2})?$/.test(normalized)) {
      return value;
    }

    return Number(normalized.replace(",", "."));
  },

  moneySchema.refine(
    (value) => value > 0,

    "El precio debe ser superior a cero.",
  ),
);

const importStockSchema = z.preprocess(
  (value) => {
    if (typeof value !== "string") {
      return value;
    }

    const normalized = value.trim();

    if (!/^\d+$/.test(normalized)) {
      return value;
    }

    return Number(normalized);
  },

  z.number().int().min(0).max(1_000_000),
);

// ------------------------------------------------------------
// 21.3. CURRENCY VALIDATION
// ------------------------------------------------------------

// Currency may be omitted in a manually prepared file.
// In that case the import contract is EUR.
//
// Explicit non-EUR currencies are rejected.

const importCurrencySchema = z.preprocess(
  (value) => {
    if (typeof value === "string") {
      return value.trim().toUpperCase();
    }

    return value;
  },

  z.literal(IMPORT_CURRENCY),
);

// ------------------------------------------------------------
// 21.4. PRODUCT VALIDATION
// ------------------------------------------------------------

const productSchema = z.object({
  name: z.string().trim().min(1).max(200),

  description: z.string().trim().max(5000),

  price: importPriceSchema,

  currency: importCurrencySchema,

  stock: importStockSchema,

  category: z.string().trim().min(1).max(100),

  image_url: z.union([
    z
      .url({
        protocol: /^https$/,
      })
      .max(2048),

    z.literal(""),
  ]),
});

function validateProduct(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    input.__invalidCsv
  ) {
    return productSchema.safeParse({});
  }

  return productSchema.safeParse({
    name: input.name,

    description: input.description ?? "",

    price: input.price,

    currency: input.currency ?? input["@_currency"] ?? IMPORT_CURRENCY,

    stock: input.stock,

    category: input.category,

    image_url: input.image_url ?? "",
  });
}

// ------------------------------------------------------------
// 21.5. DATABASE RESPONSE VALIDATION
// ------------------------------------------------------------

const importedProductSchema = z.object({
  id: z.uuid(),

  currency: z.literal(IMPORT_CURRENCY),

  publication_status: z.literal("draft"),
});

// ------------------------------------------------------------
// 21.6. PRODUCT IMPORT ENDPOINT
// ------------------------------------------------------------

// POST /api/products/import
//
// Requires a valid GitHub administrator session.
//
// All imported products remain drafts until reviewed
// and published through the administration interface.

app.post(
  "/api/products/import",

  requireAdmin,

  upload.single("file"),

  async (req, res) => {
    res.setHeader("Cache-Control", "no-store, private, max-age=0");

    // --------------------------------------------------------
    // A. Validate uploaded file
    // --------------------------------------------------------

    if (!req.file) {
      return res.status(400).json({
        code: "IMPORT_FILE_REQUIRED",

        error: "Sube un archivo CSV o XML utilizando el campo file.",
      });
    }

    const filename = req.file.originalname.toLowerCase();

    if (!filename.endsWith(".csv") && !filename.endsWith(".xml")) {
      return res.status(400).json({
        code: "INVALID_IMPORT_FORMAT",

        error: "Solo se admiten archivos CSV y XML.",
      });
    }

    // --------------------------------------------------------
    // B. Verify store configuration
    // --------------------------------------------------------

    const settings = await commerceService.getSettings();

    if (settings.currency !== IMPORT_CURRENCY) {
      return res.status(503).json({
        code: "IMPORT_CURRENCY_CONFIGURATION_ERROR",

        error:
          "La tienda debe estar configurada en EUR para importar productos.",
      });
    }

    // --------------------------------------------------------
    // C. Validate optional import currency declaration
    // --------------------------------------------------------

    const declaredCurrency = importCurrencySchema.safeParse(
      req.body?.currency ?? IMPORT_CURRENCY,
    );

    if (!declaredCurrency.success) {
      return res.status(422).json({
        code: "UNSUPPORTED_IMPORT_CURRENCY",

        error: "Solo se pueden importar productos con precios en EUR.",
      });
    }

    // --------------------------------------------------------
    // D. Parse uploaded file
    // --------------------------------------------------------

    let records;

    try {
      const content = new TextDecoder(
        "utf-8",

        {
          fatal: true,
        },
      ).decode(req.file.buffer);

      records = filename.endsWith(".csv")
        ? parseCsv(content)
        : parseXml(content);
    } catch (error) {
      return res.status(400).json({
        code: "IMPORT_PARSE_FAILED",

        error: "No se ha podido leer el archivo de importación.",

        details: error instanceof Error ? error.message : "Formato no válido.",
      });
    }

    if (records.length === 0 || records.length > MAX_IMPORT_PRODUCTS) {
      return res.status(400).json({
        code: "INVALID_IMPORT_SIZE",

        error: `La importación debe contener entre 1 y ${MAX_IMPORT_PRODUCTS} productos.`,
      });
    }

    // --------------------------------------------------------
    // E. Validate imported products
    // --------------------------------------------------------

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

        currency: IMPORT_CURRENCY,

        stock: result.data.stock,

        category: result.data.category,

        image_url: result.data.image_url,

        // Imported products must be reviewed before
        // they become available to customers.

        publication_status: "draft",

        published_at: null,
      });
    });

    if (validProducts.length === 0) {
      return res.status(422).json({
        code: "NO_VALID_IMPORT_PRODUCTS",

        error: "No se han encontrado productos válidos.",

        currency: IMPORT_CURRENCY,

        imported: 0,

        rejected: errors.length,

        errors,
      });
    }

    // --------------------------------------------------------
    // F. Save validated products
    // --------------------------------------------------------

    try {
      const inserted = await paymentDb(
        "/rest/v1/products",

        {
          method: "POST",

          headers: {
            Prefer: "return=representation",
          },

          body: JSON.stringify(validProducts),
        },
      );

      const validatedResponse = z
        .array(importedProductSchema)
        .safeParse(inserted);

      if (
        !validatedResponse.success ||
        validatedResponse.data.length !== validProducts.length
      ) {
        console.error("[IMPORT] Unexpected database response");

        return res.status(502).json({
          code: "IMPORT_VERIFICATION_FAILED",

          error:
            "No se ha podido verificar la importación. Revisa el catálogo antes de volver a intentarlo.",
        });
      }

      // Draft products are intentionally not added
      // to the public Algolia search index.
      //
      // The admin publication endpoint will synchronize
      // them when they become active.

      return res.status(201).json({
        message: "Productos importados correctamente como borradores.",

        currency: IMPORT_CURRENCY,

        publicationStatus: "draft",

        received: records.length,

        imported: inserted.length,

        rejected: errors.length,

        errors,

        products: inserted,
      });
    } catch (error) {
      console.error("[IMPORT] Product import failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });

      return res.status(502).json({
        code: "PRODUCT_IMPORT_FAILED",

        error: "No se han podido guardar los productos importados.",
      });
    }
  },
);

// ============================================================
// 22. SECURE CHECKOUT AND ORDER CONFIRMATION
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
// 23. GLOBAL ERROR HANDLER
// ============================================================

app.use((error, _req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        code: "IMPORT_FILE_TOO_LARGE",

        error: "El archivo no puede superar 1 MB.",
      });
    }

    return res.status(400).json({
      code: "INVALID_FILE_UPLOAD",

      error: "El archivo o los campos enviados no son válidos.",
    });
  }

  if (error instanceof SyntaxError && "body" in error) {
    return res.status(400).json({
      code: "INVALID_JSON",

      error: "El contenido JSON de la solicitud no es válido.",
    });
  }

  if (error?.type === "entity.too.large") {
    return res.status(413).json({
      code: "REQUEST_TOO_LARGE",

      error: "La solicitud supera el tamaño permitido.",
    });
  }

  if (error?.type === "encoding.unsupported") {
    return res.status(415).json({
      code: "UNSUPPORTED_ENCODING",

      error: "La codificación de la solicitud no es compatible.",
    });
  }

  if (error instanceof CommerceConfigurationError) {
    return res.status(503).json({
      code: "COMMERCE_UNAVAILABLE",

      error: "La tienda no está disponible temporalmente.",
    });
  }

  console.error("[API ERROR]", {
    errorName: error instanceof Error ? error.name : "UnknownError",
  });

  return res.status(500).json({
    code: "INTERNAL_SERVER_ERROR",

    error: "Se ha producido un error inesperado.",
  });
});

// ============================================================
// 24. SERVER STARTUP AND VERCEL EXPORT
// ============================================================

export default app;

if (!process.env.VERCEL) {
  const reconciliationEnabled = z
    .enum(["true", "false"])
    .parse(
      process.env.PAYMENT_RECONCILIATION_ENABLED ?? "false",
    ) === "true";

  const reconciliationWorker =
    createPaymentReconciliationWorker({
      stripe,
      paymentDb,
      intervalMs: 60_000,
      batchSize: 10,
      maxPages: 5,
    });

  const server = app.listen(PORT, () => {
    console.log(`SururHome API running on http://localhost:${PORT}`);

    const stopEmailWorker = startOrderConfirmationWorker({
      paymentDb,
    });

    if (reconciliationEnabled) {
      reconciliationWorker.start();
    }

    server.once("close", () => {
      stopEmailWorker();

      void reconciliationWorker.stop();
    });
  });
}
