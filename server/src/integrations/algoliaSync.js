import { algoliasearch } from "algoliasearch";

// ============================================================
// CONFIGURATION
// ============================================================

const REQUEST_TIMEOUT_MS = 10000;
const BATCH_SIZE = 100;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PRODUCT_COLUMNS = [
  "id",
  "article_number",
  "name",
  "description",
  "price",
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
// ALGOLIA CLIENT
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
// PRODUCT ID VALIDATION
// ============================================================

function normalizeProductId(productId) {
  if (typeof productId !== "string" || !UUID_PATTERN.test(productId)) {
    throw new Error("Invalid product ID");
  }

  return productId.toLowerCase();
}

function getProductId(product) {
  return normalizeProductId(product?.id);
}

// ============================================================
// SUPABASE CONFIGURATION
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
// FETCH AUTHORITATIVE PRODUCT DATA
// ============================================================

async function fetchProducts(productIds) {
  if (productIds.length === 0) {
    return [];
  }

  const { url, headers } = getSupabaseConfiguration();

  const params = new URLSearchParams({
    select: PRODUCT_COLUMNS,
    id: `in.(${productIds.join(",")})`,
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
// PUBLICATION VALIDATION
// ============================================================

function isProductPublishable(product) {
  return (
    product?.publication_status === "active" &&
    Boolean(product.published_at) &&
    Boolean(product.category_id) &&
    product.catalog_category?.is_active === true
  );
}

// ============================================================
// COLLECTION AVAILABILITY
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

function getAvailableCollections(product) {
  const memberships = product.catalog_memberships;

  if (!Array.isArray(memberships)) {
    return [];
  }

  const currentTime = Date.now();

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
// ALGOLIA RECORD MAPPING
// ============================================================

function toAlgoliaRecord(product) {
  if (!isProductPublishable(product)) {
    throw new Error("Unpublished products cannot be indexed");
  }

  const price = Number(product.price);
  const stock = Number(product.stock);

  if (
    !Number.isFinite(price) ||
    price < 0 ||
    !Number.isInteger(stock) ||
    stock < 0
  ) {
    throw new Error("Invalid product price or stock");
  }

  const collections = getAvailableCollections(product);

  const publishedAt = Date.parse(product.published_at);

  if (!Number.isFinite(publishedAt)) {
    throw new Error("Invalid product publication timestamp");
  }

  return {
    objectID: normalizeProductId(product.id),

    article_number: product.article_number ?? null,

    name: product.name,
    description: product.description ?? "",

    price,
    stock,

    in_stock: stock > 0,

    image_url: product.image_url ?? "",

    category: product.catalog_category.name,
    category_id: product.category_id,
    category_slug: product.catalog_category.slug,

    collection_ids: collections.map((collection) => collection.id),

    collection_names: collections.map((collection) => collection.name),

    collection_slugs: collections.map((collection) => collection.slug),

    publication_status: "active",

    published_at: product.published_at,

    published_at_timestamp: Math.floor(publishedAt / 1000),
  };
}

// ============================================================
// REMOVE PRODUCT FROM INDEX
// ============================================================

export async function removeProductFromAlgolia(productId) {
  const objectID = normalizeProductId(productId);

  const algolia = getClient();

  const result = await algolia.deleteObject({
    indexName: getIndexName(),
    objectID,
  });

  await algolia.waitForTask({
    indexName: getIndexName(),
    taskID: result.taskID,
  });
}

// ============================================================
// SYNCHRONIZE A SINGLE PRODUCT
// ============================================================

export async function syncProduct(product) {
  const productId = getProductId(product);

  const products = await fetchProducts([productId]);

  const currentProduct = products.find((item) => item.id === productId);

  // Deleted, draft, archived and inactive-category
  // products must not remain in the search index.

  if (!isProductPublishable(currentProduct)) {
    await removeProductFromAlgolia(productId);

    return productId;
  }

  const record = toAlgoliaRecord(currentProduct);

  const algolia = getClient();

  const result = await algolia.saveObject({
    indexName: getIndexName(),
    body: record,
  });

  await algolia.waitForTask({
    indexName: getIndexName(),
    taskID: result.taskID,
  });

  return record.objectID;
}

// ============================================================
// SYNCHRONIZE PRODUCTS IN BATCHES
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
      currentProducts.map((product) => [product.id, product]),
    );

    const requests = batchIds.map((productId) => {
      const product = productsById.get(productId);

      if (!isProductPublishable(product)) {
        return {
          action: "deleteObject",
          body: {
            objectID: productId,
          },
        };
      }

      return {
        action: "addObject",
        body: toAlgoliaRecord(product),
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
// SAFE ERROR LOGGING
// ============================================================

function logSynchronizationError(operation, error) {
  console.error(`Algolia ${operation} failed`, {
    errorName: error instanceof Error ? error.name : "UnknownError",

    status: typeof error?.status === "number" ? error.status : undefined,
  });
}

// ============================================================
// SAFE SINGLE PRODUCT SYNCHRONIZATION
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
// SAFE BULK SYNCHRONIZATION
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
// SAFE PRODUCT REMOVAL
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
