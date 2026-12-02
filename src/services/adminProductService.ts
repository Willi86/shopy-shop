import type {
  Category,
  Collection,
  ProductPublicationStatus,
} from "../types/catalog";

// ============================================================
// TYPES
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
// CONFIGURATION
// ============================================================

const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  ""
).replace(/\/+$/, "");

const REQUEST_TIMEOUT_MS = 30000;

const UPLOAD_TIMEOUT_MS = 60000;

const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

// ============================================================
// ERROR HANDLING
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

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function getErrorMessage(status: number): string {
  switch (status) {
    case 400:
      return "Los datos proporcionados no son válidos.";

    case 401:
      return "Tu sesión ha caducado. Inicia sesión con GitHub.";

    case 403:
      return "No tienes permiso para realizar esta operación.";

    case 404:
      return "No se ha encontrado el recurso solicitado.";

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
// AUTHENTICATED API CLIENT
// ============================================================

async function adminRequest<T>(
  path: string,
  options: RequestInit = {},
  timeout = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const headers = new Headers(options.headers);

  headers.set("Accept", "application/json");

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
    } catch {
      if (response.ok) {
        throw new AdminProductError(
          "El servidor ha devuelto una respuesta no válida.",
          response.status,
          "INVALID_RESPONSE",
        );
      }
    }
  }

  if (!response.ok) {
    const message = isRecord(result) &&
        typeof result.error === "string"
      ? result.error
      : getErrorMessage(response.status);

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
// PRODUCT IMAGES
// ============================================================

function validateImage(file: File): void {
  if (file.type !== "image/jpeg") {
    throw new Error(
      "Selecciona una imagen en formato JPG o JPEG.",
    );
  }

  if (file.size === 0) {
    throw new Error(
      "La imagen seleccionada está vacía.",
    );
  }

  if (file.size > MAX_IMAGE_SIZE) {
    throw new Error(
      "La imagen no puede superar los 5 MB.",
    );
  }
}

export async function uploadProductImage(
  file: File,
): Promise<UploadedImage> {
  validateImage(file);

  const formData = new FormData();

  formData.append("file", file);

  const result = await adminRequest<UploadedImage>(
    "/api/product-images/upload",
    {
      method: "POST",
      body: formData,
    },
    UPLOAD_TIMEOUT_MS,
  );

  if (
    !result ||
    result.success !== true ||
    typeof result.path !== "string" ||
    typeof result.publicUrl !== "string"
  ) {
    throw new Error(
      "No se ha podido verificar la imagen subida.",
    );
  }

  const imageUrl = new URL(result.publicUrl);

  if (imageUrl.protocol !== "https:") {
    throw new Error(
      "La URL de la imagen no es segura.",
    );
  }

  return result;
}

// ============================================================
// ADMINISTRATOR CATALOG
// ============================================================

export async function getAdminCatalog(
  signal?: AbortSignal,
): Promise<AdminProductCatalog> {
  const [categories, collections] = await Promise.all([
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
    throw new Error(
      "No se ha podido cargar el catálogo.",
    );
  }

  return {
    categories: categories.data,
    collections: collections.data,
  };
}

// ============================================================
// PRODUCT QUERIES
// ============================================================

export async function getAdminProducts(
  options: ProductListOptions = {},
): Promise<ProductListResponse> {
  const params = new URLSearchParams({
    page: String(options.page ?? 1),

    limit: String(options.limit ?? 50),
  });

  if (options.publicationStatus) {
    params.set(
      "publicationStatus",
      options.publicationStatus,
    );
  }

  if (options.categoryId) {
    params.set(
      "categoryId",
      options.categoryId,
    );
  }

  const result = await adminRequest<ProductListResponse>(
    `/api/admin/products?${params}`,
    {
      signal: options.signal,
    },
  );

  if (
    !Array.isArray(result?.data) ||
    typeof result.pagination?.hasNextPage !== "boolean"
  ) {
    throw new Error(
      "No se ha podido verificar la lista de productos.",
    );
  }

  return result;
}

export async function getAdminProduct(
  productId: string,
  signal?: AbortSignal,
): Promise<AdminProduct> {
  const result = await adminRequest<DataResponse<AdminProduct>>(
    `/api/admin/products/${encodeURIComponent(productId)}`,
    { signal },
  );

  return result.data;
}

// ============================================================
// PRODUCT CREATION
// ============================================================

export async function createAdminProduct(
  product: ProductFormData,
  image?: File,
): Promise<ProductMutationResult> {
  const uploadedImage = image ? await uploadProductImage(image) : null;

  return adminRequest<ProductMutationResult>(
    "/api/admin/products",
    jsonRequest("POST", {
      name: product.name.trim(),

      description: product.description.trim(),

      price: product.price,

      stock: product.stock,

      categoryId: product.categoryId,

      articleNumber: product.articleNumber?.trim() || null,

      imageUrl: uploadedImage?.publicUrl ?? null,
    }),
  );
}

// ============================================================
// PRODUCT UPDATES
// ============================================================

export async function updateAdminProduct(
  productId: string,
  product: Partial<ProductFormData>,
  newImage?: File,
): Promise<ProductMutationResult> {
  const uploadedImage = newImage ? await uploadProductImage(newImage) : null;

  const payload = {
    ...product,

    ...(product.name !== undefined ? { name: product.name.trim() } : {}),

    ...(product.description !== undefined
      ? {
        description: product.description.trim(),
      }
      : {}),

    ...(product.articleNumber !== undefined
      ? {
        articleNumber: product.articleNumber?.trim() || null,
      }
      : {}),

    ...(uploadedImage ? { imageUrl: uploadedImage.publicUrl } : {}),
  };

  return adminRequest<ProductMutationResult>(
    `/api/admin/products/${encodeURIComponent(productId)}`,
    jsonRequest("PATCH", payload),
  );
}

// ============================================================
// PRODUCT PUBLICATION
// ============================================================

export async function updateProductPublication(
  productId: string,
  publicationStatus: ProductPublicationStatus,
): Promise<ProductMutationResult> {
  return adminRequest<ProductMutationResult>(
    `/api/admin/products/${encodeURIComponent(productId)}/publication`,
    jsonRequest("PATCH", {
      publicationStatus,
    }),
  );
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
// PRODUCT COLLECTIONS
// ============================================================

export async function updateProductCollections(
  productId: string,
  collectionIds: string[],
): Promise<ProductMutationResult> {
  return adminRequest<ProductMutationResult>(
    `/api/admin/products/${encodeURIComponent(productId)}/collections`,
    jsonRequest("PUT", {
      collectionIds: [...new Set(collectionIds)],
    }),
  );
}
