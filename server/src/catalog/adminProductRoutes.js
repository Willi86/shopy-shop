import { Router } from "express";
import { z } from "zod";

import {
  createCommerceService,
  CommerceConfigurationError,
  currencySchema,
  moneySchema,
} from "../commerce/commerceService.js";

// ============================================================
// 1. VALIDATION
// ============================================================

const uuidSchema = z.uuid();

const publicationSchema = z.enum(["draft", "active", "archived"]);

const productSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),

  description: z.string().trim().max(20000),

  price: moneySchema,

  currency: currencySchema,

  stock: z.number().int().min(0).max(1000000),

  categoryId: uuidSchema.nullable(),

  articleNumber: z.string().trim().min(1).max(120).nullable(),

  imageUrl: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .nullable(),
});

const createProductSchema = productSchema.extend({
  currency: currencySchema.optional(),

  categoryId: productSchema.shape.categoryId.default(null),

  articleNumber: productSchema.shape.articleNumber.default(null),

  imageUrl: productSchema.shape.imageUrl.default(null),
});

const updateProductSchema = productSchema
  .partial()
  .superRefine((value, context) => {
    if (Object.keys(value).length === 0) {
      context.addIssue({
        code: "custom",
        message: "No se han proporcionado cambios.",
      });
    }

    if (value.currency !== undefined && value.price === undefined) {
      context.addIssue({
        code: "custom",
        path: ["price"],
        message: "Debes indicar el precio al cambiar la moneda.",
      });
    }
  });

const updatePublicationSchema = z.strictObject({
  publicationStatus: publicationSchema,
});

const updateCollectionsSchema = z.strictObject({
  collectionIds: z
    .array(uuidSchema)
    .max(100)
    .transform((ids) => [...new Set(ids)]),
});

const listProductsSchema = z.strictObject({
  page: z.coerce.number().int().min(1).max(10000).default(1),

  limit: z.coerce.number().int().min(1).max(100).default(50),

  publicationStatus: publicationSchema.optional(),

  categoryId: uuidSchema.optional(),

  currency: currencySchema.optional(),
});

// ============================================================
// 2. DATABASE CONFIGURATION
// ============================================================

const PRODUCT_COLUMNS = [
  "id",
  "name",
  "description",
  "price",
  "currency",
  "stock",
  "category",
  "category_id",
  "article_number",
  "image_url",
  "publication_status",
  "published_at",
  "created_at",
  "updated_at",
  "product_collections(collection_id,sort_order)",
].join(",");

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);

    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

// ============================================================
// 3. RESPONSE MAPPING
// ============================================================

function mapProduct(row) {
  return {
    id: row.id,

    name: row.name,

    description: row.description ?? "",

    price: moneySchema.parse(Number(row.price)),

    currency: currencySchema.parse(row.currency),

    stock: row.stock,

    category: row.category ?? "",

    categoryId: row.category_id ?? null,

    articleNumber: row.article_number ?? null,

    imageUrl: row.image_url ?? null,

    publicationStatus: row.publication_status,

    publishedAt: row.published_at ?? null,

    createdAt: row.created_at,

    updatedAt: row.updated_at,

    collectionIds: (row.product_collections ?? []).map(
      (entry) => entry.collection_id,
    ),
  };
}

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");

  next();
}

function parseInput(schema, value) {
  const result = schema.safeParse(value);

  if (!result.success) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Los datos proporcionados no son válidos.",
    );
  }

  return result.data;
}

function handleError(res, error, operation) {
  if (error instanceof ApiError) {
    return res.status(error.status).json({
      error: error.message,

      code: error.code,
    });
  }

  if (error instanceof CommerceConfigurationError) {
    return res.status(503).json({
      error: "La configuración de la tienda no está disponible.",

      code: "COMMERCE_CONFIGURATION_UNAVAILABLE",
    });
  }

  console.error("[AdminProducts]", {
    operation,

    errorName: error?.name ?? "UnknownError",
  });

  return res.status(502).json({
    error: "No se ha podido completar la operación.",

    code: "PRODUCT_SERVICE_UNAVAILABLE",
  });
}

// ============================================================
// 4. ADMIN PRODUCT ROUTER
// ============================================================

export function createAdminProductRouter({
  paymentDb,
  requireAdmin,
  syncProduct,
}) {
  if (
    typeof paymentDb !== "function" ||
    typeof requireAdmin !== "function" ||
    typeof syncProduct !== "function"
  ) {
    throw new TypeError("Admin product router dependencies are required.");
  }

  const router = Router();

  const commerce = createCommerceService({
    paymentDb,
  });

  router.use("/admin/products", preventCaching, requireAdmin);

  // ==========================================================
  // 5. DATABASE HELPERS
  // ==========================================================

  async function getProduct(productId) {
    const params = new URLSearchParams({
      select: PRODUCT_COLUMNS,

      id: `eq.${productId}`,

      limit: "1",
    });

    const rows = await paymentDb(`/rest/v1/products?${params}`);

    const product = rows?.[0];

    if (!product) {
      throw new ApiError(404, "PRODUCT_NOT_FOUND", "El producto no existe.");
    }

    return product;
  }

  async function getCategory(categoryId) {
    if (categoryId === null) {
      return null;
    }

    const params = new URLSearchParams({
      select: "id,name,is_active",

      id: `eq.${categoryId}`,

      limit: "1",
    });

    const rows = await paymentDb(`/rest/v1/categories?${params}`);

    const category = rows?.[0];

    if (!category) {
      throw new ApiError(
        400,
        "CATEGORY_NOT_FOUND",
        "La categoría seleccionada no existe.",
      );
    }

    return category;
  }

  async function ensureArticleNumberAvailable(articleNumber, productId = null) {
    if (articleNumber === null) {
      return;
    }

    const params = new URLSearchParams({
      select: "id",

      article_number: `eq.${articleNumber}`,

      limit: "1",
    });

    if (productId) {
      params.set("id", `neq.${productId}`);
    }

    const rows = await paymentDb(`/rest/v1/products?${params}`);

    if (rows?.length > 0) {
      throw new ApiError(
        409,
        "ARTICLE_NUMBER_EXISTS",
        "El número de artículo ya está en uso.",
      );
    }
  }

  async function updateProduct(productId, payload) {
    const params = new URLSearchParams({
      id: `eq.${productId}`,

      select: "id",
    });

    const rows = await paymentDb(`/rest/v1/products?${params}`, {
      method: "PATCH",

      headers: {
        Prefer: "return=representation",
      },

      body: JSON.stringify({
        ...payload,

        updated_at: new Date().toISOString(),
      }),
    });

    if (!rows?.[0]) {
      throw new ApiError(404, "PRODUCT_NOT_FOUND", "El producto no existe.");
    }

    return getProduct(productId);
  }

  async function synchronizeProduct(productId) {
    try {
      await syncProduct(productId);

      return {
        status: "synced",

        warning: null,
      };
    } catch (error) {
      console.error("[AdminProducts] Search sync failed", {
        productId,

        errorName: error?.name ?? "UnknownError",
      });

      return {
        status: "failed",

        warning:
          "El producto se ha guardado, pero no se ha podido actualizar el buscador.",
      };
    }
  }

  // ==========================================================
  // 6. PUBLICATION VALIDATION
  // ==========================================================

  async function ensurePublishable({ category, currency, price }) {
    if (!category || !category.is_active) {
      throw new ApiError(
        409,
        "ACTIVE_CATEGORY_REQUIRED",
        "Selecciona una categoría activa antes de publicar el producto.",
      );
    }

    const settings = await commerce.getSettings();

    if (currency !== settings.currency) {
      throw new ApiError(
        409,
        "PRODUCT_CURRENCY_MISMATCH",
        `El producto debe utilizar la moneda de la tienda: ${settings.currency}.`,
      );
    }

    const parsedPrice = moneySchema.safeParse(Number(price));

    if (!parsedPrice.success || parsedPrice.data <= 0) {
      throw new ApiError(
        409,
        "INVALID_PUBLICATION_PRICE",
        "El producto debe tener un precio válido superior a cero.",
      );
    }
  }

  // ==========================================================
  // 7. GET /admin/products
  // ==========================================================

  router.get("/admin/products", async (req, res) => {
    try {
      const input = parseInput(listProductsSchema, req.query);

      const offset = (input.page - 1) * input.limit;

      const params = new URLSearchParams({
        select: PRODUCT_COLUMNS,

        order: "created_at.desc,id.asc",

        offset: String(offset),

        limit: String(input.limit + 1),
      });

      if (input.publicationStatus) {
        params.set("publication_status", `eq.${input.publicationStatus}`);
      }

      if (input.categoryId) {
        params.set("category_id", `eq.${input.categoryId}`);
      }

      if (input.currency) {
        params.set("currency", `eq.${input.currency}`);
      }

      const rows = await paymentDb(`/rest/v1/products?${params}`);

      if (!Array.isArray(rows)) {
        throw new Error("Invalid product list response");
      }

      return res.json({
        data: rows.slice(0, input.limit).map(mapProduct),

        pagination: {
          page: input.page,

          limit: input.limit,

          hasNextPage: rows.length > input.limit,
        },
      });
    } catch (error) {
      return handleError(res, error, "list-products");
    }
  });

  // ==========================================================
  // 8. GET /admin/products/:id
  // ==========================================================

  router.get("/admin/products/:id", async (req, res) => {
    try {
      const productId = parseInput(uuidSchema, req.params.id);

      const product = await getProduct(productId);

      return res.json({
        data: mapProduct(product),
      });
    } catch (error) {
      return handleError(res, error, "get-product");
    }
  });

  // ==========================================================
  // 9. POST /admin/products
  // ==========================================================

  router.post("/admin/products", async (req, res) => {
    try {
      const input = parseInput(createProductSchema, req.body);

      const settings = await commerce.getSettings();

      const currency = input.currency ?? settings.currency;

      const category = await getCategory(input.categoryId);

      await ensureArticleNumberAvailable(input.articleNumber);

      const rows = await paymentDb("/rest/v1/products?select=id", {
        method: "POST",

        headers: {
          Prefer: "return=representation",
        },

        body: JSON.stringify({
          name: input.name,

          description: input.description,

          price: input.price,

          currency,

          stock: input.stock,

          category: category?.name ?? "",

          category_id: input.categoryId,

          article_number: input.articleNumber,

          image_url: input.imageUrl,

          publication_status: "draft",

          published_at: null,
        }),
      });

      const productId = rows?.[0]?.id;

      if (!productId) {
        throw new Error("Product creation returned no ID.");
      }

      const product = await getProduct(productId);

      return res.status(201).json({
        message: "Producto creado como borrador.",

        data: mapProduct(product),

        searchSync: {
          status: "not_required",

          warning: null,
        },
      });
    } catch (error) {
      return handleError(res, error, "create-product");
    }
  });

  // ==========================================================
  // 10. PATCH /admin/products/:id
  // ==========================================================

  router.patch("/admin/products/:id", async (req, res) => {
    try {
      const productId = parseInput(uuidSchema, req.params.id);

      const input = parseInput(updateProductSchema, req.body);

      const currentProduct = await getProduct(productId);

      const payload = {};

      if (input.name !== undefined) {
        payload.name = input.name;
      }

      if (input.description !== undefined) {
        payload.description = input.description;
      }

      if (input.price !== undefined) {
        payload.price = input.price;
      }

      if (input.currency !== undefined) {
        payload.currency = input.currency;
      }

      if (input.stock !== undefined) {
        payload.stock = input.stock;
      }

      if (input.imageUrl !== undefined) {
        payload.image_url = input.imageUrl;
      }

      if (input.articleNumber !== undefined) {
        await ensureArticleNumberAvailable(input.articleNumber, productId);

        payload.article_number = input.articleNumber;
      }

      if (input.categoryId !== undefined) {
        const category = await getCategory(input.categoryId);

        payload.category_id = input.categoryId;

        payload.category = category?.name ?? "";
      }

      // Validate the final state of active products.

      if (currentProduct.publication_status === "active") {
        const effectiveCategoryId =
          input.categoryId !== undefined
            ? input.categoryId
            : currentProduct.category_id;

        const effectiveCurrency = input.currency ?? currentProduct.currency;

        const effectivePrice = input.price ?? currentProduct.price;

        const category = await getCategory(effectiveCategoryId);

        await ensurePublishable({
          category,

          currency: effectiveCurrency,

          price: effectivePrice,
        });
      }

      const product = await updateProduct(productId, payload);

      const searchSync = await synchronizeProduct(productId);

      return res.json({
        message: "Producto actualizado.",

        data: mapProduct(product),

        searchSync,
      });
    } catch (error) {
      return handleError(res, error, "update-product");
    }
  });

  // ==========================================================
  // 11. PATCH /admin/products/:id/publication
  // ==========================================================

  router.patch("/admin/products/:id/publication", async (req, res) => {
    try {
      const productId = parseInput(uuidSchema, req.params.id);

      const input = parseInput(updatePublicationSchema, req.body);

      const currentProduct = await getProduct(productId);

      if (input.publicationStatus === "active") {
        const category = await getCategory(currentProduct.category_id);

        await ensurePublishable({
          category,

          currency: currentProduct.currency,

          price: currentProduct.price,
        });
      }

      const publishedAt =
        input.publicationStatus === "active"
          ? (currentProduct.published_at ?? new Date().toISOString())
          : currentProduct.published_at;

      const product = await updateProduct(productId, {
        publication_status: input.publicationStatus,

        published_at: publishedAt,
      });

      const searchSync = await synchronizeProduct(productId);

      const messages = {
        draft: "Producto guardado como borrador.",

        active: "Producto publicado.",

        archived: "Producto archivado.",
      };

      return res.json({
        message: messages[input.publicationStatus],

        data: mapProduct(product),

        searchSync,
      });
    } catch (error) {
      return handleError(res, error, "update-publication");
    }
  });

  // ==========================================================
  // 12. PUT /admin/products/:id/collections
  // ==========================================================

  router.put("/admin/products/:id/collections", async (req, res) => {
    try {
      const productId = parseInput(uuidSchema, req.params.id);

      const input = parseInput(updateCollectionsSchema, req.body);

      await getProduct(productId);

      if (input.collectionIds.length > 0) {
        const params = new URLSearchParams({
          select: "id",

          id: `in.(${input.collectionIds.join(",")})`,
        });

        const collections = await paymentDb(`/rest/v1/collections?${params}`);

        if (
          !Array.isArray(collections) ||
          collections.length !== input.collectionIds.length
        ) {
          throw new ApiError(
            400,
            "COLLECTION_NOT_FOUND",
            "Una o más colecciones no existen.",
          );
        }
      }

      await paymentDb("/rest/v1/rpc/set_product_collections", {
        method: "POST",

        body: JSON.stringify({
          p_product_id: productId,

          p_collection_ids: input.collectionIds,
        }),
      });

      const product = await getProduct(productId);

      const searchSync = await synchronizeProduct(productId);

      return res.json({
        message: "Colecciones actualizadas.",

        data: mapProduct(product),

        searchSync,
      });
    } catch (error) {
      return handleError(res, error, "update-collections");
    }
  });

  return router;
}
