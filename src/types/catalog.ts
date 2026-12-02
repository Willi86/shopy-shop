// ============================================================
// SURURHOME
// Catalog domain models
// ============================================================

// ============================================================
// 1. PRODUCT PUBLICATION
// ============================================================

export type ProductPublicationStatus =
  | "draft"
  | "active"
  | "archived";

export const PRODUCT_PUBLICATION_LABELS = {
  draft: "Borrador",
  active: "Publicado",
  archived: "Archivado",
} as const satisfies Record<ProductPublicationStatus, string>;

// ============================================================
// 2. SHARED CATALOG FIELDS
// ============================================================

export interface CatalogEntry {
  id: string;
  name: string;
  slug: string;
  description: string | null;

  imageUrl: string | null;
  imageAlt: string | null;

  seoTitle: string | null;
  seoDescription: string | null;

  sortOrder: number;
  isActive: boolean;

  createdAt: string;
  updatedAt: string;
}

// ============================================================
// 3. PRODUCT CATEGORY
// ============================================================

export type Category = CatalogEntry;

// ============================================================
// 4. PRODUCT COLLECTION
// ============================================================

export interface Collection extends CatalogEntry {
  isFeatured: boolean;

  startsAt: string | null;
  endsAt: string | null;
}

// ============================================================
// 5. PRODUCT COLLECTION ASSIGNMENT
// ============================================================

export interface ProductCollection {
  productId: string;
  collectionId: string;
  sortOrder: number;
  createdAt: string;
}

// ============================================================
// 6. PUBLIC CATALOG
// ============================================================

export interface PublicCatalog {
  categories: Category[];
  collections: Collection[];
}

// ============================================================
// 7. PRODUCT CATALOG METADATA
// ============================================================

export interface ProductCatalogMetadata {
  categoryId: string | null;
  publicationStatus: ProductPublicationStatus;
  publishedAt: string | null;
}

// ============================================================
// 8. ADMINISTRATION INPUTS
// ============================================================

export interface CatalogEntryInput {
  name: string;
  slug: string;
  description: string | null;

  imageUrl: string | null;
  imageAlt: string | null;

  seoTitle: string | null;
  seoDescription: string | null;

  sortOrder: number;
  isActive: boolean;
}

export type CategoryInput = CatalogEntryInput;

export interface CollectionInput extends CatalogEntryInput {
  isFeatured: boolean;

  startsAt: string | null;
  endsAt: string | null;
}

// ============================================================
// 9. CATALOG FILTERS
// ============================================================

export interface CatalogFilters {
  categorySlug?: string;
  collectionSlug?: string;
  search?: string;
}

export type CatalogSortOrder =
  | "featured"
  | "newest"
  | "price-asc"
  | "price-desc"
  | "name-asc";

export const CATALOG_SORT_LABELS = {
  featured: "Destacados",
  newest: "Novedades",
  "price-asc": "Precio: de menor a mayor",
  "price-desc": "Precio: de mayor a menor",
  "name-asc": "Nombre: A-Z",
} as const satisfies Record<CatalogSortOrder, string>;
