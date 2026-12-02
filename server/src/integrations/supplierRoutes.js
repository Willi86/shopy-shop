import { Router } from "express";
import { z } from "zod";

import { fetchSupplierCatalog } from "./supplierAdapter.js";
import { trySyncProducts } from "./algoliaSync.js";

import {
  createCommerceService,
  CommerceConfigurationError,
  currencySchema,
  moneySchema,
} from "../commerce/commerceService.js";

// ============================================================
// 1. VALIDATION
// ============================================================

const formatSchema = z.enum(["csv", "xml"]);

const supplierProductSchema = z.object({
  article_number: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine(
      (value) => !/["\\\u0000-\u001f]/.test(value),
      "Invalid article number",
    ),

  name: z.string().trim().min(1).max(200),

  description: z.string().max(5000),

  price: moneySchema.refine((value) => value > 0, "Price must be positive"),

  stock: z.number().int().min(0).max(1_000_000),

  category: z.string().trim().min(1).max(100),

  image_url: z.union([z.url({ protocol: /^https$/ }).max(2048), z.literal("")]),
});

const existingProductSchema = z.object({
  id: z.uuid(),

  article_number: z.string(),

  currency: currencySchema,
});

const BATCH_SIZE = 50;

// ============================================================
// 2. SUPPLIER CURRENCY CONFIGURATION
// ============================================================

function getSupplierCurrency() {
  const result = currencySchema.safeParse(
    process.env.SUPPLIER_CURRENCY?.trim().toUpperCase(),
  );

  if (!result.success) {
    throw new CommerceConfigurationError(
      "SUPPLIER_CURRENCY must be explicitly configured",
    );
  }

  return result.data;
}

// ============================================================
// 3. RESPONSE SECURITY
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  next();
}

// ============================================================
// 4. DATABASE HELPERS
// ============================================================

async function findExistingProducts(paymentDb, articleNumbers) {
  const products = [];

  for (let offset = 0; offset < articleNumbers.length; offset += BATCH_SIZE) {
    const batch = articleNumbers.slice(offset, offset + BATCH_SIZE);

    const params = new URLSearchParams({
      select: "id,article_number,currency",

      article_number: `in.(${batch.map((number) => `"${number}"`).join(",")})`,

      limit: String(batch.length),
    });

    const rows = await paymentDb(`/rest/v1/products?${params}`);

    products.push(...z.array(existingProductSchema).parse(rows));
  }

  return products;
}

async function saveSupplierProducts(paymentDb, products) {
  const params = new URLSearchParams({
    on_conflict: "article_number",

    select: "id,article_number,currency",
  });

  const saved = await paymentDb(`/rest/v1/products?${params}`, {
    method: "POST",

    headers: {
      Prefer:
        "resolution=merge-duplicates,return=representation,missing=default",
    },

    body: JSON.stringify(products),
  });

  const validated = z.array(existingProductSchema).parse(saved);

  if (validated.length !== products.length) {
    throw new Error("Database did not confirm all supplier products");
  }

  return validated;
}

// ============================================================
// 5. SUPPLIER ROUTER
// ============================================================

export function createSupplierRouter({ requireAdmin, paymentDb }) {
  const router = Router();

  const commerce = createCommerceService({
    paymentDb,
  });

  router.post(
    "/import/:format",

    preventCaching,

    requireAdmin,

    async (req, res) => {
      // ------------------------------------------------------
      // A. Validate import format
      // ------------------------------------------------------

      const formatResult = formatSchema.safeParse(req.params.format);

      if (!formatResult.success) {
        return res.status(400).json({
          code: "INVALID_SUPPLIER_FORMAT",

          error: "El formato debe ser CSV o XML.",
        });
      }

      const format = formatResult.data;

      // ------------------------------------------------------
      // B. Validate supplier and store currency
      // ------------------------------------------------------

      let supplierCurrency;

      try {
        supplierCurrency = getSupplierCurrency();

        const settings = await commerce.getSettings();

        if (supplierCurrency !== settings.currency) {
          return res.status(409).json({
            code: "SUPPLIER_CURRENCY_MISMATCH",

            error:
              "La moneda del proveedor no coincide con la moneda de la tienda.",

            supplierCurrency,

            storeCurrency: settings.currency,
          });
        }
      } catch (error) {
        console.error("Supplier configuration failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });

        return res.status(503).json({
          code: "SUPPLIER_CONFIGURATION_UNAVAILABLE",

          error: "La configuración del proveedor no está disponible.",
        });
      }

      // ------------------------------------------------------
      // C. Download supplier catalog
      // ------------------------------------------------------

      let catalog;

      try {
        catalog = await fetchSupplierCatalog(format);
      } catch (error) {
        console.error("Supplier download failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });

        return res.status(502).json({
          code: "SUPPLIER_DOWNLOAD_FAILED",

          error: "No se ha podido descargar el catálogo del proveedor.",
        });
      }

      // ------------------------------------------------------
      // D. Validate prices and product data
      // ------------------------------------------------------

      const products = [];

      const errors = [...catalog.skipped];

      for (const product of catalog.products) {
        const parsed = supplierProductSchema.safeParse(product);

        if (!parsed.success) {
          errors.push({
            articleNumber: product.article_number ?? null,

            reason: "El producto contiene datos o precios no válidos.",
          });

          continue;
        }

        products.push({
          ...parsed.data,

          currency: supplierCurrency,
        });
      }

      if (products.length === 0) {
        return res.status(422).json({
          code: "NO_VALID_SUPPLIER_PRODUCTS",

          error: "No se han encontrado productos válidos.",

          received: catalog.received,

          created: 0,

          updated: 0,

          imported: 0,

          skipped: errors.length,

          errors,
        });
      }

      // ------------------------------------------------------
      // E. Prevent cross-currency overwrites
      // ------------------------------------------------------

      let saved;

      let created;

      let updated;

      try {
        const articleNumbers = products.map(
          (product) => product.article_number,
        );

        const existingProducts = await findExistingProducts(
          paymentDb,
          articleNumbers,
        );

        const existingByArticle = new Map(
          existingProducts.map((product) => [product.article_number, product]),
        );

        const conflicts = products.filter((product) => {
          const existing = existingByArticle.get(product.article_number);

          return existing && existing.currency !== supplierCurrency;
        });

        if (conflicts.length > 0) {
          return res.status(409).json({
            code: "PRODUCT_CURRENCY_CONFLICT",

            error:
              "La importación contiene productos con una moneda diferente a la registrada.",

            conflicts: conflicts.map((product) => ({
              articleNumber: product.article_number,

              existingCurrency: existingByArticle.get(product.article_number)
                .currency,

              supplierCurrency,
            })),
          });
        }

        created = products.filter(
          (product) => !existingByArticle.has(product.article_number),
        ).length;

        updated = products.length - created;

        // ----------------------------------------------------
        // F. Save validated products
        // ----------------------------------------------------

        saved = await saveSupplierProducts(paymentDb, products);
      } catch (error) {
        console.error("Supplier import failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });

        return res.status(502).json({
          code: "SUPPLIER_IMPORT_FAILED",

          error: "No se han podido guardar los productos del proveedor.",
        });
      }

      // ------------------------------------------------------
      // G. Synchronize search index
      // ------------------------------------------------------

      // Supabase remains authoritative.
      // An Algolia failure must not undo the import.

      const algoliaResult = await trySyncProducts(saved);

      // ------------------------------------------------------
      // H. Return import summary
      // ------------------------------------------------------

      return res.json({
        message: "Importación del proveedor completada.",

        format: catalog.format,

        industry: catalog.industry,

        currency: supplierCurrency,

        received: catalog.received,

        created,

        updated,

        imported: saved.length,

        skipped: errors.length,

        errors,

        algoliaSynced: algoliaResult.success,

        searchWarning: algoliaResult.warning,
      });
    },
  );

  return router;
}
