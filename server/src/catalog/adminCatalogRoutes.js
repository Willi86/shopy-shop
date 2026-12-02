import { Router } from "express";
import { z } from "zod";

// ============================================================
// VALIDATION
// ============================================================

const idSchema = z.uuid();

const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

const imageUrlSchema = z
  .url()
  .max(2048)
  .refine((value) => value.startsWith("https://"))
  .nullable();

const catalogEntrySchema = z.strictObject({
  name: z.string().trim().min(1).max(120),

  slug: slugSchema,

  description: z.string().trim().max(5000).nullable().default(null),

  imageUrl: imageUrlSchema.default(null),

  imageAlt: z.string().trim().max(250).nullable().default(null),

  seoTitle: z.string().trim().max(120).nullable().default(null),

  seoDescription: z.string().trim().max(320).nullable().default(null),

  sortOrder: z.number().int().min(0).max(100000).default(0),

  isActive: z.boolean().default(false),
});

const categoryCreateSchema = catalogEntrySchema;

const categoryUpdateSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(120),
    slug: slugSchema,
    description: z.string().trim().max(5000).nullable(),
    imageUrl: imageUrlSchema,
    imageAlt: z.string().trim().max(250).nullable(),
    seoTitle: z.string().trim().max(120).nullable(),
    seoDescription: z.string().trim().max(320).nullable(),
    sortOrder: z.number().int().min(0).max(100000),
    isActive: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0);

const collectionCreateSchema = catalogEntrySchema
  .extend({
    isFeatured: z.boolean().default(false),

    startsAt: z.iso.datetime({ offset: true }).nullable().default(null),

    endsAt: z.iso.datetime({ offset: true }).nullable().default(null),
  })
  .refine(
    (value) =>
      !value.startsAt ||
      !value.endsAt ||
      Date.parse(value.endsAt) > Date.parse(value.startsAt),
    {
      path: ["endsAt"],
      message:
        "La fecha de finalización debe ser posterior a la fecha de inicio.",
    },
  );

const collectionUpdateSchema = z
  .strictObject({
    ...categoryUpdateSchema.shape,

    isFeatured: z.boolean().optional(),

    startsAt: z.iso.datetime({ offset: true }).nullable().optional(),

    endsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

// ============================================================
// DATABASE COLUMNS
// ============================================================

const CATEGORY_COLUMNS = [
  "id",
  "name",
  "slug",
  "description",
  "image_url",
  "image_alt",
  "seo_title",
  "seo_description",
  "sort_order",
  "is_active",
  "created_at",
  "updated_at",
].join(",");

const COLLECTION_COLUMNS = [
  CATEGORY_COLUMNS,
  "is_featured",
  "starts_at",
  "ends_at",
].join(",");

// ============================================================
// FIELD MAPPING
// ============================================================

const FIELD_MAP = {
  name: "name",
  slug: "slug",
  description: "description",
  imageUrl: "image_url",
  imageAlt: "image_alt",
  seoTitle: "seo_title",
  seoDescription: "seo_description",
  sortOrder: "sort_order",
  isActive: "is_active",
  isFeatured: "is_featured",
  startsAt: "starts_at",
  endsAt: "ends_at",
};

function toDatabaseRecord(input) {
  const record = {};

  for (const [key, value] of Object.entries(input)) {
    const databaseField = FIELD_MAP[key];

    if (databaseField && value !== undefined) {
      record[databaseField] = value;
    }
  }

  return record;
}

function toCategoryResponse(row) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    imageUrl: row.image_url,
    imageAlt: row.image_alt,
    seoTitle: row.seo_title,
    seoDescription: row.seo_description,
    sortOrder: row.sort_order,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toCollectionResponse(row) {
  return {
    ...toCategoryResponse(row),

    isFeatured: row.is_featured,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
  };
}

// ============================================================
// RESPONSE HELPERS
// ============================================================

function preventCaching(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");

  next();
}

function sendValidationError(res, error) {
  return res.status(400).json({
    error: "Los datos proporcionados no son válidos.",
    code: "INVALID_CATALOG_DATA",

    fields: error.issues.map((issue) => ({
      field: issue.path.join("."),
      code: issue.code,
      message: "Revisa el valor de este campo.",
    })),
  });
}

function sendNotFound(res) {
  return res.status(404).json({
    error: "No se ha encontrado el elemento solicitado.",
    code: "CATALOG_ENTRY_NOT_FOUND",
  });
}

function sendSlugConflict(res) {
  return res.status(409).json({
    error: "Ya existe un elemento con esta URL.",
    code: "CATALOG_SLUG_CONFLICT",
  });
}

function sendScheduleError(res) {
  return res.status(400).json({
    error: "La fecha de finalización debe ser posterior a la fecha de inicio.",
    code: "INVALID_COLLECTION_SCHEDULE",
  });
}

function sendServerError(res, operation, error) {
  console.error("Admin catalog operation failed", {
    operation,

    errorName: error instanceof Error ? error.name : "UnknownError",
  });

  return res.status(502).json({
    error: "No se ha podido completar la operación. Inténtalo de nuevo.",
    code: "CATALOG_OPERATION_FAILED",
  });
}

// ============================================================
// DATABASE HELPERS
// ============================================================

async function findEntryById(paymentDb, table, columns, id) {
  const params = new URLSearchParams({
    select: columns,
    id: `eq.${id}`,
    limit: "1",
  });

  const rows = await paymentDb(`/rest/v1/${table}?${params.toString()}`);

  return rows[0] ?? null;
}

async function slugExists(paymentDb, table, slug, excludedId = null) {
  const params = new URLSearchParams({
    select: "id",
    slug: `eq.${slug}`,
    limit: "1",
  });

  if (excludedId) {
    params.set("id", `neq.${excludedId}`);
  }

  const rows = await paymentDb(`/rest/v1/${table}?${params.toString()}`);

  return rows.length > 0;
}

async function createEntry(paymentDb, table, columns, input) {
  const params = new URLSearchParams({
    select: columns,
  });

  const rows = await paymentDb(`/rest/v1/${table}?${params.toString()}`, {
    method: "POST",

    headers: {
      Prefer: "return=representation",
    },

    body: JSON.stringify(toDatabaseRecord(input)),
  });

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error("Invalid catalog creation response");
  }

  return rows[0];
}

async function updateEntry(paymentDb, table, columns, id, input) {
  const params = new URLSearchParams({
    select: columns,
    id: `eq.${id}`,
  });

  const rows = await paymentDb(`/rest/v1/${table}?${params.toString()}`, {
    method: "PATCH",

    headers: {
      Prefer: "return=representation",
    },

    body: JSON.stringify(toDatabaseRecord(input)),
  });

  if (!Array.isArray(rows)) {
    throw new Error("Invalid catalog update response");
  }

  return rows[0] ?? null;
}

// ============================================================
// GENERIC CATALOG ROUTES
// ============================================================

function registerCatalogRoutes(router, paymentDb, configuration) {
  const {
    path,
    table,
    columns,
    createSchema,
    updateSchema,
    mapResponse,
    isCollection = false,
  } = configuration;

  // ==========================================================
  // LIST ALL ENTRIES
  // ==========================================================

  router.get(path, async (_req, res) => {
    try {
      const params = new URLSearchParams({
        select: columns,
        order: "sort_order.asc,name.asc,id.asc",
      });

      const rows = await paymentDb(`/rest/v1/${table}?${params.toString()}`);

      return res.status(200).json({
        data: rows.map(mapResponse),
      });
    } catch (error) {
      return sendServerError(res, `list_${table}`, error);
    }
  });

  // ==========================================================
  // CREATE ENTRY
  // ==========================================================

  router.post(path, async (req, res) => {
    const parsed = createSchema.safeParse(req.body);

    if (!parsed.success) {
      return sendValidationError(res, parsed.error);
    }

    const input = parsed.data;

    try {
      if (await slugExists(paymentDb, table, input.slug)) {
        return sendSlugConflict(res);
      }

      const row = await createEntry(paymentDb, table, columns, input);

      return res.status(201).json({
        data: mapResponse(row),

        message: isCollection
          ? "Colección creada correctamente."
          : "Categoría creada correctamente.",
      });
    } catch (error) {
      return sendServerError(res, `create_${table}`, error);
    }
  });

  // ==========================================================
  // UPDATE ENTRY
  // ==========================================================

  router.patch(`${path}/:id`, async (req, res) => {
    const parsedId = idSchema.safeParse(req.params.id);

    if (!parsedId.success) {
      return res.status(400).json({
        error: "El identificador no es válido.",
        code: "INVALID_CATALOG_ID",
      });
    }

    const parsed = updateSchema.safeParse(req.body);

    if (!parsed.success) {
      return sendValidationError(res, parsed.error);
    }

    const id = parsedId.data.toLowerCase();
    const input = parsed.data;

    try {
      const existing = await findEntryById(paymentDb, table, columns, id);

      if (!existing) {
        return sendNotFound(res);
      }

      // Check for conflicting slugs.

      if (
        input.slug !== undefined &&
        input.slug !== existing.slug &&
        (await slugExists(paymentDb, table, input.slug, id))
      ) {
        return sendSlugConflict(res);
      }

      // Validate the complete collection schedule,
      // including fields omitted from the PATCH request.

      if (isCollection) {
        const startsAt =
          input.startsAt !== undefined ? input.startsAt : existing.starts_at;

        const endsAt =
          input.endsAt !== undefined ? input.endsAt : existing.ends_at;

        if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
          return sendScheduleError(res);
        }
      }

      const row = await updateEntry(paymentDb, table, columns, id, input);

      if (!row) {
        return sendNotFound(res);
      }

      return res.status(200).json({
        data: mapResponse(row),

        message: isCollection
          ? "Colección actualizada correctamente."
          : "Categoría actualizada correctamente.",
      });
    } catch (error) {
      return sendServerError(res, `update_${table}`, error);
    }
  });
}

// ============================================================
// ADMIN CATALOG ROUTER
// ============================================================

export function createAdminCatalogRouter({ paymentDb, requireAdmin }) {
  if (typeof paymentDb !== "function") {
    throw new Error("Catalog database client is required");
  }

  if (typeof requireAdmin !== "function") {
    throw new Error("Administrator middleware is required");
  }

  const router = Router();

  // Protect all catalog administration endpoints.
  // Do not apply this middleware to unrelated API routes.

  router.use("/admin/catalog", preventCaching, requireAdmin);

  // Categories

  registerCatalogRoutes(router, paymentDb, {
    path: "/admin/catalog/categories",
    table: "categories",
    columns: CATEGORY_COLUMNS,

    createSchema: categoryCreateSchema,
    updateSchema: categoryUpdateSchema,

    mapResponse: toCategoryResponse,
  });

  // Collections

  registerCatalogRoutes(router, paymentDb, {
    path: "/admin/catalog/collections",
    table: "collections",
    columns: COLLECTION_COLUMNS,

    createSchema: collectionCreateSchema,
    updateSchema: collectionUpdateSchema,

    mapResponse: toCollectionResponse,

    isCollection: true,
  });

  return router;
}
