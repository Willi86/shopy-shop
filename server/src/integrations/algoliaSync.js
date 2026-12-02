import { algoliasearch } from "algoliasearch";

import {
  currencySchema,
  moneySchema,
  toMinorUnits,
} from "../commerce/commerceService.js";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const REQUEST_TIMEOUT_MS = 10_000;

const BATCH_SIZE = 100;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PRODUCT_COLUMNS = [
  "id",
  "article_number",
  "name",
  "description",
  "price",
  "currency",
  "stock",
  "image_url",
  "category_id",
  "publication_status",
  "published_at",
  "catalog_category:categories!products_category_id_fkey(id,name,slug,is_active)",
  "catalog_memberships:product_collections(sort_order,collection:collections(id,name,slug,is_active,starts_at,ends_at))",
].join(",");

let client = null;

// ============================================================
// 2. ALGOLIA CLIENT
// ============================================================

function getIndexName() {
  return process.env.ALGOLIA_INDEX_NAME || "products";
}

function getClient() {
  const appId = process.env.ALGOLIA_APP_ID;

  const writeKey = process.env.ALGOLIA_WRITE_API_KEY;

  if (!appId || !writeKey) {
    throw new Error("Algolia configuration is missing");
  }

  if (!client) {
    client = algoliasearch(appId, writeKey);
  }

  return client;
}

// ============================================================
// 3. PRODUCT ID VALIDATION
// ============================================================

function normalizeProductId(productId) {
  if (typeof productId !== "string" || !UUID_PATTERN.test(productId)) {
    throw new Error("Invalid product ID");
  }

  return productId.toLowerCase();
}

function getProductId(product) {
  // Support existing object-based consumers and
  // direct product ID consumers.

  if (typeof product === "string") {
    return normalizeProductId(product);
  }

  return normalizeProductId(product?.id);
}

// ============================================================
// 4. SUPABASE CONFIGURATION
// ============================================================

function getSupabaseConfiguration() {
  const url = process.env.SUPABASE_URL;

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceKey) {
    throw new Error("Supabase synchronization configuration is missing");
  }

  const headers = {
    apikey: serviceKey,

    Accept: "application/json",
  };

  // Legacy JWT service-role keys require Authorization.
  // Modern Supabase secret keys use the apikey header.

  if (!serviceKey.startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${serviceKey}`;
  }

  return {
    url: url.replace(/\/+$/, ""),

    headers,
  };
}

// ============================================================
// 5. FETCH AUTHORITATIVE PRODUCT DATA
// ============================================================

async function fetchProducts(productIds) {
  if (productIds.length === 0) {
    return [];
  }

  const { url, headers } = getSupabaseConfiguration();

  const params = new URLSearchParams({
    select: PRODUCT_COLUMNS,

    id: `in.(${productIds.join(",")})`,

    limit: String(productIds.length),
  });

  const response = await fetch(`${url}/rest/v1/products?${params.toString()}`, {
    method: "GET",

    headers,

    cache: "no-store",

    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Supabase product lookup failed: ${response.status}`);
  }

  const products = await response.json();

  if (!Array.isArray(products)) {
    throw new Error("Invalid Supabase product response");
  }

  return products;
}

// ============================================================
// 6. PUBLICATION VALIDATION
// ============================================================

function isProductPublishable(product, currentTime = Date.now()) {
  if (
    !product ||
    product.publication_status !== "active" ||
    !product.published_at ||
    !product.category_id ||
    product.catalog_category?.is_active !== true
  ) {
    return false;
  }

  const publishedAt = Date.parse(product.published_at);

  if (!Number.isFinite(publishedAt) || publishedAt > currentTime) {
    return false;
  }

  const currency = currencySchema.safeParse(product.currency);

  if (!currency.success) {
    return false;
  }

  const price = moneySchema.safeParse(product.price);

  if (!price.success || price.data <= 0) {
    return false;
  }

  if (!Number.isSafeInteger(product.stock) || product.stock < 0) {
    return false;
  }

  return true;
}

// ============================================================
// 7. COLLECTION AVAILABILITY
// ============================================================

function isCollectionAvailable(collection, currentTime) {
  if (!collection || collection.is_active !== true) {
    return false;
  }

  if (collection.starts_at) {
    const startsAt = Date.parse(collection.starts_at);

    if (!Number.isFinite(startsAt) || startsAt > currentTime) {
      return false;
    }
  }

  if (collection.ends_at) {
    const endsAt = Date.parse(collection.ends_at);

    if (!Number.isFinite(endsAt) || endsAt <= currentTime) {
      return false;
    }
  }

  return true;
}

function getAvailableCollections(product, currentTime) {
  const memberships = product.catalog_memberships;

  if (!Array.isArray(memberships)) {
    return [];
  }

  return memberships
    .filter((membership) =>
      isCollectionAvailable(membership.collection, currentTime),
    )
    .sort((first, second) => first.sort_order - second.sort_order)
    .map((membership) => ({
      id: membership.collection.id,

      name: membership.collection.name,

      slug: membership.collection.slug,
    }));
}

// ============================================================
// 8. ALGOLIA RECORD MAPPING
// ============================================================

function toAlgoliaRecord(product, currentTime = Date.now()) {
  if (!isProductPublishable(product, currentTime)) {
    throw new Error("Invalid or unpublished products cannot be indexed");
  }

  const price = moneySchema.parse(product.price);

  const currency = currencySchema.parse(product.currency);

  const priceMinor = toMinorUnits(price);

  const stock = product.stock;

  const collections = getAvailableCollections(product, currentTime);

  const publishedAt = Date.parse(product.published_at);

  return {
    objectID: normalizeProductId(product.id),

    article_number: product.article_number ?? null,

    name: product.name,

    description: product.description ?? "",

    // --------------------------------------------------------
    // Monetary information
    // --------------------------------------------------------

    price,

    currency,

    price_minor: priceMinor,

    // --------------------------------------------------------
    // Inventory
    // --------------------------------------------------------

    stock,

    in_stock: stock > 0,

    // --------------------------------------------------------
    // Product image
    // --------------------------------------------------------

    image_url: product.image_url ?? "",

    // --------------------------------------------------------
    // Category
    // --------------------------------------------------------

    category: product.catalog_category.name,

    category_id: product.category_id,

    category_slug: product.catalog_category.slug,

    // --------------------------------------------------------
    // Collections
    // --------------------------------------------------------

    collection_ids: collections.map((collection) => collection.id),

    collection_names: collections.map((collection) => collection.name),

    collection_slugs: collections.map((collection) => collection.slug),

    // --------------------------------------------------------
    // Publication
    // --------------------------------------------------------

    publication_status: "active",

    published_at: product.published_at,

    published_at_timestamp: Math.floor(publishedAt / 1000),
  };
}

// ============================================================
// 9. REMOVE PRODUCT FROM INDEX
// ============================================================

export async function removeProductFromAlgolia(productId) {
  const objectID = normalizeProductId(productId);

  const algolia = getClient();

  const indexName = getIndexName();

  const result = await algolia.deleteObject({
    indexName,

    objectID,
  });

  await algolia.waitForTask({
    indexName,

    taskID: result.taskID,
  });
}

// ============================================================
// 10. SYNCHRONIZE A SINGLE PRODUCT
// ============================================================

export async function syncProduct(product) {
  const productId = getProductId(product);

  const products = await fetchProducts([productId]);

  const currentProduct = products.find(
    (item) => normalizeProductId(item.id) === productId,
  );

  const currentTime = Date.now();

  // Remove products that are:
  //
  // - Deleted
  // - Draft
  // - Archived
  // - Scheduled for the future
  // - Assigned to inactive categories
  // - Using invalid currency or price information

  if (!isProductPublishable(currentProduct, currentTime)) {
    await removeProductFromAlgolia(productId);

    return productId;
  }

  const record = toAlgoliaRecord(currentProduct, currentTime);

  const algolia = getClient();

  const indexName = getIndexName();

  const result = await algolia.saveObject({
    indexName,

    body: record,
  });

  await algolia.waitForTask({
    indexName,

    taskID: result.taskID,
  });

  return record.objectID;
}

// ============================================================
// 11. SYNCHRONIZE PRODUCTS IN BATCHES
// ============================================================

export async function syncProducts(products) {
  if (!Array.isArray(products)) {
    throw new Error("Products must be an array");
  }

  if (products.length === 0) {
    return 0;
  }

  const productIds = [...new Set(products.map(getProductId))];

  const algolia = getClient();

  const indexName = getIndexName();

  let synchronizedCount = 0;

  for (let offset = 0; offset < productIds.length; offset += BATCH_SIZE) {
    const batchIds = productIds.slice(offset, offset + BATCH_SIZE);

    const currentProducts = await fetchProducts(batchIds);

    const productsById = new Map(
      currentProducts.map((product) => [
        normalizeProductId(product.id),

        product,
      ]),
    );

    const currentTime = Date.now();

    const requests = batchIds.map((productId) => {
      const product = productsById.get(productId);

      if (!isProductPublishable(product, currentTime)) {
        return {
          action: "deleteObject",

          body: {
            objectID: productId,
          },
        };
      }

      return {
        action: "addObject",

        body: toAlgoliaRecord(product, currentTime),
      };
    });

    const result = await algolia.batch({
      indexName,

      batchWriteParams: {
        requests,
      },
    });

    await algolia.waitForTask({
      indexName,

      taskID: result.taskID,
    });

    synchronizedCount += batchIds.length;
  }

  return synchronizedCount;
}

// ============================================================
// 12. SAFE ERROR LOGGING
// ============================================================

function logSynchronizationError(operation, error) {
  console.error(`Algolia ${operation} failed`, {
    errorName: error instanceof Error ? error.name : "UnknownError",

    status: typeof error?.status === "number" ? error.status : undefined,
  });
}

// ============================================================
// 13. SAFE SINGLE PRODUCT SYNCHRONIZATION
// ============================================================

export async function trySyncProduct(product) {
  try {
    await syncProduct(product);

    return {
      success: true,

      warning: null,
    };
  } catch (error) {
    logSynchronizationError("product synchronization", error);

    return {
      success: false,

      warning:
        "El producto se ha guardado, pero no se ha podido actualizar el índice de búsqueda.",
    };
  }
}

// ============================================================
// 14. SAFE BULK SYNCHRONIZATION
// ============================================================

export async function trySyncProducts(products) {
  try {
    const count = await syncProducts(products);

    return {
      success: true,

      count,

      warning: null,
    };
  } catch (error) {
    logSynchronizationError("bulk synchronization", error);

    return {
      success: false,

      count: 0,

      warning:
        "Los productos se han guardado, pero no se ha podido completar la actualización del índice de búsqueda.",
    };
  }
}

// ============================================================
// 15. SAFE PRODUCT REMOVAL
// ============================================================

export async function tryRemoveProduct(productId) {
  try {
    await removeProductFromAlgolia(productId);

    return {
      success: true,

      warning: null,
    };
  } catch (error) {
    logSynchronizationError("product removal", error);

    return {
      success: false,

      warning:
        "El producto se ha eliminado, pero no se ha podido retirar del índice de búsqueda.",
    };
  }
}
