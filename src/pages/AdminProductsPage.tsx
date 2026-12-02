import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";

import { Link } from "react-router";

import {
  getAdminProducts,
  getAdminCatalog,
  createAdminProduct,
  updateAdminProduct,
  updateProductPublication,
  updateProductCollections,
  type AdminProduct,
  type AdminProductCatalog,
  type ProductFormData,
} from "../services/adminProductService";

import {
  importSupplierProducts,
  type SupplierImportFormat,
  type SupplierImportResult,
} from "../services/supplierImportService";

import type { ProductPublicationStatus } from "../types/catalog";

// ============================================================
// CONFIGURATION
// ============================================================

const INITIAL_FORM: ProductFormData = {
  name: "",
  description: "",
  price: 0,
  stock: 0,
  categoryId: null,
  articleNumber: null,
};

const EMPTY_CATALOG: AdminProductCatalog = {
  categories: [],
  collections: [],
};

const STATUS_LABELS: Record<ProductPublicationStatus, string> = {
  draft: "Borrador",
  active: "Publicado",
  archived: "Archivado",
};

const STATUS_STYLES: Record<ProductPublicationStatus, string> = {
  draft: "bg-[#EED4BB] text-[#654A30]",
  active: "bg-[#C7D0C5] text-[#344C39]",
  archived: "bg-[#CBD5D6] text-[#425354]",
};

const PRICE_FORMATTER = new Intl.NumberFormat("es-ES", {
  style: "currency",
  currency: "SEK",
});

const INPUT_CLASS =
  "w-full rounded-xl border border-[#DED5CF] bg-white px-4 py-3 text-sm text-[#3A3531] outline-none transition focus:border-[#9B7C70] focus:ring-2 focus:ring-[#CDB5B1]/40 disabled:opacity-60";

const PRIMARY_BUTTON =
  "inline-flex min-h-11 items-center justify-center rounded-xl bg-[#3A3531] px-5 py-3 text-sm font-semibold text-white transition hover:bg-[#554A43] disabled:cursor-not-allowed disabled:opacity-50";

const SECONDARY_BUTTON =
  "inline-flex min-h-11 items-center justify-center rounded-xl border border-[#DED5CF] bg-white px-4 py-2.5 text-sm font-semibold text-[#3A3531] transition hover:bg-[#FAF5F2] disabled:cursor-not-allowed disabled:opacity-50";

const PANEL_CLASS =
  "rounded-3xl border border-[#E8DFD9] bg-white p-5 shadow-sm sm:p-6";

type StatusFilter = "all" | ProductPublicationStatus;

type PublicationAction = {
  product: AdminProduct;
  status: ProductPublicationStatus;
};

// ============================================================
// HELPERS
// ============================================================

function getErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Se ha producido un error inesperado.";
}

function formatPrice(price: number): string {
  return PRICE_FORMATTER.format(price);
}

async function loadAllProducts(signal?: AbortSignal): Promise<AdminProduct[]> {
  const products: AdminProduct[] = [];

  let page = 1;

  while (page <= 10000) {
    const result = await getAdminProducts({
      page,
      limit: 100,
      signal,
    });

    products.push(...result.data);

    if (!result.pagination.hasNextPage) {
      return products;
    }

    page += 1;
  }

  throw new Error("El catálogo supera el límite de carga permitido.");
}

// ============================================================
// STATUS BADGE
// ============================================================

function ProductStatus({ status }: { status: ProductPublicationStatus }) {
  return (
    <span
      className={`inline-flex rounded-full px-3 py-1 text-xs font-semibold ${STATUS_STYLES[status]}`}
    >
      {STATUS_LABELS[status]}
    </span>
  );
}

// ============================================================
// PAGE
// ============================================================

function AdminProductsPage() {
  const [products, setProducts] = useState<AdminProduct[]>([]);

  const [catalog, setCatalog] = useState<AdminProductCatalog>(EMPTY_CATALOG);

  const [form, setForm] = useState<ProductFormData>(INITIAL_FORM);

  const [editingProduct, setEditingProduct] = useState<AdminProduct | null>(
    null,
  );

  const [selectedCollections, setSelectedCollections] = useState<string[]>([]);

  const [imageFile, setImageFile] = useState<File | null>(null);

  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);

  const [fileInputKey, setFileInputKey] = useState(0);

  const [search, setSearch] = useState("");

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  const [categoryFilter, setCategoryFilter] = useState("all");

  const [isLoading, setIsLoading] = useState(true);

  const [isSubmitting, setIsSubmitting] = useState(false);

  const [isChangingPublication, setIsChangingPublication] = useState(false);

  const [publicationAction, setPublicationAction] =
    useState<PublicationAction | null>(null);

  const [importingFormat, setImportingFormat] =
    useState<SupplierImportFormat | null>(null);

  const [importResult, setImportResult] = useState<SupplierImportResult | null>(
    null,
  );

  const [importError, setImportError] = useState<string | null>(null);

  const [error, setError] = useState<string | null>(null);

  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const [warning, setWarning] = useState<string | null>(null);

  const isBusy =
    isSubmitting || isChangingPublication || importingFormat !== null;

  const displayedImage = imagePreviewUrl ?? editingProduct?.imageUrl ?? null;

  // ==========================================================
  // DATA LOADING
  // ==========================================================

  const reloadData = useCallback(async (signal?: AbortSignal) => {
    const [productData, catalogData] = await Promise.all([
      loadAllProducts(signal),
      getAdminCatalog(signal),
    ]);

    if (signal?.aborted) {
      return;
    }

    setProducts(productData);
    setCatalog(catalogData);
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    async function initializeCatalog(): Promise<void> {
      try {
        const [productData, catalogData] = await Promise.all([
          loadAllProducts(controller.signal),
          getAdminCatalog(controller.signal),
        ]);

        if (controller.signal.aborted) {
          return;
        }

        setProducts(productData);
        setCatalog(catalogData);
      } catch (loadError: unknown) {
        if (!controller.signal.aborted) {
          setError(getErrorMessage(loadError));
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      }
    }

    void initializeCatalog();

    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (imagePreviewUrl) {
        URL.revokeObjectURL(imagePreviewUrl);
      }
    };
  }, [imagePreviewUrl]);

  // ==========================================================
  // DERIVED DATA
  // ==========================================================

  const statistics = useMemo(
    () => ({
      total: products.length,

      active: products.filter(
        (product) => product.publicationStatus === "active",
      ).length,

      draft: products.filter((product) => product.publicationStatus === "draft")
        .length,

      archived: products.filter(
        (product) => product.publicationStatus === "archived",
      ).length,

      outOfStock: products.filter(
        (product) =>
          product.stock === 0 && product.publicationStatus === "active",
      ).length,
    }),
    [products],
  );

  const filteredProducts = useMemo(() => {
    const query = search.trim().toLocaleLowerCase("es");

    return products
      .filter((product) => {
        if (
          statusFilter !== "all" &&
          product.publicationStatus !== statusFilter
        ) {
          return false;
        }

        if (categoryFilter !== "all" && product.categoryId !== categoryFilter) {
          return false;
        }

        if (!query) {
          return true;
        }

        return [
          product.name,
          product.description,
          product.category,
          product.articleNumber ?? "",
        ].some((value) => value.toLocaleLowerCase("es").includes(query));
      })
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
  }, [products, search, statusFilter, categoryFilter]);

  // ==========================================================
  // FORM MANAGEMENT
  // ==========================================================

  function updateField<Key extends keyof ProductFormData>(
    key: Key,
    value: ProductFormData[Key],
  ) {
    setForm((current) => ({
      ...current,
      [key]: value,
    }));
  }

  function clearMessages() {
    setError(null);
    setSuccessMessage(null);
    setWarning(null);
  }

  function clearSelectedImage() {
    setImageFile(null);
    setImagePreviewUrl(null);
    setFileInputKey((current) => current + 1);
  }

  function resetForm() {
    setForm({ ...INITIAL_FORM });
    setEditingProduct(null);
    setSelectedCollections([]);
    clearSelectedImage();
  }

  function handleEdit(product: AdminProduct) {
    clearMessages();

    setEditingProduct(product);

    setForm({
      name: product.name,
      description: product.description,
      price: product.price,
      stock: product.stock,
      categoryId: product.categoryId,
      articleNumber: product.articleNumber,
    });

    setSelectedCollections([...product.collectionIds]);

    clearSelectedImage();

    document.getElementById("product-editor")?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }

  function handleImageChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null;

    if (!file) {
      clearSelectedImage();
      return;
    }

    if (file.type !== "image/jpeg") {
      clearSelectedImage();

      setError("Selecciona una imagen JPG o JPEG.");

      return;
    }

    if (file.size === 0 || file.size > 5 * 1024 * 1024) {
      clearSelectedImage();

      setError("La imagen debe tener un tamaño máximo de 5 MB.");

      return;
    }

    setImageFile(file);

    setImagePreviewUrl(URL.createObjectURL(file));

    setError(null);
  }

  function toggleCollection(collectionId: string) {
    setSelectedCollections((current) =>
      current.includes(collectionId)
        ? current.filter((id) => id !== collectionId)
        : [...current, collectionId],
    );
  }

  function validateForm(): string | null {
    if (form.name.trim().length < 2 || form.name.trim().length > 200) {
      return "El nombre debe contener entre 2 y 200 caracteres.";
    }

    if (form.description.length > 20000) {
      return "La descripción no puede superar los 20.000 caracteres.";
    }

    if (
      !Number.isFinite(form.price) ||
      form.price < 0 ||
      form.price > 99999999.99
    ) {
      return "Introduce un precio válido.";
    }

    if (Math.abs(form.price * 100 - Math.round(form.price * 100)) > 0.00001) {
      return "El precio puede tener como máximo dos decimales.";
    }

    if (
      !Number.isInteger(form.stock) ||
      form.stock < 0 ||
      form.stock > 1000000
    ) {
      return "Introduce una cantidad de stock válida.";
    }

    if (form.articleNumber && form.articleNumber.length > 120) {
      return "El número de artículo es demasiado largo.";
    }

    if (editingProduct?.publicationStatus === "active") {
      const category = catalog.categories.find(
        (item) => item.id === form.categoryId,
      );

      if (!category?.isActive) {
        return "Un producto publicado necesita una categoría activa.";
      }
    }

    return null;
  }

  function replaceProduct(product: AdminProduct) {
    setProducts((current) => {
      const exists = current.some((item) => item.id === product.id);

      return exists
        ? current.map((item) => (item.id === product.id ? product : item))
        : [product, ...current];
    });
  }

  // ==========================================================
  // SAVE PRODUCT
  // ==========================================================

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (isBusy) {
      return;
    }

    clearMessages();

    const validationError = validateForm();

    if (validationError) {
      setError(validationError);
      return;
    }

    setIsSubmitting(true);

    let savedProduct: AdminProduct | null = null;

    const warnings: string[] = [];

    try {
      const result = editingProduct
        ? await updateAdminProduct(
            editingProduct.id,
            form,
            imageFile ?? undefined,
          )
        : await createAdminProduct(form, imageFile ?? undefined);

      savedProduct = result.data;

      replaceProduct(savedProduct);

      // Preserve the saved product if the collection
      // request fails, preventing duplicate creation.

      setEditingProduct(savedProduct);

      clearSelectedImage();

      if (result.searchSync.warning) {
        warnings.push(result.searchSync.warning);
      }

      const existingIds = [...savedProduct.collectionIds].sort();

      const requestedIds = [...selectedCollections].sort();

      const collectionsChanged =
        JSON.stringify(existingIds) !== JSON.stringify(requestedIds);

      if (collectionsChanged) {
        const collectionResult = await updateProductCollections(
          savedProduct.id,
          requestedIds,
        );

        savedProduct = collectionResult.data;

        replaceProduct(savedProduct);

        if (collectionResult.searchSync.warning) {
          warnings.push(collectionResult.searchSync.warning);
        }
      }

      setSuccessMessage(
        editingProduct
          ? "Los cambios se han guardado correctamente."
          : "Producto creado como borrador.",
      );

      if (warnings.length > 0) {
        setWarning([...new Set(warnings)].join(" "));
      }

      resetForm();
    } catch (saveError) {
      if (savedProduct) {
        setEditingProduct(savedProduct);

        setError(
          `El producto se ha guardado, pero no se han podido completar todos los cambios. ${getErrorMessage(saveError)}`,
        );
      } else {
        setError(getErrorMessage(saveError));
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  // ==========================================================
  // PUBLICATION
  // ==========================================================

  async function handlePublicationChange() {
    if (!publicationAction || isBusy) {
      return;
    }

    const { product, status } = publicationAction;

    clearMessages();

    setIsChangingPublication(true);

    try {
      const result = await updateProductPublication(product.id, status);

      replaceProduct(result.data);

      if (editingProduct?.id === product.id) {
        setEditingProduct(result.data);
      }

      setSuccessMessage(result.message);

      if (result.searchSync.warning) {
        setWarning(result.searchSync.warning);
      }

      setPublicationAction(null);
    } catch (publicationError) {
      setError(getErrorMessage(publicationError));

      setPublicationAction(null);
    } finally {
      setIsChangingPublication(false);
    }
  }

  // ==========================================================
  // SUPPLIER IMPORT
  // ==========================================================

  async function handleSupplierImport(format: SupplierImportFormat) {
    if (isBusy) {
      return;
    }

    clearMessages();

    setImportingFormat(format);
    setImportError(null);
    setImportResult(null);

    try {
      const result = await importSupplierProducts(format);

      setImportResult(result);

      try {
        await reloadData();
      } catch {
        setWarning(
          "La importación ha finalizado, pero no se ha podido actualizar la lista. Recarga la página.",
        );
      }
    } catch (supplierError) {
      setImportError(getErrorMessage(supplierError));
    } finally {
      setImportingFormat(null);
    }
  }

  async function handleRefresh() {
    if (isBusy || isLoading) {
      return;
    }

    clearMessages();
    setIsLoading(true);

    try {
      await reloadData();
    } catch (refreshError) {
      setError(getErrorMessage(refreshError));
    } finally {
      setIsLoading(false);
    }
  }

  // ==========================================================
  // RENDER
  // ==========================================================

  return (
    <main className="min-h-screen bg-[#FAF5F2] text-[#3A3531]">
      <div className="mx-auto max-w-[1600px] px-4 py-8 sm:px-6 lg:px-10 lg:py-12">
        {/* PAGE HEADER */}

        <header className="mb-8 flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.25em] text-[#89776D]">
              SururHome · Administración
            </p>

            <h1 className="mt-3 text-4xl font-semibold tracking-tight sm:text-5xl">
              Productos
            </h1>

            <p className="mt-3 max-w-xl text-sm leading-6 text-[#756A63]">
              Gestiona tu catálogo, inventario, colecciones y publicaciones
              desde un único lugar.
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            <Link to="/admin" className={SECONDARY_BUTTON}>
              ← Administración
            </Link>

            <button
              type="button"
              disabled={isBusy || isLoading}
              onClick={() => {
                void handleRefresh();
              }}
              className={SECONDARY_BUTTON}
            >
              {isLoading ? "Cargando..." : "Actualizar"}
            </button>
          </div>
        </header>

        {/* GLOBAL FEEDBACK */}

        <div aria-live="polite" className="space-y-3">
          {error && (
            <div
              role="alert"
              className="mb-4 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800"
            >
              {error}
            </div>
          )}

          {successMessage && (
            <div
              role="status"
              className="mb-4 rounded-2xl border border-[#C7D0C5] bg-[#E8EFE6] p-4 text-sm text-[#344C39]"
            >
              {successMessage}
            </div>
          )}

          {warning && (
            <div
              role="status"
              className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
            >
              {warning}
            </div>
          )}
        </div>

        {/* CATALOG STATISTICS */}

        <section
          aria-label="Resumen del catálogo"
          className="mb-8 grid grid-cols-2 gap-3 md:grid-cols-5"
        >
          {[
            {
              label: "Total",
              value: statistics.total,
              color: "bg-white",
            },
            {
              label: "Publicados",
              value: statistics.active,
              color: "bg-[#C7D0C5]",
            },
            {
              label: "Borradores",
              value: statistics.draft,
              color: "bg-[#EED4BB]",
            },
            {
              label: "Archivados",
              value: statistics.archived,
              color: "bg-[#CBD5D6]",
            },
            {
              label: "Sin stock",
              value: statistics.outOfStock,
              color: "bg-[#F2D3C9]",
            },
          ].map((stat) => (
            <div
              key={stat.label}
              className={`${stat.color} rounded-2xl border border-black/5 p-4 sm:p-5`}
            >
              <p className="text-xs font-medium text-[#756A63]">{stat.label}</p>

              <p className="mt-2 text-3xl font-semibold tabular-nums">
                {isLoading ? "—" : stat.value}
              </p>
            </div>
          ))}
        </section>

        {/* SUPPLIER INTEGRATION */}

        <details className={`${PANEL_CLASS} mb-8`}>
          <summary className="cursor-pointer select-none font-semibold">
            Importación de proveedores
          </summary>

          <p className="mt-4 max-w-2xl text-sm leading-6 text-[#756A63]">
            Importa productos desde el proveedor mediante CSV o XML. Los
            productos existentes se identifican mediante su número de artículo.
          </p>

          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              disabled={isBusy || isLoading}
              onClick={() => {
                void handleSupplierImport("csv");
              }}
              className={PRIMARY_BUTTON}
            >
              {importingFormat === "csv" ? "Importando CSV..." : "Importar CSV"}
            </button>

            <button
              type="button"
              disabled={isBusy || isLoading}
              onClick={() => {
                void handleSupplierImport("xml");
              }}
              className={SECONDARY_BUTTON}
            >
              {importingFormat === "xml" ? "Importando XML..." : "Importar XML"}
            </button>
          </div>

          {importingFormat && (
            <p role="status" className="mt-4 text-sm text-[#756A63]">
              Importación en curso. No cierres esta página.
            </p>
          )}

          {importError && (
            <div
              role="alert"
              className="mt-4 rounded-xl bg-red-50 p-4 text-sm text-red-800"
            >
              {importError}
            </div>
          )}

          {importResult && (
            <div className="mt-6 border-t border-[#E8DFD9] pt-5">
              <h3 className="font-semibold">Importación completada</h3>

              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  {
                    label: "Recibidos",
                    value: importResult.received,
                  },
                  {
                    label: "Creados",
                    value: importResult.created,
                  },
                  {
                    label: "Actualizados",
                    value: importResult.updated,
                  },
                  {
                    label: "Omitidos",
                    value: importResult.skipped,
                  },
                ].map((stat) => (
                  <div key={stat.label} className="rounded-xl bg-[#FAF5F2] p-4">
                    <p className="text-2xl font-semibold">{stat.value}</p>

                    <p className="mt-1 text-xs text-[#756A63]">{stat.label}</p>
                  </div>
                ))}
              </div>

              {importResult.errors.length > 0 && (
                <div className="mt-4 max-h-60 overflow-auto rounded-xl bg-amber-50 p-4">
                  <h4 className="text-sm font-semibold text-amber-900">
                    Incidencias de importación
                  </h4>

                  <ul className="mt-3 space-y-2 text-sm text-amber-900">
                    {importResult.errors.map((item, index) => (
                      <li key={`${item.row}-${index}`}>
                        Fila {item.row}
                        {item.articleNumber
                          ? ` · ${item.articleNumber}`
                          : ""}: {item.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </details>

        {/* EDITOR AND PRODUCT LIST */}

        <div className="grid items-start gap-6 xl:grid-cols-[400px_minmax(0,1fr)]">
          {/* PRODUCT EDITOR */}

          <section
            id="product-editor"
            aria-labelledby="product-editor-title"
            className={`${PANEL_CLASS} scroll-mt-24`}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold uppercase tracking-widest text-[#89776D]">
                  {editingProduct ? "Editar producto" : "Nuevo producto"}
                </p>

                <h2
                  id="product-editor-title"
                  className="mt-2 text-2xl font-semibold"
                >
                  {editingProduct
                    ? "Información del producto"
                    : "Crear producto"}
                </h2>
              </div>

              {editingProduct && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => {
                    resetForm();
                    clearMessages();
                  }}
                  className="text-sm font-medium text-[#89776D] hover:text-[#3A3531]"
                >
                  Cancelar
                </button>
              )}
            </div>

            {editingProduct && (
              <div className="mt-4">
                <ProductStatus status={editingProduct.publicationStatus} />
              </div>
            )}

            <form onSubmit={handleSubmit} className="mt-6">
              <fieldset disabled={isBusy || isLoading} className="space-y-5">
                <div>
                  <label
                    htmlFor="product-name"
                    className="mb-2 block text-sm font-medium"
                  >
                    Nombre
                  </label>

                  <input
                    id="product-name"
                    type="text"
                    required
                    maxLength={200}
                    value={form.name}
                    onChange={(event) =>
                      updateField("name", event.target.value)
                    }
                    placeholder="Nombre del producto"
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label
                    htmlFor="article-number"
                    className="mb-2 block text-sm font-medium"
                  >
                    Referencia / SKU
                  </label>

                  <input
                    id="article-number"
                    type="text"
                    maxLength={120}
                    value={form.articleNumber ?? ""}
                    onChange={(event) =>
                      updateField("articleNumber", event.target.value || null)
                    }
                    placeholder="Opcional"
                    className={INPUT_CLASS}
                  />
                </div>

                <div>
                  <label
                    htmlFor="product-category"
                    className="mb-2 block text-sm font-medium"
                  >
                    Categoría
                  </label>

                  <select
                    id="product-category"
                    value={form.categoryId ?? ""}
                    onChange={(event) =>
                      updateField("categoryId", event.target.value || null)
                    }
                    className={INPUT_CLASS}
                  >
                    <option value="">Sin categoría</option>

                    {catalog.categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                        {!category.isActive ? " · Inactiva" : ""}
                      </option>
                    ))}
                  </select>

                  <p className="mt-2 text-xs leading-5 text-[#89776D]">
                    Es necesaria una categoría activa para publicar.
                  </p>
                </div>

                <div>
                  <label
                    htmlFor="product-description"
                    className="mb-2 block text-sm font-medium"
                  >
                    Descripción
                  </label>

                  <textarea
                    id="product-description"
                    rows={5}
                    maxLength={20000}
                    value={form.description}
                    onChange={(event) =>
                      updateField("description", event.target.value)
                    }
                    placeholder="Describe el producto..."
                    className={`${INPUT_CLASS} resize-y`}
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="product-price"
                      className="mb-2 block text-sm font-medium"
                    >
                      Precio (SEK)
                    </label>

                    <input
                      id="product-price"
                      type="number"
                      inputMode="decimal"
                      min={0}
                      max={99999999.99}
                      step="0.01"
                      required
                      value={form.price}
                      onChange={(event) =>
                        updateField("price", Number(event.target.value))
                      }
                      className={INPUT_CLASS}
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="product-stock"
                      className="mb-2 block text-sm font-medium"
                    >
                      Stock
                    </label>

                    <input
                      id="product-stock"
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={1000000}
                      step={1}
                      required
                      value={form.stock}
                      onChange={(event) =>
                        updateField("stock", Number(event.target.value))
                      }
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>

                {/* COLLECTIONS */}

                <div>
                  <h3 className="text-sm font-semibold">Colecciones</h3>

                  <p className="mt-1 text-xs text-[#89776D]">
                    Selecciona una o varias colecciones.
                  </p>

                  <div className="mt-3 space-y-2">
                    {catalog.collections.length === 0 && (
                      <p className="text-sm text-[#89776D]">
                        No hay colecciones disponibles.
                      </p>
                    )}

                    {catalog.collections.map((collection) => (
                      <label
                        key={collection.id}
                        className="flex cursor-pointer items-center gap-3 rounded-xl border border-[#E8DFD9] p-3 transition hover:bg-[#FAF5F2]"
                      >
                        <input
                          type="checkbox"
                          checked={selectedCollections.includes(collection.id)}
                          onChange={() => toggleCollection(collection.id)}
                          className="h-4 w-4 accent-[#89776D]"
                        />

                        <span className="flex-1 text-sm">
                          {collection.name}
                        </span>

                        {!collection.isActive && (
                          <span className="text-xs text-[#89776D]">
                            Inactiva
                          </span>
                        )}
                      </label>
                    ))}
                  </div>
                </div>

                {/* IMAGE UPLOAD */}

                <div>
                  <label
                    htmlFor="product-image"
                    className="mb-2 block text-sm font-medium"
                  >
                    Imagen del producto
                  </label>

                  {displayedImage && (
                    <div className="mb-3 overflow-hidden rounded-2xl border border-[#E8DFD9] bg-[#FAF5F2]">
                      <img
                        src={displayedImage}
                        alt="Vista previa del producto"
                        className="aspect-square w-full object-contain"
                      />
                    </div>
                  )}

                  <input
                    key={fileInputKey}
                    id="product-image"
                    type="file"
                    accept="image/jpeg"
                    onChange={handleImageChange}
                    className="block w-full text-sm text-[#756A63] file:mr-3 file:cursor-pointer file:rounded-xl file:border-0 file:bg-[#EED4BB] file:px-4 file:py-3 file:text-sm file:font-semibold file:text-[#3A3531]"
                  />

                  <p className="mt-2 text-xs leading-5 text-[#89776D]">
                    JPG o JPEG · Máximo 5 MB.
                    {editingProduct &&
                      " Deja el campo vacío para conservar la imagen actual."}
                  </p>

                  {imageFile && (
                    <button
                      type="button"
                      onClick={clearSelectedImage}
                      className="mt-3 text-sm font-medium underline"
                    >
                      Quitar imagen seleccionada
                    </button>
                  )}
                </div>

                {!editingProduct && (
                  <div className="rounded-xl bg-[#FAF5F2] p-4 text-xs leading-5 text-[#756A63]">
                    Los productos nuevos se guardan como borradores. Podrás
                    publicarlos cuando estén listos.
                  </div>
                )}

                <button
                  type="submit"
                  disabled={isBusy || isLoading}
                  className={`${PRIMARY_BUTTON} w-full`}
                >
                  {isSubmitting
                    ? "Guardando..."
                    : editingProduct
                      ? "Guardar cambios"
                      : "Crear borrador"}
                </button>
              </fieldset>
            </form>
          </section>

          {/* PRODUCT CATALOG */}

          <section aria-labelledby="product-list-title" className="min-w-0">
            <div className={`${PANEL_CLASS} mb-5`}>
              <h2 id="product-list-title" className="text-2xl font-semibold">
                Catálogo
              </h2>

              <p className="mt-1 text-sm text-[#89776D]">
                {filteredProducts.length} de {products.length} productos
              </p>

              <div className="mt-5 grid gap-3 lg:grid-cols-[minmax(0,1fr)_170px_190px]">
                <input
                  type="search"
                  aria-label="Buscar productos"
                  placeholder="Buscar nombre o referencia..."
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  className={INPUT_CLASS}
                />

                <select
                  aria-label="Filtrar por estado"
                  value={statusFilter}
                  onChange={(event) => {
                    const value = event.target.value;

                    if (
                      value === "all" ||
                      value === "draft" ||
                      value === "active" ||
                      value === "archived"
                    ) {
                      setStatusFilter(value);
                    }
                  }}
                  className={INPUT_CLASS}
                >
                  <option value="all">Todos los estados</option>

                  <option value="active">Publicados</option>

                  <option value="draft">Borradores</option>

                  <option value="archived">Archivados</option>
                </select>

                <select
                  aria-label="Filtrar por categoría"
                  value={categoryFilter}
                  onChange={(event) => setCategoryFilter(event.target.value)}
                  className={INPUT_CLASS}
                >
                  <option value="all">Todas las categorías</option>

                  {catalog.categories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {isLoading ? (
              <div
                role="status"
                aria-label="Cargando productos"
                className="grid gap-4 sm:grid-cols-2"
              >
                {Array.from({ length: 4 }, (_, index) => (
                  <div
                    key={index}
                    className="h-80 animate-pulse rounded-3xl bg-[#E8DFD9]"
                  />
                ))}
              </div>
            ) : filteredProducts.length === 0 ? (
              <div className={`${PANEL_CLASS} py-16 text-center`}>
                <h3 className="text-xl font-semibold">
                  No se encontraron productos
                </h3>

                <p className="mt-2 text-sm text-[#89776D]">
                  Prueba con otros filtros o crea un nuevo producto.
                </p>

                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setStatusFilter("all");
                    setCategoryFilter("all");
                  }}
                  className={`${SECONDARY_BUTTON} mt-5`}
                >
                  Limpiar filtros
                </button>
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 2xl:grid-cols-3">
                {filteredProducts.map((product) => {
                  const category = catalog.categories.find(
                    (item) => item.id === product.categoryId,
                  );

                  const productCollections = catalog.collections.filter(
                    (collection) =>
                      product.collectionIds.includes(collection.id),
                  );

                  return (
                    <article
                      key={product.id}
                      className="flex min-w-0 flex-col overflow-hidden rounded-3xl border border-[#E8DFD9] bg-white shadow-sm"
                    >
                      <div className="relative aspect-4/3 overflow-hidden bg-[#F3ECE7]">
                        {product.imageUrl ? (
                          <img
                            src={product.imageUrl}
                            alt={product.name}
                            loading="lazy"
                            decoding="async"
                            className="h-full w-full object-contain"
                          />
                        ) : (
                          <div className="flex h-full items-center justify-center text-sm text-[#89776D]">
                            Sin imagen
                          </div>
                        )}

                        <div className="absolute left-3 top-3">
                          <ProductStatus status={product.publicationStatus} />
                        </div>
                      </div>

                      <div className="flex flex-1 flex-col p-5">
                        <p className="text-xs font-medium text-[#89776D]">
                          {category?.name ?? "Sin categoría"}
                        </p>

                        <h3 className="mt-2 wrap-break-word text-lg font-semibold">
                          {product.name}
                        </h3>

                        {product.articleNumber && (
                          <p className="mt-1 break-all text-xs text-[#89776D]">
                            SKU: {product.articleNumber}
                          </p>
                        )}

                        <p className="mt-3 text-xl font-semibold tabular-nums">
                          {formatPrice(product.price)}
                        </p>

                        <p
                          className={`mt-2 text-sm ${
                            product.stock === 0
                              ? "font-medium text-red-700"
                              : "text-[#756A63]"
                          }`}
                        >
                          {product.stock === 0
                            ? "Sin stock"
                            : `${product.stock} unidades disponibles`}
                        </p>

                        {productCollections.length > 0 && (
                          <div className="mt-4 flex flex-wrap gap-1.5">
                            {productCollections.map((collection) => (
                              <span
                                key={collection.id}
                                className="rounded-full bg-[#FAF5F2] px-2.5 py-1 text-xs text-[#756A63]"
                              >
                                {collection.name}
                              </span>
                            ))}
                          </div>
                        )}

                        {product.publicationStatus === "active" &&
                          !category?.isActive && (
                            <p className="mt-3 text-xs text-amber-800">
                              La categoría no está activa. El producto no es
                              visible en la tienda.
                            </p>
                          )}

                        <div className="mt-auto pt-5">
                          <div className="grid grid-cols-2 gap-2 border-t border-[#E8DFD9] pt-4">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleEdit(product)}
                              className={SECONDARY_BUTTON}
                            >
                              Editar
                            </button>

                            <button
                              type="button"
                              disabled={
                                isBusy ||
                                (product.publicationStatus !== "active" &&
                                  !category?.isActive)
                              }
                              onClick={() =>
                                setPublicationAction({
                                  product,
                                  status:
                                    product.publicationStatus === "active"
                                      ? "draft"
                                      : "active",
                                })
                              }
                              className={PRIMARY_BUTTON}
                            >
                              {product.publicationStatus === "active"
                                ? "Ocultar"
                                : "Publicar"}
                            </button>
                          </div>

                          {product.publicationStatus !== "archived" && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                setPublicationAction({
                                  product,
                                  status: "archived",
                                })
                              }
                              className="mt-3 min-h-10 w-full rounded-xl text-sm font-medium text-[#89776D] transition hover:bg-[#FAF5F2] hover:text-[#3A3531] disabled:opacity-50"
                            >
                              Archivar producto
                            </button>
                          )}

                          {product.publicationStatus === "archived" && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                setPublicationAction({
                                  product,
                                  status: "draft",
                                })
                              }
                              className="mt-3 min-h-10 w-full rounded-xl text-sm font-medium text-[#89776D] hover:bg-[#FAF5F2]"
                            >
                              Restaurar borrador
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* PUBLICATION CONFIRMATION */}

        {publicationAction && (
          <PublicationDialog
            action={publicationAction}
            isBusy={isChangingPublication}
            onCancel={() => setPublicationAction(null)}
            onConfirm={() => {
              void handlePublicationChange();
            }}
          />
        )}
      </div>
    </main>
  );
}

// ============================================================
// ACCESSIBLE CONFIRMATION DIALOG
// ============================================================

function PublicationDialog({
  action,
  isBusy,
  onCancel,
  onConfirm,
}: {
  action: PublicationAction;
  isBusy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const messages = {
    active: {
      title: "¿Publicar producto?",
      description:
        "El producto podrá aparecer en la tienda y en los resultados de búsqueda.",
      button: "Publicar",
    },

    draft: {
      title: "¿Guardar como borrador?",
      description:
        "El producto dejará de estar disponible en la tienda. Podrás publicarlo de nuevo.",
      button: "Guardar borrador",
    },

    archived: {
      title: "¿Archivar producto?",
      description:
        "El producto se ocultará de la tienda, pero conservará sus datos, imágenes e historial.",
      button: "Archivar",
    },
  };

  const content = messages[action.status];

  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);

  useEffect(() => {
    if (!dialog) {
      return;
    }

    dialog.showModal();

    return () => {
      if (dialog.open) {
        dialog.close();
      }
    };
  }, [dialog]);

  return (
    <dialog
      ref={setDialog}
      aria-labelledby="publication-dialog-title"
      aria-describedby="publication-dialog-description"
      onCancel={(event) => {
        event.preventDefault();

        if (!isBusy) {
          onCancel();
        }
      }}
      className="fixed inset-0 m-auto w-[calc(100%-2rem)] max-w-md rounded-3xl border border-[#E8DFD9] bg-white p-6 text-[#3A3531] shadow-2xl backdrop:bg-[#3A3531]/50 backdrop:backdrop-blur-sm sm:p-8"
    >
      <p className="text-xs font-semibold uppercase tracking-widest text-[#89776D]">
        Gestión de publicación
      </p>

      <h2 id="publication-dialog-title" className="mt-3 text-2xl font-semibold">
        {content.title}
      </h2>

      <p className="mt-3 font-medium">{action.product.name}</p>

      <p
        id="publication-dialog-description"
        className="mt-2 text-sm leading-6 text-[#756A63]"
      >
        {content.description}
      </p>

      <div className="mt-7 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <button
          type="button"
          autoFocus
          disabled={isBusy}
          onClick={onCancel}
          className={SECONDARY_BUTTON}
        >
          Cancelar
        </button>

        <button
          type="button"
          disabled={isBusy}
          onClick={onConfirm}
          className={PRIMARY_BUTTON}
        >
          {isBusy ? "Guardando..." : content.button}
        </button>
      </div>
    </dialog>
  );
}

export default AdminProductsPage;
