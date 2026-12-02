import { supabase } from "../lib/supabase";

import type {
  CatalogEntry,
  Category,
  Collection,
  PublicCatalog,
} from "../types/catalog";

// ============================================================
// SURURHOME
// Public catalog service
// ============================================================

const CATALOG_COLUMNS = [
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
  CATALOG_COLUMNS,
  "is_featured",
  "starts_at",
  "ends_at",
].join(",");

// ============================================================
// 1. ERROR HANDLING
// ============================================================

export type CatalogServiceErrorCode =
  | "FETCH_FAILED"
  | "INVALID_RESPONSE"
  | "INVALID_SLUG";

export class CatalogServiceError extends Error {
  readonly code: CatalogServiceErrorCode;

  constructor(
    code: CatalogServiceErrorCode,
    message: string,
  ) {
    super(message);

    this.name = "CatalogServiceError";
    this.code = code;
  }
}

// ============================================================
// 2. RUNTIME VALIDATION
// ============================================================

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isNullableString(
  value: unknown,
): value is string | null {
  return value === null || typeof value === "string";
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

function isSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 120 &&
    /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value)
  );
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value))
  );
}

function isNullableTimestamp(
  value: unknown,
): value is string | null {
  return value === null || isTimestamp(value);
}

function invalidResponse(): never {
  throw new CatalogServiceError(
    "INVALID_RESPONSE",
    "No hemos podido cargar el catálogo correctamente.",
  );
}

function validateSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();

  if (!isSlug(normalized)) {
    throw new CatalogServiceError(
      "INVALID_SLUG",
      "La dirección del catálogo no es válida.",
    );
  }

  return normalized;
}

// ============================================================
// 3. DATABASE TO DOMAIN MAPPING
// ============================================================

function parseCatalogEntry(value: unknown): CatalogEntry {
  if (!isRecord(value)) {
    return invalidResponse();
  }

  const {
    id,
    name,
    slug,
    description,
    image_url,
    image_alt,
    seo_title,
    seo_description,
    sort_order,
    is_active,
    created_at,
    updated_at,
  } = value;

  if (
    !isUuid(id) ||
    typeof name !== "string" ||
    name.trim().length === 0 ||
    !isSlug(slug) ||
    !isNullableString(description) ||
    !isNullableString(image_url) ||
    !isNullableString(image_alt) ||
    !isNullableString(seo_title) ||
    !isNullableString(seo_description) ||
    typeof sort_order !== "number" ||
    !Number.isSafeInteger(sort_order) ||
    sort_order < 0 ||
    typeof is_active !== "boolean" ||
    !isTimestamp(created_at) ||
    !isTimestamp(updated_at)
  ) {
    return invalidResponse();
  }

  return {
    id,
    name,
    slug,
    description,
    imageUrl: image_url,
    imageAlt: image_alt,
    seoTitle: seo_title,
    seoDescription: seo_description,
    sortOrder: sort_order,
    isActive: is_active,
    createdAt: created_at,
    updatedAt: updated_at,
  };
}

function parseCategory(value: unknown): Category {
  return parseCatalogEntry(value);
}

function parseCollection(value: unknown): Collection {
  if (!isRecord(value)) {
    return invalidResponse();
  }

  const entry = parseCatalogEntry(value);

  const {
    is_featured,
    starts_at,
    ends_at,
  } = value;

  if (
    typeof is_featured !== "boolean" ||
    !isNullableTimestamp(starts_at) ||
    !isNullableTimestamp(ends_at)
  ) {
    return invalidResponse();
  }

  if (
    starts_at !== null &&
    ends_at !== null &&
    Date.parse(ends_at) <= Date.parse(starts_at)
  ) {
    return invalidResponse();
  }

  return {
    ...entry,
    isFeatured: is_featured,
    startsAt: starts_at,
    endsAt: ends_at,
  };
}

function parseRows<T>(
  value: unknown,
  parser: (row: unknown) => T,
): T[] {
  if (!Array.isArray(value)) {
    return invalidResponse();
  }

  return value.map(parser);
}

// ============================================================
// 4. PUBLIC CATEGORIES
// ============================================================

export async function getCategories(
  signal?: AbortSignal,
): Promise<Category[]> {
  const query = supabase
    .from("categories")
    .select(CATALOG_COLUMNS)
    .eq("is_active", true)
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .order("id", { ascending: true });

  const request = signal ? query.abortSignal(signal) : query;

  const { data, error } = await request;

  if (error) {
    throw new CatalogServiceError(
      "FETCH_FAILED",
      "No hemos podido cargar las categorías.",
    );
  }

  return parseRows(data, parseCategory);
}

export async function getCategoryBySlug(
  slug: string,
  signal?: AbortSignal,
): Promise<Category | null> {
  const normalizedSlug = validateSlug(slug);

  const query = supabase
    .from("categories")
    .select(CATALOG_COLUMNS)
    .eq("slug", normalizedSlug)
    .eq("is_active", true);

  const request = signal ? query.abortSignal(signal) : query;

  const { data, error } = await request.maybeSingle();

  if (error) {
    throw new CatalogServiceError(
      "FETCH_FAILED",
      "No hemos podido cargar esta categoría.",
    );
  }

  return data === null ? null : parseCategory(data);
}

// ============================================================
// 5. PUBLIC COLLECTIONS
// ============================================================

export async function getCollections(
  signal?: AbortSignal,
): Promise<Collection[]> {
  const query = supabase
    .from("collections")
    .select(COLLECTION_COLUMNS)
    .eq("is_active", true)
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .order("id", { ascending: true });

  const request = signal ? query.abortSignal(signal) : query;

  const { data, error } = await request;

  if (error) {
    throw new CatalogServiceError(
      "FETCH_FAILED",
      "No hemos podido cargar las colecciones.",
    );
  }

  return parseRows(data, parseCollection);
}

export async function getFeaturedCollections(
  signal?: AbortSignal,
): Promise<Collection[]> {
  const query = supabase
    .from("collections")
    .select(COLLECTION_COLUMNS)
    .eq("is_active", true)
    .eq("is_featured", true)
    .order("sort_order", { ascending: true })
    .order("name", { ascending: true })
    .order("id", { ascending: true });

  const request = signal ? query.abortSignal(signal) : query;

  const { data, error } = await request;

  if (error) {
    throw new CatalogServiceError(
      "FETCH_FAILED",
      "No hemos podido cargar las colecciones destacadas.",
    );
  }

  return parseRows(data, parseCollection);
}

export async function getCollectionBySlug(
  slug: string,
  signal?: AbortSignal,
): Promise<Collection | null> {
  const normalizedSlug = validateSlug(slug);

  const query = supabase
    .from("collections")
    .select(COLLECTION_COLUMNS)
    .eq("slug", normalizedSlug)
    .eq("is_active", true);

  const request = signal ? query.abortSignal(signal) : query;

  const { data, error } = await request.maybeSingle();

  if (error) {
    throw new CatalogServiceError(
      "FETCH_FAILED",
      "No hemos podido cargar esta colección.",
    );
  }

  return data === null ? null : parseCollection(data);
}

// ============================================================
// 6. COMPLETE PUBLIC CATALOG
// ============================================================

export async function getPublicCatalog(
  signal?: AbortSignal,
): Promise<PublicCatalog> {
  const [categories, collections] = await Promise.all([
    getCategories(signal),
    getCollections(signal),
  ]);

  return {
    categories,
    collections,
  };
}
