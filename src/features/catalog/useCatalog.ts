import { useContext } from "react";

import { CatalogContext } from "./catalogContext";

import type { UseCatalogResult } from "./useCatalogData";

// ============================================================
// SURURHOME
// Shared catalog consumer hook
// ============================================================

export function useCatalog(): UseCatalogResult {
  const context = useContext(CatalogContext);

  if (context === null) {
    throw new Error(
      "useCatalog must be used within a CatalogProvider.",
    );
  }

  return context;
}
