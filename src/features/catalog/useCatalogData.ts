import { useCallback, useEffect, useState } from "react";

import {
  CatalogServiceError,
  getPublicCatalog,
} from "../../services/catalogService";

import type { Category, Collection, PublicCatalog } from "../../types/catalog";

// ============================================================
// SURURHOME
// Public catalog hook
// ============================================================

interface CatalogState {
  data: PublicCatalog | null;
  isLoading: boolean;
  error: string | null;
}

export interface UseCatalogResult {
  categories: Category[];
  collections: Collection[];
  featuredCollections: Collection[];

  isLoading: boolean;
  isRefreshing: boolean;
  isEmpty: boolean;

  error: string | null;

  refresh: () => void;
}

const EMPTY_CATEGORIES: Category[] = [];
const EMPTY_COLLECTIONS: Collection[] = [];

// ============================================================
// ERROR HANDLING
// ============================================================

function getCatalogErrorMessage(error: unknown): string {
  if (error instanceof CatalogServiceError) {
    return error.message;
  }

  return "No hemos podido cargar el catálogo. Inténtalo de nuevo.";
}

// ============================================================
// PUBLIC CATALOG HOOK
// ============================================================

export function useCatalogData(): UseCatalogResult {
  const [state, setState] = useState<CatalogState>({
    data: null,
    isLoading: true,
    error: null,
  });

  const [requestVersion, setRequestVersion] = useState(0);

  const refresh = useCallback(() => {
    setRequestVersion((previous) => previous + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    async function loadCatalog(): Promise<void> {
      setState((previous) => ({
        ...previous,
        isLoading: true,
        error: null,
      }));

      try {
        const catalog = await getPublicCatalog(
          controller.signal,
        );

        if (controller.signal.aborted) {
          return;
        }

        setState({
          data: catalog,
          isLoading: false,
          error: null,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          return;
        }

        setState((previous) => ({
          ...previous,
          isLoading: false,
          error: getCatalogErrorMessage(error),
        }));
      }
    }

    void loadCatalog();

    return () => {
      controller.abort();
    };
  }, [requestVersion]);

  const categories = state.data?.categories ?? EMPTY_CATEGORIES;

  const collections = state.data?.collections ?? EMPTY_COLLECTIONS;

  const featuredCollections = collections.filter(
    (collection) => collection.isFeatured,
  );

  const isEmpty = state.data !== null &&
    categories.length === 0 &&
    collections.length === 0;

  return {
    categories,
    collections,
    featuredCollections,

    isLoading: state.isLoading && state.data === null,

    isRefreshing: state.isLoading && state.data !== null,

    isEmpty,

    error: state.error,

    refresh,
  };
}
