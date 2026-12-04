import {
  type Currency,
  isCurrency,
  isMoney,
  STORE_CURRENCY,
} from "../lib/commerce";

import type {
  Category,
  Collection,
  ProductPublicationStatus,
} from "../types/catalog";

// ============================================================
// 1. TYPES
// ============================================================

export type ProductFormData = {
  name: string;
  description: string;
  price: number;
  stock: number;
  categoryId: string | null;
  articleNumber: string | null;
};

export type AdminProduct = ProductFormData & {
  id: string;
  currency: Currency;
  category: string;
  imageUrl: string | null;
  publicationStatus: ProductPublicationStatus;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  collectionIds: string[];
};

export type AdminProductCatalog = {
  categories: Category[];
  collections: Collection[];
};

export type SearchSyncResult = {
  status: "synced" | "failed" | "not_required";
  warning: string | null;
};

export type ProductMutationResult = {
  message: string;
  data: AdminProduct;
  searchSync: SearchSyncResult;
};

type ProductListResponse = {
  data: AdminProduct[];
  pagination: {
    page: number;
    limit: number;
    hasNextPage: boolean;
  };
};

type DataResponse<T> = {
  data: T;
};

type UploadedImage = {
  success: boolean;
  path: string;
  publicUrl: string;
};

type ProductListOptions = {
  page?: number;
  limit?: number;
  publicationStatus?: ProductPublicationStatus;
  categoryId?: string;
  signal?: AbortSignal;
};

// ============================================================
// 2. CONFIGURATION
// ============================================================

const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  ""
).replace(/\/+$/, "");

const REQUEST_TIMEOUT_MS = 30_000;

const UPLOAD_TIMEOUT_MS = 60_000;

const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================
// 3. ERROR HANDLING
// ============================================================

export class AdminProductError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(
    message: string,
    status: number,
    code: string,
  ) {
    super(message);

    this.name = "AdminProductError";
    this.status = status;
    this.code = code;
  }
}

function invalidResponse(
  message = "El servidor ha devuelto una respuesta no válida.",
): AdminProductError {
  return new AdminProductError(
    message,
    502,
    "INVALID_RESPONSE",
  );
}

function invalidProduct(
  message: string,
): AdminProductError {
  return new AdminProductError(
    message,
    400,
    "INVALID_PRODUCT",
  );
}

function getErrorMessage(
  status: number,
): string {
  switch (status) {
    case 400:
      return "Los datos proporcionados no son válidos.";

    case 401:
      return "Tu sesión ha caducado. Inicia sesión con GitHub.";

    case 403:
      return "No tienes permiso para realizar esta operación.";

    case 404:
      return "No se ha encontrado el recurso solicitado.";

    case 408:
      return "La solicitud está tardando demasiado.";

    case 409:
      return "No se puede completar la operación en el estado actual.";

    case 413:
      return "El archivo supera el tamaño permitido.";

    case 429:
      return "Demasiadas solicitudes. Inténtalo más tarde.";

    default:
      return "No se ha podido completar la operación.";
  }
}

// ============================================================
// 4. VALIDATION HELPERS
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

function isUuid(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    UUID_PATTERN.test(value)
  );
}

function validateProductId(
  productId: string,
): string {
  if (!isUuid(productId)) {
    throw invalidProduct(
      "La referencia del producto no es válida.",
    );
  }

  return productId.toLowerCase();
}

function isPublicationStatus(
  value: unknown,
): value is ProductPublicationStatus {
  return (
    value === "draft" ||
    value === "active" ||
    value === "archived"
  );
}

function isValidStock(
  value: unknown,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isValidPrice(
  value: unknown,
): value is number {
  return (
    isMoney(value) &&
    value > 0
  );
}

function isDateString(
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value))
  );
}

function isNullableString(
  value: unknown,
): value is string | null {
  return (
    value === null ||
    typeof value === "string"
  );
}

function isAdminProduct(
  value: unknown,
): value is AdminProduct {
  if (!isRecord(value)) {
    return false;
  }

  return (
    isUuid(value.id) &&
    typeof value.name === "string" &&
    value.name.trim().length > 0 &&
    typeof value.description === "string" &&
    isValidPrice(value.price) &&
    isCurrency(value.currency) &&
    isValidStock(value.stock) &&
    typeof value.category === "string" &&
    (
      value.categoryId === null ||
      isUuid(value.categoryId)
    ) &&
    isNullableString(value.articleNumber) &&
    isNullableString(value.imageUrl) &&
    isPublicationStatus(
      value.publicationStatus,
    ) &&
    (
      value.publishedAt === null ||
      isDateString(value.publishedAt)
    ) &&
    isDateString(value.createdAt) &&
    isDateString(value.updatedAt) &&
    Array.isArray(value.collectionIds) &&
    value.collectionIds.every(isUuid)
  );
}

function isSearchSyncResult(
  value: unknown,
): value is SearchSyncResult {
  if (!isRecord(value)) {
    return false;
  }

  return (
    (
      value.status === "synced" ||
      value.status === "failed" ||
      value.status === "not_required"
    ) &&
    isNullableString(value.warning)
  );
}

function parseProductMutation(
  value: unknown,
): ProductMutationResult {
  if (
    !isRecord(value) ||
    typeof value.message !== "string" ||
    !isAdminProduct(value.data) ||
    !isSearchSyncResult(value.searchSync)
  ) {
    throw invalidResponse(
      "No se ha podido verificar el resultado de la operación. Comprueba el producto antes de volver a intentarlo.",
    );
  }

  return {
    message: value.message,
    data: value.data,
    searchSync: value.searchSync,
  };
}

// ============================================================
// 5. PRODUCT FORM VALIDATION
// ============================================================

function validateProductForm(
  product: Partial<ProductFormData>,
): void {
  if (
    product.name !== undefined &&
    (
      typeof product.name !== "string" ||
      product.name.trim().length === 0
    )
  ) {
    throw invalidProduct(
      "Introduce el nombre del producto.",
    );
  }

  if (
    product.description !== undefined &&
    typeof product.description !== "string"
  ) {
    throw invalidProduct(
      "La descripción del producto no es válida.",
    );
  }

  if (
    product.price !== undefined &&
    !isValidPrice(product.price)
  ) {
    throw invalidProduct(
      "Introduce un precio en euros superior a cero, con un máximo de dos decimales y dentro del importe permitido.",
    );
  }

  if (
    product.stock !== undefined &&
    !isValidStock(product.stock)
  ) {
    throw invalidProduct(
      "El stock debe ser un número entero igual o superior a cero.",
    );
  }

  if (
    product.categoryId !== undefined &&
    product.categoryId !== null &&
    !isUuid(product.categoryId)
  ) {
    throw invalidProduct(
      "La categoría seleccionada no es válida.",
    );
  }

  if (
    product.articleNumber !== undefined &&
    !isNullableString(product.articleNumber)
  ) {
    throw invalidProduct(
      "La referencia comercial no es válida.",
    );
  }
}

// ============================================================
// 6. AUTHENTICATED API CLIENT
// ============================================================

async function adminRequest<T>(
  path: string,
  options: RequestInit = {},
  timeout = REQUEST_TIMEOUT_MS,
): Promise<T> {
  options.signal?.throwIfAborted();

  const headers = new Headers(
    options.headers,
  );

  headers.set(
    "Accept",
    "application/json",
  );

  const timeoutSignal = AbortSignal.timeout(timeout);

  const signal = options.signal
    ? AbortSignal.any([
      options.signal,
      timeoutSignal,
    ])
    : timeoutSignal;

  let response: Response;

  try {
    response = await fetch(
      `${API_BASE_URL}${path}`,
      {
        ...options,
        headers,
        signal,

        credentials: "include",

        cache: "no-store",
      },
    );
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }

    if (timeoutSignal.aborted) {
      throw new AdminProductError(
        "La solicitud está tardando demasiado. Comprueba los datos antes de volver a intentarlo.",
        0,
        "REQUEST_TIMEOUT",
      );
    }

    throw new AdminProductError(
      "No se ha podido conectar con el servidor.",
      0,
      "NETWORK_ERROR",
    );
  }

  let result: unknown = null;

  if (response.status !== 204) {
    try {
      result = await response.json();
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }

      if (timeoutSignal.aborted) {
        throw new AdminProductError(
          "La respuesta del servidor está tardando demasiado. Comprueba los datos antes de volver a intentarlo.",
          0,
          "REQUEST_TIMEOUT",
        );
      }

      if (response.ok) {
        throw invalidResponse();
      }
    }
  }

  options.signal?.throwIfAborted();

  if (!response.ok) {
    const message = isRecord(result) &&
        typeof result.error === "string"
      ? result.error
      : getErrorMessage(
        response.status,
      );

    const code = isRecord(result) &&
        typeof result.code === "string"
      ? result.code
      : "REQUEST_FAILED";

    throw new AdminProductError(
      message,
      response.status,
      code,
    );
  }

  return result as T;
}

function jsonRequest(
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body: unknown,
): RequestInit {
  return {
    method,

    headers: {
      "Content-Type": "application/json",
    },

    body: JSON.stringify(body),
  };
}

// ============================================================
// 7. PRODUCT IMAGES
// ============================================================

function validateImage(
  file: File,
): void {
  if (file.type !== "image/jpeg") {
    throw invalidProduct(
      "Selecciona una imagen en formato JPG o JPEG.",
    );
  }

  if (file.size === 0) {
    throw invalidProduct(
      "La imagen seleccionada está vacía.",
    );
  }

  if (file.size > MAX_IMAGE_SIZE) {
    throw invalidProduct(
      "La imagen no puede superar los 5 MB.",
    );
  }
}

export async function uploadProductImage(
  file: File,
): Promise<UploadedImage> {
  validateImage(file);

  const formData = new FormData();

  formData.append(
    "file",
    file,
  );

  const result = await adminRequest<unknown>(
    "/api/product-images/upload",
    {
      method: "POST",
      body: formData,
    },
    UPLOAD_TIMEOUT_MS,
  );

  if (
    !isRecord(result) ||
    result.success !== true ||
    typeof result.path !== "string" ||
    result.path.trim().length === 0 ||
    typeof result.publicUrl !== "string"
  ) {
    throw invalidResponse(
      "No se ha podido verificar la imagen subida.",
    );
  }

  let imageUrl: URL;

  try {
    imageUrl = new URL(
      result.publicUrl,
    );
  } catch {
    throw invalidResponse(
      "La URL de la imagen no es válida.",
    );
  }

  if (
    imageUrl.protocol !== "https:" ||
    imageUrl.username ||
    imageUrl.password
  ) {
    throw invalidResponse(
      "La URL de la imagen no es segura.",
    );
  }

  return {
    success: true,

    path: result.path,

    publicUrl: result.publicUrl,
  };
}

// ============================================================
// 8. ADMINISTRATOR CATALOG
// ============================================================

export async function getAdminCatalog(
  signal?: AbortSignal,
): Promise<AdminProductCatalog> {
  const [
    categories,
    collections,
  ] = await Promise.all([
    adminRequest<DataResponse<Category[]>>(
      "/api/admin/catalog/categories",
      { signal },
    ),

    adminRequest<DataResponse<Collection[]>>(
      "/api/admin/catalog/collections",
      { signal },
    ),
  ]);

  if (
    !Array.isArray(categories?.data) ||
    !Array.isArray(collections?.data)
  ) {
    throw invalidResponse(
      "No se ha podido cargar el catálogo.",
    );
  }

  return {
    categories: categories.data,

    collections: collections.data,
  };
}

// ============================================================
// 9. PRODUCT QUERIES
// ============================================================

export async function getAdminProducts(
  options: ProductListOptions = {},
): Promise<ProductListResponse> {
  const page = options.page ?? 1;

  const limit = options.limit ?? 50;

  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  ) {
    throw invalidProduct(
      "Los parámetros de paginación no son válidos.",
    );
  }

  const params = new URLSearchParams({
    page: String(page),

    limit: String(limit),
  });

  if (options.publicationStatus) {
    if (
      !isPublicationStatus(
        options.publicationStatus,
      )
    ) {
      throw invalidProduct(
        "El estado de publicación no es válido.",
      );
    }

    params.set(
      "publicationStatus",
      options.publicationStatus,
    );
  }

  if (options.categoryId) {
    if (!isUuid(options.categoryId)) {
      throw invalidProduct(
        "La categoría seleccionada no es válida.",
      );
    }

    params.set(
      "categoryId",
      options.categoryId,
    );
  }

  const result = await adminRequest<unknown>(
    `/api/admin/products?${params}`,
    {
      signal: options.signal,
    },
  );

  if (
    !isRecord(result) ||
    !Array.isArray(result.data) ||
    !isRecord(result.pagination)
  ) {
    throw invalidResponse(
      "No se ha podido verificar la lista de productos.",
    );
  }

  const pagination = result.pagination;

  if (
    typeof pagination.page !== "number" ||
    !Number.isSafeInteger(pagination.page) ||
    pagination.page < 1 ||
    typeof pagination.limit !== "number" ||
    !Number.isSafeInteger(pagination.limit) ||
    pagination.limit < 1 ||
    typeof pagination.hasNextPage !== "boolean"
  ) {
    throw invalidResponse(
      "No se ha podido verificar la paginación de productos.",
    );
  }

  const products: AdminProduct[] = [];

  const seenProductIds = new Set<string>();

  for (const product of result.data) {
    if (
      !isAdminProduct(product) ||
      seenProductIds.has(product.id)
    ) {
      throw invalidResponse(
        "El catálogo contiene productos con datos no válidos.",
      );
    }

    seenProductIds.add(product.id);

    products.push(product);
  }

  return {
    data: products,

    pagination: {
      page: pagination.page,

      limit: pagination.limit,

      hasNextPage: pagination.hasNextPage,
    },
  };
}

export async function getAdminProduct(
  productId: string,
  signal?: AbortSignal,
): Promise<AdminProduct> {
  const normalizedProductId = validateProductId(productId);

  const result = await adminRequest<unknown>(
    `/api/admin/products/${
      encodeURIComponent(
        normalizedProductId,
      )
    }`,
    { signal },
  );

  if (
    !isRecord(result) ||
    !isAdminProduct(result.data) ||
    result.data.id.toLowerCase() !==
      normalizedProductId
  ) {
    throw invalidResponse(
      "No se ha podido verificar el producto solicitado.",
    );
  }

  return result.data;
}

// ============================================================
// 10. PRODUCT CREATION
// ============================================================

export async function createAdminProduct(
  product: ProductFormData,
  image?: File,
): Promise<ProductMutationResult> {
  // Validate before uploading images to storage.

  validateProductForm(product);

  if (
    typeof product.name !== "string" ||
    product.name.trim().length === 0 ||
    typeof product.description !== "string" ||
    !isValidPrice(product.price) ||
    !isValidStock(product.stock)
  ) {
    throw invalidProduct(
      "Completa correctamente los datos del producto.",
    );
  }

  const uploadedImage = image ? await uploadProductImage(image) : null;

  const result = await adminRequest<unknown>(
    "/api/admin/products",
    jsonRequest("POST", {
      name: product.name.trim(),

      description: product.description.trim(),

      price: product.price,

      currency: STORE_CURRENCY,

      stock: product.stock,

      categoryId: product.categoryId,

      articleNumber: product.articleNumber?.trim() ||
        null,

      imageUrl: uploadedImage?.publicUrl ??
        null,
    }),
  );

  return parseProductMutation(result);
}

// ============================================================
// 11. PRODUCT UPDATES
// ============================================================

export async function updateAdminProduct(
  productId: string,
  product: Partial<ProductFormData>,
  newImage?: File,
): Promise<ProductMutationResult> {
  const normalizedProductId = validateProductId(productId);

  validateProductForm(product);

  const uploadedImage = newImage ? await uploadProductImage(newImage) : null;

  // Explicitly allow only editable product fields.
  // Never forward arbitrary properties from the UI.

  const payload = {
    ...(product.name !== undefined
      ? {
        name: product.name.trim(),
      }
      : {}),

    ...(product.description !== undefined
      ? {
        description: product.description.trim(),
      }
      : {}),

    ...(product.price !== undefined
      ? {
        price: product.price,

        currency: STORE_CURRENCY,
      }
      : {}),

    ...(product.stock !== undefined
      ? {
        stock: product.stock,
      }
      : {}),

    ...(product.categoryId !== undefined
      ? {
        categoryId: product.categoryId,
      }
      : {}),

    ...(product.articleNumber !== undefined
      ? {
        articleNumber: product.articleNumber?.trim() ||
          null,
      }
      : {}),

    ...(uploadedImage
      ? {
        imageUrl: uploadedImage.publicUrl,
      }
      : {}),
  };

  if (Object.keys(payload).length === 0) {
    throw invalidProduct(
      "No hay cambios para guardar.",
    );
  }

  const result = await adminRequest<unknown>(
    `/api/admin/products/${
      encodeURIComponent(
        normalizedProductId,
      )
    }`,
    jsonRequest("PATCH", payload),
  );

  const mutation = parseProductMutation(result);

  if (
    mutation.data.id.toLowerCase() !==
      normalizedProductId
  ) {
    throw invalidResponse(
      "No se ha podido verificar el producto actualizado.",
    );
  }

  return mutation;
}

// ============================================================
// 12. PRODUCT PUBLICATION
// ============================================================

export async function updateProductPublication(
  productId: string,
  publicationStatus: ProductPublicationStatus,
): Promise<ProductMutationResult> {
  const normalizedProductId = validateProductId(productId);

  if (
    !isPublicationStatus(
      publicationStatus,
    )
  ) {
    throw invalidProduct(
      "El estado de publicación no es válido.",
    );
  }

  const result = await adminRequest<unknown>(
    `/api/admin/products/${
      encodeURIComponent(
        normalizedProductId,
      )
    }/publication`,
    jsonRequest("PATCH", {
      publicationStatus,
    }),
  );

  const mutation = parseProductMutation(result);

  if (
    mutation.data.id.toLowerCase() !==
      normalizedProductId ||
    mutation.data.publicationStatus !==
      publicationStatus
  ) {
    throw invalidResponse(
      "No se ha podido verificar el estado de publicación.",
    );
  }

  return mutation;
}

export async function publishAdminProduct(
  productId: string,
): Promise<ProductMutationResult> {
  return updateProductPublication(
    productId,
    "active",
  );
}

export async function unpublishAdminProduct(
  productId: string,
): Promise<ProductMutationResult> {
  return updateProductPublication(
    productId,
    "draft",
  );
}

export async function archiveAdminProduct(
  productId: string,
): Promise<ProductMutationResult> {
  return updateProductPublication(
    productId,
    "archived",
  );
}

// ============================================================
// 13. PRODUCT COLLECTIONS
// ============================================================

export async function updateProductCollections(
  productId: string,
  collectionIds: string[],
): Promise<ProductMutationResult> {
  const normalizedProductId = validateProductId(productId);

  if (
    !Array.isArray(collectionIds) ||
    !collectionIds.every(isUuid)
  ) {
    throw invalidProduct(
      "Las colecciones seleccionadas no son válidas.",
    );
  }

  const normalizedCollectionIds = [
    ...new Set(
      collectionIds.map(
        (id) => id.toLowerCase(),
      ),
    ),
  ];

  const result = await adminRequest<unknown>(
    `/api/admin/products/${
      encodeURIComponent(
        normalizedProductId,
      )
    }/collections`,
    jsonRequest("PUT", {
      collectionIds: normalizedCollectionIds,
    }),
  );

  const mutation = parseProductMutation(result);

  if (
    mutation.data.id.toLowerCase() !==
      normalizedProductId
  ) {
    throw invalidResponse(
      "No se han podido verificar las colecciones del producto.",
    );
  }

  return mutation;
}
