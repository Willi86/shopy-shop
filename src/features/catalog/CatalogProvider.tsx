import type { ReactNode } from "react";

import { CatalogContext } from "./catalogContext";
import { useCatalogData } from "./useCatalogData";

// ============================================================
// SURURHOME
// Shared catalog provider
// ============================================================

interface CatalogProviderProps {
  children: ReactNode;
}

export function CatalogProvider({ children }: CatalogProviderProps) {
  const catalog = useCatalogData();

  return (
    <CatalogContext.Provider value={catalog}>
      {children}
    </CatalogContext.Provider>
  );
}
