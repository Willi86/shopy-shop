import { Router } from "express";
import { z } from "zod";

// ============================================================
// SURURHOME
// Public product search
// ============================================================

const REQUEST_TIMEOUT_MS = 10000;
const MAX_SEARCH_HITS = 1000;
const SEARCH_BATCH_SIZE = 100;

const PRODUCT_COLUMNS = [
  "id",
  "name",
  "description",
  "price",
  "image_url",
  "stock",
  "category",
  "category_id",
  "publication_status",
  "published_at",
  "created_at",
].join(",");

// ============================================================
// 1. REQUEST VALIDATION
// ============================================================

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(120)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

const optionalSlugSchema = z.union([z.literal(""), slugSchema]).default("");

const searchSchema = z.object({
  q: z.string().trim().max(120).default(""),

  category: optionalSlugSchema,

  collection: optionalSlugSchema,

  sort: z
    .enum(["featured", "newest", "price_asc", "price_desc", "name", "name_asc"])
    .default("newest"),

  page: z.coerce.number().int().min(1).max(10000).default(1),

  limit: z.coerce.number().int().min(1).max(50).default(12),
});

const productIdSchema = z.uuid();

// ============================================================
// 2. SORTING
// ============================================================

const DATABASE_SORTING = {
  featured: "published_at.desc,id.asc",
  newest: "published_at.desc,id.asc",
  price_asc: "price.asc,id.asc",
  price_desc: "price.desc,id.asc",
  name: "name.asc,id.asc",
  name_asc: "name.asc,id.asc",
};

const nameCollator = new Intl.Collator("es", {
  sensitivity: "base",
  numeric: true,
});

function sortSearchProducts(products, sort) {
  const result = [...products];

  switch (sort) {
    case "price_asc":
      result.sort(
        (a, b) => Number(a.price) - Number(b.price) || a.id.localeCompare(b.id),
      );
      break;

    case "price_desc":
      result.sort(
        (a, b) => Number(b.price) - Number(a.price) || a.id.localeCompare(b.id),
      );
      break;

    case "name":
    case "name_asc":
      result.sort(
        (a, b) =>
          nameCollator.compare(a.name, b.name) || a.id.localeCompare(b.id),
      );
      break;

    case "newest":
      result.sort(
        (a, b) =>
          Date.parse(b.published_at) - Date.parse(a.published_at) ||
          a.id.localeCompare(b.id),
      );
      break;

    case "featured":
    default:
      // Preserve Algolia relevance ordering.
      break;
  }

  return result;
}

// ============================================================
// 3. RESPONSE HELPERS
// ============================================================

function toPublicProduct(product) {
  return {
    id: product.id,
    name: product.name,
    description: product.description ?? "",
    price: Number(product.price),
    stock: Number(product.stock),
    category: product.catalog_category.name,
    category_id: product.category_id,
    category_slug: product.catalog_category.slug,
    image_url: product.image_url ?? "",
    publication_status: product.publication_status,
    published_at: product.published_at,
  };
}

function createSearchResponse({
  products,
  page,
  limit,
  total,
  searchProvider,
  truncated = false,
}) {
  return {
    data: products.map(toPublicProduct),

    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },

    searchProvider,
    truncated,
  };
}

// ============================================================
// 4. PUBLIC DATABASE QUERY
// ============================================================

function createProductFilters({ category, collection }) {
  const select = [
    PRODUCT_COLUMNS,
    "catalog_category:categories!products_category_id_fkey!inner(id,name,slug)",
  ];

  const filters = new URLSearchParams({
    publication_status: "eq.active",
    "catalog_category.is_active": "eq.true",
  });

  if (category) {
    filters.set("catalog_category.slug", `eq.${category}`);
  }

  if (collection) {
    select.push(
      "catalog_membership:product_collections!inner(collections!inner(id,slug))",
    );

    filters.set("catalog_membership.collections.slug", `eq.${collection}`);
  }

  filters.set("select", select.join(","));

  return filters;
}

function readExactCount(response) {
  const contentRange = response.headers.get("content-range");

  const countValue = contentRange?.split("/")[1];

  if (!countValue || !/^\d+$/.test(countValue)) {
    throw new Error("Supabase did not return an exact product count");
  }

  const total = Number(countValue);

  if (!Number.isSafeInteger(total) || total < 0) {
    throw new Error("Invalid Supabase product count");
  }

  return total;
}

// ============================================================
// 5. ROUTER
// ============================================================

export function createProductSearchRouter({
  supabaseUrl,
  supabasePublishableKey,
  algolia,
  algoliaIndexName,
}) {
  if (
    !supabaseUrl ||
    !supabasePublishableKey ||
    !algolia ||
    !algoliaIndexName
  ) {
    throw new Error("Product search configuration is incomplete");
  }

  const router = Router();

  const productsUrl = `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/products`;

  // ==========================================================
  // 6. SUPABASE REQUEST
  // ==========================================================

  async function fetchProducts(filters, { exactCount = false } = {}) {
    const headers = {
      apikey: supabasePublishableKey,
      Accept: "application/json",
    };

    if (exactCount) {
      headers.Prefer = "count=exact";
    }

    const response = await fetch(`${productsUrl}?${filters.toString()}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`Supabase product request failed: ${response.status}`);
    }

    const products = await response.json();

    if (!Array.isArray(products)) {
      throw new Error("Invalid Supabase product response");
    }

    return {
      products,
      total: exactCount ? readExactCount(response) : products.length,
    };
  }

  // ==========================================================
  // 7. PRODUCT BROWSING
  // ==========================================================

  async function browseProducts({ category, collection, sort, page, limit }) {
    const filters = createProductFilters({
      category,
      collection,
    });

    filters.set("offset", String((page - 1) * limit));

    filters.set("limit", String(limit));

    filters.set("order", DATABASE_SORTING[sort]);

    const { products, total } = await fetchProducts(filters, {
      exactCount: true,
    });

    return createSearchResponse({
      products,
      page,
      limit,
      total,
      searchProvider: "supabase",
    });
  }

  // ==========================================================
  // 8. ALGOLIA MATCHING PRODUCT IDS
  // ==========================================================

  async function searchProductIds(query) {
    const result = await algolia.searchSingleIndex({
      indexName: algoliaIndexName,

      searchParams: {
        query,

        hitsPerPage: MAX_SEARCH_HITS,

        typoTolerance: true,

        attributesToRetrieve: ["objectID"],

        attributesToHighlight: [],

        attributesToSnippet: [],
      },
    });

    if (!Array.isArray(result.hits)) {
      throw new Error("Invalid Algolia search response");
    }

    const ids = [];

    const seenIds = new Set();

    for (const hit of result.hits) {
      const parsed = productIdSchema.safeParse(hit.objectID);

      if (!parsed.success) {
        continue;
      }

      const productId = parsed.data.toLowerCase();

      if (seenIds.has(productId)) {
        continue;
      }

      seenIds.add(productId);
      ids.push(productId);
    }

    return {
      ids,

      truncated:
        typeof result.nbHits === "number" && result.nbHits > result.hits.length,
    };
  }

  // ==========================================================
  // 9. VALIDATE ALGOLIA MATCHES AGAINST SUPABASE
  // ==========================================================

  async function loadMatchingProducts({ ids, category, collection }) {
    if (ids.length === 0) {
      return [];
    }

    const productsById = new Map();

    for (let offset = 0; offset < ids.length; offset += SEARCH_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + SEARCH_BATCH_SIZE);

      const filters = createProductFilters({
        category,
        collection,
      });

      filters.set("id", `in.(${batch.join(",")})`);

      filters.set("limit", String(batch.length));

      const { products } = await fetchProducts(filters);

      for (const product of products) {
        productsById.set(product.id.toLowerCase(), product);
      }
    }

    // Restore Algolia relevance order.
    return ids.flatMap((id) => {
      const product = productsById.get(id);

      return product ? [product] : [];
    });
  }

  // ==========================================================
  // 10. TYPO-TOLERANT PRODUCT SEARCH
  // ==========================================================

  async function searchProducts({
    q,
    category,
    collection,
    sort,
    page,
    limit,
  }) {
    const { ids, truncated } = await searchProductIds(q);

    const matchingProducts = await loadMatchingProducts({
      ids,
      category,
      collection,
    });

    const sortedProducts = sortSearchProducts(matchingProducts, sort);

    const total = sortedProducts.length;

    const start = (page - 1) * limit;

    const products = sortedProducts.slice(start, start + limit);

    return createSearchResponse({
      products,
      page,
      limit,
      total,
      searchProvider: "algolia",
      truncated,
    });
  }

  // ==========================================================
  // 11. GET /api/products/search
  // ==========================================================

  router.get("/products/search", async (req, res) => {
    res.set("Cache-Control", "no-store");

    const parsed = searchSchema.safeParse(req.query);

    if (!parsed.success) {
      return res.status(400).json({
        error: "Los parámetros de búsqueda no son válidos.",

        code: "INVALID_SEARCH_PARAMETERS",

        details: z.treeifyError(parsed.error),
      });
    }

    try {
      const result = parsed.data.q
        ? await searchProducts(parsed.data)
        : await browseProducts(parsed.data);

      return res.json(result);
    } catch (error) {
      console.error(
        "Public product search failed:",
        error instanceof Error ? error.message : "Unknown error",
      );

      return res.status(502).json({
        error: "No hemos podido cargar los productos.",

        code: "PRODUCT_SEARCH_FAILED",
      });
    }
  });

  return router;
}
