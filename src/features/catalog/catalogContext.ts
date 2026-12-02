import { createContext } from "react";

import type { UseCatalogResult } from "./useCatalogData";

// ============================================================
// SURURHOME
// Shared catalog context
// ============================================================

export const CatalogContext = createContext<UseCatalogResult | null>(null);
