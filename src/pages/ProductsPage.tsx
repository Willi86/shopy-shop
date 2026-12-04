import { useEffect, useState } from "react";

import { Link, useSearchParams } from "react-router";

import { useCatalog } from "../features/catalog/useCatalog";
import ProductCard from "../features/products/components/ProductCard";
import {
  STORE_CURRENCY,
  isCurrency,
  isMoney,
  type Currency,
} from "../lib/commerce";

import type { Product } from "../types/product";

// ============================================================
// CONFIGURATION
// ============================================================

const API_URL = `${(
  import.meta.env.VITE_API_URL || "http://localhost:3001"
).replace(/\/+$/, "")}/api/products/search`;

const PAGE_SIZE = 8;
const SEARCH_DELAY_MS = 350;
const REQUEST_TIMEOUT_MS = 30000;

const SORT_OPTIONS = [
  {
    value: "featured",
    label: "Destacados",
  },
  {
    value: "newest",
    label: "Novedades",
  },
  {
    value: "price_asc",
    label: "Precio: de menor a mayor",
  },
  {
    value: "price_desc",
    label: "Precio: de mayor a menor",
  },
  {
    value: "name_asc",
    label: "Nombre: A–Z",
  },
] as const;

const focusClass =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3A3531] focus-visible:ring-offset-2";

const inputClass = `min-h-12 w-full rounded-xl border border-[#3A3531]/15 bg-white px-4 py-3 text-sm text-[#3A3531] transition-colors hover:border-[#3A3531]/30 ${focusClass}`;

// ============================================================
// TYPES
// ============================================================

type SortValue = (typeof SORT_OPTIONS)[number]["value"];

type ApiProduct = Omit<Product, "imageUrl"> & {
  image_url: string | null;
  category_id: string;
  category_slug: string;
  publication_status: "active";
  published_at: string;
};

type SearchResponse = {
  currency: Currency;
  data: ApiProduct[];

  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };

  searchProvider: "supabase" | "algolia";
  truncated: boolean;
};

type ProductResults = {
  products: Product[];
  total: number;
  totalPages: number;
};

// ============================================================
// HELPERS
// ============================================================

function isSortValue(value: string | null): value is SortValue {
  return SORT_OPTIONS.some((option) => option.value === value);
}

function readPage(value: string | null): number {
  const page = Number(value ?? "1");

  return Number.isInteger(page) && page >= 1 && page <= 10000 ? page : 1;
}

function readSlug(value: string | null): string {
  if (!value || value.length > 120 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(value)) {
    return "";
  }

  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApiProduct(value: unknown): value is ApiProduct {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.description === "string" &&
    isMoney(value.price) &&
    value.price > 0 &&
    isCurrency(value.currency) &&
    typeof value.stock === "number" &&
    Number.isInteger(value.stock) &&
    value.stock >= 0 &&
    typeof value.category === "string" &&
    typeof value.category_id === "string" &&
    typeof value.category_slug === "string" &&
    value.publication_status === "active" &&
    typeof value.published_at === "string" &&
    (value.image_url === null || typeof value.image_url === "string")
  );
}

function isSearchResponse(value: unknown): value is SearchResponse {
  if (
    !isRecord(value) ||
    !isCurrency(value.currency) ||
    !Array.isArray(value.data) ||
    !value.data.every(isApiProduct) ||
    !isRecord(value.pagination)
  ) {
    return false;
  }

  const pagination = value.pagination;

  return (
    typeof pagination.page === "number" &&
    Number.isInteger(pagination.page) &&
    pagination.page >= 1 &&
    typeof pagination.limit === "number" &&
    Number.isInteger(pagination.limit) &&
    pagination.limit >= 1 &&
    typeof pagination.total === "number" &&
    Number.isSafeInteger(pagination.total) &&
    pagination.total >= 0 &&
    typeof pagination.totalPages === "number" &&
    Number.isSafeInteger(pagination.totalPages) &&
    pagination.totalPages >= 0 &&
    (value.searchProvider === "supabase" ||
      value.searchProvider === "algolia") &&
    typeof value.truncated === "boolean"
  );
}

function mapProduct(product: ApiProduct): Product {
  return {
    id: product.id,
    name: product.name,
    description: product.description,
    price: product.price,
    currency: product.currency,
    stock: product.stock,
    category: product.category,
    imageUrl: product.image_url ?? "",
  };
}

// ============================================================
// LOADING SKELETON
// ============================================================

function ProductSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="overflow-hidden rounded-2xl border border-[#3A3531]/5 bg-white"
    >
      <div className="aspect-4/5 animate-pulse bg-[#CDB5B1]/20 motion-reduce:animate-none" />

      <div className="space-y-4 p-5">
        <div className="h-5 w-3/4 animate-pulse rounded bg-[#CDB5B1]/20 motion-reduce:animate-none" />

        <div className="h-3 w-full animate-pulse rounded bg-[#CDB5B1]/15 motion-reduce:animate-none" />

        <div className="h-3 w-2/3 animate-pulse rounded bg-[#CDB5B1]/15 motion-reduce:animate-none" />

        <div className="mt-5 h-11 animate-pulse rounded-xl bg-[#CDB5B1]/20 motion-reduce:animate-none" />
      </div>
    </div>
  );
}

// ============================================================
// PRODUCTS PAGE
// ============================================================

function ProductsPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const { categories, collections, isLoading: isCatalogLoading } = useCatalog();

  const category = readSlug(searchParams.get("category"));

  const collection = readSlug(searchParams.get("collection"));

  const query = (searchParams.get("q") ?? "").trim().slice(0, 120);

  const rawSort = searchParams.get("sort");

  const sort: SortValue = isSortValue(rawSort) ? rawSort : "featured";

  const page = readPage(searchParams.get("page"));

  const [searchInput, setSearchInput] = useState(query);

  const [previousQuery, setPreviousQuery] = useState(query);

  const [results, setResults] = useState<ProductResults>({
    products: [],
    total: 0,
    totalPages: 0,
  });

  const [isLoading, setIsLoading] = useState(true);

  const [error, setError] = useState<string | null>(null);

  const [retryVersion, setRetryVersion] = useState(0);

  const [isFilterPanelOpen, setIsFilterPanelOpen] = useState(false);

  // Synchronize the search field when the URL changes,
  // including browser back and forward navigation.

  if (previousQuery !== query) {
    setPreviousQuery(query);
    setSearchInput(query);
  }

  const selectedCategory = categories.find((item) => item.slug === category);

  const selectedCollection = collections.find(
    (item) => item.slug === collection,
  );

  const hasFilters = Boolean(category || collection || query);

  const activeFilterCount =
    Number(Boolean(category)) +
    Number(Boolean(collection)) +
    Number(Boolean(query));

  const pageTitle =
    selectedCollection?.name ?? selectedCategory?.name ?? "Todos los productos";

  const pageDescription =
    selectedCollection?.description ??
    selectedCategory?.description ??
    "Descubre detalles únicos para transformar tu hogar y regalar momentos llenos de significado.";

  // ==========================================================
  // URL FILTER MANAGEMENT
  // ==========================================================

  function updateFilter(key: string, value: string) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);

      if (value) {
        next.set(key, value);
      } else {
        next.delete(key);
      }

      next.delete("page");

      return next;
    });
  }

  function clearFilters() {
    setSearchInput("");
    setSearchParams({});
  }

  function changePage(nextPage: number) {
    if (nextPage < 1 || nextPage > results.totalPages) {
      return;
    }

    setSearchParams((current) => {
      const next = new URLSearchParams(current);

      if (nextPage === 1) {
        next.delete("page");
      } else {
        next.set("page", String(nextPage));
      }

      return next;
    });

    window.scrollTo({
      top: 0,
      behavior: "auto",
    });
  }

  // ==========================================================
  // DEBOUNCED SEARCH
  // ==========================================================

  useEffect(() => {
    const normalizedSearch = searchInput.trim().slice(0, 120);

    if (normalizedSearch === query) {
      return;
    }

    const timeout = window.setTimeout(() => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);

          if (normalizedSearch) {
            next.set("q", normalizedSearch);
          } else {
            next.delete("q");
          }

          next.delete("page");

          return next;
        },
        {
          replace: true,
        },
      );
    }, SEARCH_DELAY_MS);

    return () => {
      window.clearTimeout(timeout);
    };
  }, [searchInput, query, setSearchParams]);

  // ==========================================================
  // LOAD PRODUCTS
  // ==========================================================

  useEffect(() => {
    const controller = new AbortController();

    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ]);

    async function loadProducts() {
      setIsLoading(true);
      setError(null);

      try {
        const params = new URLSearchParams({
          page: String(page),
          limit: String(PAGE_SIZE),
          currency: STORE_CURRENCY,
          sort,
        });

        if (query) {
          params.set("q", query);
        }

        if (category) {
          params.set("category", category);
        }

        if (collection) {
          params.set("collection", collection);
        }

        const response = await fetch(`${API_URL}?${params.toString()}`, {
          method: "GET",
          headers: {
            Accept: "application/json",
          },
          cache: "no-store",
          signal,
        });

        if (!response.ok) {
          throw new Error(`Product request failed: ${response.status}`);
        }

        const result: unknown = await response.json();

        if (!isSearchResponse(result)) {
          throw new Error("Invalid product search response");
        }

        if (controller.signal.aborted) {
          return;
        }

        const totalPages = result.pagination.totalPages;

        const lastPage = Math.max(1, totalPages);

        // Handle old URLs pointing to pages that
        // no longer exist after catalog changes.

        if (page > lastPage) {
          setSearchParams(
            (current) => {
              const next = new URLSearchParams(current);

              if (lastPage === 1) {
                next.delete("page");
              } else {
                next.set("page", String(lastPage));
              }

              return next;
            },
            {
              replace: true,
            },
          );

          return;
        }

        setResults({
          products: result.data.map(mapProduct),
          total: result.pagination.total,
          totalPages,
        });
      } catch {
        if (controller.signal.aborted) {
          return;
        }

        setResults({
          products: [],
          total: 0,
          totalPages: 0,
        });

        setError("No hemos podido cargar los productos. Inténtalo de nuevo.");
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }

    void loadProducts();

    return () => {
      controller.abort();
    };
  }, [query, category, collection, sort, page, retryVersion, setSearchParams]);

  // ==========================================================
  // PAGE
  // ==========================================================

  return (
    <main className="min-h-screen bg-[#FAF5F2] text-[#3A3531]">
      {/* ====================================================
          COLLECTION HEADER
      ==================================================== */}

      <section className="border-b border-[#3A3531]/5 bg-[#EED4BB]/35">
        <div className="mx-auto max-w-7xl px-5 pb-12 pt-6 sm:px-8 sm:pb-16">
          {/* Breadcrumbs */}

          <nav
            aria-label="Ruta de navegación"
            className="mb-10 flex flex-wrap items-center gap-2 text-xs text-[#3A3531]/70"
          >
            <Link to="/" className={`rounded hover:underline ${focusClass}`}>
              Inicio
            </Link>

            <span aria-hidden="true">/</span>

            {hasFilters ? (
              <>
                <Link
                  to="/products"
                  className={`rounded hover:underline ${focusClass}`}
                >
                  Productos
                </Link>

                <span aria-hidden="true">/</span>

                <span aria-current="page">
                  {selectedCollection?.name ??
                    selectedCategory?.name ??
                    "Búsqueda"}
                </span>
              </>
            ) : (
              <span aria-current="page">Productos</span>
            )}
          </nav>

          <div className="mx-auto max-w-3xl text-center">
            <p className="text-[11px] font-semibold uppercase tracking-[0.3em] text-[#3A3531]/65">
              SururHome
            </p>

            <h1 className="mt-4 font-serif text-4xl font-normal leading-tight tracking-tight sm:text-5xl lg:text-6xl">
              {pageTitle}
            </h1>

            <p className="mx-auto mt-5 max-w-xl text-sm leading-7 text-[#3A3531]/75 sm:text-base">
              {pageDescription}
            </p>
          </div>
        </div>
      </section>

      {/* ====================================================
          CATALOG
      ==================================================== */}

      <section
        aria-label="Catálogo de productos"
        className="mx-auto max-w-7xl px-5 py-8 sm:px-8 lg:py-12"
      >
        {/* Category shortcuts */}

        {categories.length > 0 && (
          <nav
            aria-label="Explorar categorías"
            className="mb-8 flex gap-2 overflow-x-auto pb-2"
          >
            <Link
              to="/products"
              aria-current={!hasFilters ? "page" : undefined}
              className={`flex min-h-11 shrink-0 items-center rounded-full border px-5 py-2.5 text-sm transition-colors ${focusClass} ${
                !hasFilters
                  ? "border-[#3A3531] bg-[#3A3531] text-white"
                  : "border-[#3A3531]/15 bg-white hover:bg-[#CDB5B1]/20"
              }`}
            >
              Todos
            </Link>

            {categories.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={category === item.slug}
                onClick={() =>
                  updateFilter(
                    "category",
                    category === item.slug ? "" : item.slug,
                  )
                }
                className={`min-h-11 shrink-0 rounded-full border px-5 py-2.5 text-sm transition-colors ${focusClass} ${
                  category === item.slug
                    ? "border-[#3A3531] bg-[#3A3531] text-white"
                    : "border-[#3A3531]/15 bg-white hover:bg-[#CDB5B1]/20"
                }`}
              >
                {item.name}
              </button>
            ))}
          </nav>
        )}

        {/* ==================================================
            SEARCH AND SORTING
        ================================================== */}

        <div className="rounded-2xl border border-[#3A3531]/10 bg-white/70 p-4 sm:p-5">
          <div className="grid gap-4 sm:grid-cols-2">
            {/* Search */}

            <div>
              <label
                htmlFor="product-search"
                className="mb-2 block text-xs font-medium"
              >
                Buscar productos
              </label>

              <div className="relative">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  width="19"
                  height="19"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[#3A3531]/50"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m16 16 4 4" />
                </svg>

                <input
                  id="product-search"
                  type="search"
                  value={searchInput}
                  maxLength={120}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder="¿Qué estás buscando?"
                  className={`${inputClass} pl-11`}
                />
              </div>
            </div>

            {/* Sorting */}

            <div>
              <label
                htmlFor="product-sort"
                className="mb-2 block text-xs font-medium"
              >
                Ordenar por
              </label>

              <select
                id="product-sort"
                value={sort}
                onChange={(event) => updateFilter("sort", event.target.value)}
                className={inputClass}
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Mobile filter toggle */}

          <button
            type="button"
            aria-expanded={isFilterPanelOpen}
            aria-controls="catalog-filters"
            onClick={() => setIsFilterPanelOpen((previous) => !previous)}
            className={`mt-4 flex min-h-12 w-full items-center justify-between rounded-xl border border-[#3A3531]/15 px-4 text-sm font-medium lg:hidden ${focusClass}`}
          >
            <span className="flex items-center gap-2">
              <svg
                aria-hidden="true"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              >
                <path d="M4 7h16M4 12h16M4 17h16" />
                <circle cx="8" cy="7" r="2" fill="white" />
                <circle cx="16" cy="12" r="2" fill="white" />
                <circle cx="10" cy="17" r="2" fill="white" />
              </svg>
              Filtros
              {activeFilterCount > 0 && (
                <span className="flex size-5 items-center justify-center rounded-full bg-[#3A3531] text-[10px] text-white">
                  {activeFilterCount}
                </span>
              )}
            </span>

            <svg
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`transition-transform ${
                isFilterPanelOpen ? "rotate-180" : ""
              }`}
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>

          {/* Category and collection filters */}

          <div
            id="catalog-filters"
            className={`mt-4 grid gap-4 sm:grid-cols-2 ${
              isFilterPanelOpen ? "grid" : "hidden lg:grid"
            }`}
          >
            <div>
              <label
                htmlFor="product-category"
                className="mb-2 block text-xs font-medium"
              >
                Categoría
              </label>

              <select
                id="product-category"
                value={category}
                disabled={isCatalogLoading}
                onChange={(event) =>
                  updateFilter("category", event.target.value)
                }
                className={inputClass}
              >
                <option value="">Todas las categorías</option>

                {category && !selectedCategory && (
                  <option value={category}>{category}</option>
                )}

                {categories.map((item) => (
                  <option key={item.id} value={item.slug}>
                    {item.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="product-collection"
                className="mb-2 block text-xs font-medium"
              >
                Colección
              </label>

              <select
                id="product-collection"
                value={collection}
                disabled={isCatalogLoading}
                onChange={(event) =>
                  updateFilter("collection", event.target.value)
                }
                className={inputClass}
              >
                <option value="">Todas las colecciones</option>

                {collection && !selectedCollection && (
                  <option value={collection}>{collection}</option>
                )}

                {collections.map((item) => (
                  <option key={item.id} value={item.slug}>
                    {item.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* ==================================================
            ACTIVE FILTERS AND PRODUCT COUNT
        ================================================== */}

        <div className="my-7 flex flex-wrap items-center justify-between gap-4">
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-[#3A3531]/65"
          >
            {isLoading
              ? "Cargando productos..."
              : error
                ? ""
                : `${results.total} ${
                    results.total === 1 ? "producto" : "productos"
                  }`}
          </div>

          {hasFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className={`rounded text-xs font-medium underline underline-offset-4 hover:text-[#3A3531]/70 ${focusClass}`}
            >
              Limpiar filtros
            </button>
          )}
        </div>

        {hasFilters && (
          <div className="mb-7 flex flex-wrap gap-2">
            {query && (
              <button
                type="button"
                aria-label={`Eliminar búsqueda: ${query}`}
                onClick={() => {
                  setSearchInput("");
                  updateFilter("q", "");
                }}
                className={`flex min-h-10 items-center gap-3 rounded-full bg-[#CDB5B1]/25 px-4 text-xs ${focusClass}`}
              >
                {query}

                <span aria-hidden="true">×</span>
              </button>
            )}

            {category && (
              <button
                type="button"
                aria-label="Eliminar filtro de categoría"
                onClick={() => updateFilter("category", "")}
                className={`flex min-h-10 items-center gap-3 rounded-full bg-[#C7D0C5]/45 px-4 text-xs ${focusClass}`}
              >
                {selectedCategory?.name ?? category}

                <span aria-hidden="true">×</span>
              </button>
            )}

            {collection && (
              <button
                type="button"
                aria-label="Eliminar filtro de colección"
                onClick={() => updateFilter("collection", "")}
                className={`flex min-h-10 items-center gap-3 rounded-full bg-[#EED4BB]/65 px-4 text-xs ${focusClass}`}
              >
                {selectedCollection?.name ?? collection}

                <span aria-hidden="true">×</span>
              </button>
            )}
          </div>
        )}

        {/* ==================================================
            PRODUCT RESULTS
        ================================================== */}

        <div aria-busy={isLoading}>
          {/* Loading */}

          {isLoading && (
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {Array.from({
                length: PAGE_SIZE,
              }).map((_, index) => (
                <ProductSkeleton key={index} />
              ))}
            </div>
          )}

          {/* Error */}

          {!isLoading && error && (
            <div
              role="alert"
              className="rounded-3xl border border-[#3A3531]/10 bg-white px-6 py-16 text-center"
            >
              <h2 className="font-serif text-2xl">Algo no ha salido bien</h2>

              <p className="mx-auto mt-3 max-w-md text-sm leading-6 text-[#3A3531]/65">
                {error}
              </p>

              <button
                type="button"
                onClick={() => setRetryVersion((previous) => previous + 1)}
                className={`mt-7 min-h-12 rounded-full bg-[#3A3531] px-7 text-sm font-medium text-white transition-colors hover:bg-[#3A3531]/85 ${focusClass}`}
              >
                Volver a intentar
              </button>
            </div>
          )}

          {/* Empty state */}

          {!isLoading && !error && results.products.length === 0 && (
            <div className="rounded-3xl border border-[#3A3531]/10 bg-white px-6 py-16 text-center sm:py-24">
              <div className="mx-auto flex size-16 items-center justify-center rounded-full bg-[#EED4BB]/40">
                <svg
                  aria-hidden="true"
                  width="28"
                  height="28"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m16 16 4 4" />
                </svg>
              </div>

              <h2 className="mt-6 font-serif text-3xl">
                {hasFilters ? "No hemos encontrado productos" : "Muy pronto"}
              </h2>

              <p className="mx-auto mt-3 max-w-md text-sm leading-7 text-[#3A3531]/65">
                {hasFilters
                  ? "Prueba con otra búsqueda o explora nuestras demás categorías y colecciones."
                  : "Estamos preparando nuevos detalles especiales para ti y tu hogar."}
              </p>

              {hasFilters && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className={`mt-7 min-h-12 rounded-full bg-[#3A3531] px-7 text-sm font-medium text-white transition-colors hover:bg-[#3A3531]/85 ${focusClass}`}
                >
                  Ver todos los productos
                </button>
              )}
            </div>
          )}

          {/* Product grid */}

          {!isLoading && !error && results.products.length > 0 && (
            <>
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {results.products.map((product, index) => (
                  <ProductCard
                    key={product.id}
                    product={product}
                    priority={index < 2}
                  />
                ))}
              </div>

              {/* Pagination */}

              {results.totalPages > 1 && (
                <nav
                  aria-label="Paginación de productos"
                  className="mt-12 flex flex-wrap items-center justify-center gap-3"
                >
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => changePage(page - 1)}
                    className={`min-h-11 rounded-full border border-[#3A3531]/15 bg-white px-5 text-sm transition-colors hover:bg-[#CDB5B1]/20 disabled:cursor-not-allowed disabled:opacity-40 ${focusClass}`}
                  >
                    Anterior
                  </button>

                  <span className="px-2 text-sm text-[#3A3531]/65">
                    {page} de {results.totalPages}
                  </span>

                  <button
                    type="button"
                    disabled={page >= results.totalPages}
                    onClick={() => changePage(page + 1)}
                    className={`min-h-11 rounded-full border border-[#3A3531]/15 bg-white px-5 text-sm transition-colors hover:bg-[#CDB5B1]/20 disabled:cursor-not-allowed disabled:opacity-40 ${focusClass}`}
                  >
                    Siguiente
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      </section>
    </main>
  );
}

export default ProductsPage;
