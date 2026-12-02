export type SupplierImportFormat = "csv" | "xml";

export type SupplierImportError = {
  row: number;
  articleNumber: string | null;
  reason: string;
};

export type SupplierImportResult = {
  message: string;
  format: SupplierImportFormat;
  industry: string;
  received: number;
  created: number;
  updated: number;
  imported: number;
  skipped: number;
  errors: SupplierImportError[];
};

const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  ""
).replace(/\/+$/, "");

const REQUEST_TIMEOUT_MS = 45000;

// ============================================================
// RESPONSE VALIDATION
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

function isNonNegativeInteger(
  value: unknown,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isSupplierImportError(
  value: unknown,
): value is SupplierImportError {
  if (!isRecord(value)) {
    return false;
  }

  return (
    isNonNegativeInteger(value.row) &&
    (
      value.articleNumber === null ||
      typeof value.articleNumber === "string"
    ) &&
    typeof value.reason === "string"
  );
}

function isSupplierImportResult(
  value: unknown,
): value is SupplierImportResult {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.message === "string" &&
    (
      value.format === "csv" ||
      value.format === "xml"
    ) &&
    typeof value.industry === "string" &&
    isNonNegativeInteger(value.received) &&
    isNonNegativeInteger(value.created) &&
    isNonNegativeInteger(value.updated) &&
    isNonNegativeInteger(value.imported) &&
    isNonNegativeInteger(value.skipped) &&
    Array.isArray(value.errors) &&
    value.errors.every(isSupplierImportError)
  );
}

// ============================================================
// ERROR HANDLING
// ============================================================

function getImportErrorMessage(
  status: number,
): string {
  switch (status) {
    case 400:
      return "La solicitud de importación no es válida.";

    case 401:
      return "Inicia sesión con GitHub para continuar.";

    case 403:
      return "No tienes permiso para realizar esta importación.";

    case 409:
      return "La importación no se puede completar en el estado actual.";

    case 413:
      return "Los datos de importación superan el tamaño permitido.";

    case 429:
      return "Demasiadas solicitudes. Inténtalo más tarde.";

    case 502:
    case 503:
    case 504:
      return "El servicio de importación no está disponible en este momento.";

    default:
      return "No se ha podido completar la importación.";
  }
}

// ============================================================
// SUPPLIER IMPORT
// ============================================================

/**
 * Imports supplier products through the protected Express API.
 *
 * Administrator authentication is handled exclusively through
 * the server-managed GitHub session cookie.
 */
export async function importSupplierProducts(
  format: SupplierImportFormat,
): Promise<SupplierImportResult> {
  if (format !== "csv" && format !== "xml") {
    throw new Error(
      "El formato de importación no es válido.",
    );
  }

  let response: Response;

  try {
    response = await fetch(
      `${API_BASE_URL}/api/supplier/import/${format}`,
      {
        method: "POST",

        credentials: "include",

        cache: "no-store",

        headers: {
          Accept: "application/json",
        },

        signal: AbortSignal.timeout(
          REQUEST_TIMEOUT_MS,
        ),
      },
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (
        error.name === "TimeoutError" ||
        error.name === "AbortError"
      )
    ) {
      throw new Error(
        "La importación está tardando más de lo esperado. Comprueba los productos antes de volver a intentarlo.",
        { cause: error },
      );
    }

    throw new Error(
      "No se ha podido conectar con el servicio de importación.",
      { cause: error },
    );
  }

  if (!response.ok) {
    throw new Error(
      getImportErrorMessage(response.status),
    );
  }

  let result: unknown;

  try {
    result = await response.json();
  } catch (error) {
    throw new Error(
      "El servidor ha devuelto una respuesta no válida.",
      { cause: error },
    );
  }

  if (
    !isSupplierImportResult(result) ||
    result.format !== format
  ) {
    throw new Error(
      "No se ha podido verificar el resultado de la importación.",
    );
  }

  return result;
}
