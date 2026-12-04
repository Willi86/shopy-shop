import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";

import { useToast } from "../components/ui/useToast";
import { useCart } from "../features/cart/useCart";
import { formatMoney } from "../lib/commerce";
import { getProductById } from "../services/productService";
import type { Product } from "../types/product";

// ============================================================
// SURURHOME
// Product details page
// ============================================================

function ProductDetailsPage() {
  const { id } = useParams();

  const { addToCart, isHydrated, synchronizationError } = useCart();

  const { showToast } = useToast();

  const [product, setProduct] = useState<Product | null>(null);

  const [isLoading, setIsLoading] = useState(true);

  const [error, setError] = useState<string | null>(null);

  const [retryVersion, setRetryVersion] = useState(0);

  const isCartLoading = !isHydrated && !synchronizationError;

  const isCartUnavailable = synchronizationError !== null;

  const isOutOfStock = !product || product.stock <= 0;

  const isAddToCartDisabled = isOutOfStock || !isHydrated || isCartUnavailable;

  const buttonLabel = isOutOfStock
    ? "Agotado"
    : isCartUnavailable
      ? "Carrito no disponible"
      : isCartLoading
        ? "Cargando carrito..."
        : "Añadir al carrito";

  // ==========================================================
  // 1. LOAD PRODUCT
  // ==========================================================

  useEffect(() => {
    let cancelled = false;

    async function loadProduct() {
      if (!id) {
        setProduct(null);
        setError("No hemos encontrado este producto.");
        setIsLoading(false);
        return;
      }

      setIsLoading(true);
      setError(null);
      setProduct(null);

      try {
        const data = await getProductById(id);

        if (!cancelled) {
          setProduct(data);
        }
      } catch {
        if (!cancelled) {
          setError(
            "No hemos podido cargar este producto. Puede que ya no esté disponible.",
          );
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    void loadProduct();

    return () => {
      cancelled = true;
    };
  }, [id, retryVersion]);

  // ==========================================================
  // 2. ADD PRODUCT TO CART
  // ==========================================================

  function handleAddToCart() {
    if (!product || isAddToCartDisabled) {
      return;
    }

    const result = addToCart(product);

    if (result === "not-ready") {
      showToast({
        title: "El carrito aún no está disponible",
        description: "Espera unos segundos e inténtalo de nuevo.",
        variant: "info",
      });

      return;
    }

    if (result === "out-of-stock") {
      showToast({
        title: "Producto agotado",
        description: `${product.name} no está disponible en este momento.`,
        variant: "error",
      });

      return;
    }

    if (result === "max-stock") {
      showToast({
        title: "Cantidad máxima alcanzada",
        description: `Ya tienes en tu carrito todas las unidades disponibles de ${product.name}.`,
        variant: "info",
        action: {
          label: "Ver carrito",
          to: "/cart",
        },
      });

      return;
    }

    if (result === "added") {
      showToast({
        title: "Añadido al carrito",
        description: `${product.name} se ha añadido a tu carrito.`,
        variant: "success",
        action: {
          label: "Ver carrito",
          to: "/cart",
        },
      });
    }
  }

  // ==========================================================
  // 3. PRODUCT LOADING STATE
  // ==========================================================

  if (
    isLoading ||
    (product !== null && product.id.toLowerCase() !== id?.toLowerCase())
  ) {
    return (
      <main
        aria-busy="true"
        aria-label="Cargando producto"
        className="mx-auto max-w-7xl px-6 py-12"
      >
        <div
          aria-hidden="true"
          className="grid animate-pulse gap-10 motion-reduce:animate-none lg:grid-cols-2"
        >
          <div className="aspect-4/3 rounded-4xl bg-slate-200" />

          <div className="space-y-5 py-4">
            <div className="h-4 w-32 rounded bg-slate-200" />
            <div className="h-10 w-3/4 rounded bg-slate-200" />
            <div className="h-6 w-32 rounded bg-slate-200" />
            <div className="h-24 w-full rounded bg-slate-100" />
            <div className="h-12 w-44 rounded-xl bg-slate-200" />
          </div>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 4. PRODUCT ERROR STATE
  // ==========================================================

  if (error || !product) {
    return (
      <main className="mx-auto max-w-7xl px-6 py-16">
        <div
          role="alert"
          className="mx-auto max-w-xl rounded-3xl border border-[#3A3531]/10 bg-[#FAF5F2] p-8 text-center"
        >
          <h1 className="text-2xl font-bold text-slate-950">
            Producto no disponible
          </h1>

          <p className="mt-3 text-sm leading-6 text-slate-600">
            {error ?? "Este producto ya no está disponible."}
          </p>

          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <button
              type="button"
              onClick={() => setRetryVersion((previous) => previous + 1)}
              className="inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-950 transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
            >
              Volver a intentar
            </button>

            <Link
              to="/products"
              className="inline-flex min-h-11 items-center justify-center rounded-xl bg-slate-950 px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
            >
              Ver productos
            </Link>
          </div>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 5. PRODUCT PRICE AND AVAILABILITY
  // ==========================================================

  const formattedPrice = formatMoney(product.price, product.currency);

  const stockLabel =
    product.stock <= 0
      ? "Agotado"
      : product.stock === 1
        ? "Última unidad"
        : `${product.stock} unidades disponibles`;

  // ==========================================================
  // 6. PRODUCT DETAILS
  // ==========================================================

  return (
    <main className="mx-auto max-w-7xl px-6 py-10 lg:py-16">
      {/* Breadcrumb navigation */}

      <nav
        aria-label="Ruta de navegación"
        className="mb-8 flex items-center gap-2 text-sm text-slate-500"
      >
        <Link
          to="/"
          className="rounded transition-colors hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
        >
          Inicio
        </Link>

        <span aria-hidden="true">/</span>

        <Link
          to="/products"
          className="rounded transition-colors hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
        >
          Productos
        </Link>

        <span aria-hidden="true">/</span>

        <span aria-current="page" className="truncate text-slate-950">
          {product.name}
        </span>
      </nav>

      <div className="grid items-start gap-10 lg:grid-cols-2 lg:gap-16">
        {/* Product image */}

        <section
          aria-label="Imagen del producto"
          className="overflow-hidden rounded-4xl border border-slate-200 bg-white shadow-sm"
        >
          {product.imageUrl ? (
            <img
              src={product.imageUrl}
              alt={product.name}
              loading="eager"
              decoding="async"
              fetchPriority="high"
              className="block h-auto w-full"
            />
          ) : (
            <div className="flex aspect-4/3 flex-col items-center justify-center gap-4 bg-[#FAF5F2] text-[#3A3531]/50">
              <svg
                aria-hidden="true"
                width="48"
                height="48"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="3" width="18" height="18" rx="3" />

                <circle cx="8.5" cy="8.5" r="1.5" />

                <path d="m21 15-5-5L5 21" />
              </svg>

              <span className="text-sm">Imagen no disponible</span>
            </div>
          )}
        </section>

        {/* Product information */}

        <section
          aria-labelledby="product-title"
          className="lg:sticky lg:top-28"
        >
          <span className="inline-flex rounded-full bg-slate-100 px-3 py-1.5 text-sm font-semibold text-slate-600">
            {product.category}
          </span>

          <h1
            id="product-title"
            className="mt-5 text-4xl font-bold tracking-[-0.03em] text-slate-950 sm:text-5xl"
          >
            {product.name}
          </h1>

          {/* Currency-aware product price */}

          <p className="mt-5 text-3xl font-bold tracking-tight text-slate-950 tabular-nums">
            {formattedPrice}
          </p>

          <p className="mt-6 max-w-xl whitespace-pre-line text-base leading-8 text-slate-600">
            {product.description}
          </p>

          {/* Product availability */}

          <div className="mt-8 border-y border-slate-200 py-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm font-medium text-slate-500">
                Disponibilidad
              </span>

              <span
                className={
                  isOutOfStock
                    ? "text-sm font-semibold text-red-600"
                    : "text-sm font-semibold text-emerald-700"
                }
              >
                {stockLabel}
              </span>
            </div>
          </div>

          {/* Add to cart */}

          <button
            type="button"
            disabled={isAddToCartDisabled}
            aria-busy={isCartLoading && !isOutOfStock}
            aria-label={
              isAddToCartDisabled
                ? buttonLabel
                : `Añadir ${product.name} al carrito`
            }
            onClick={handleAddToCart}
            className="mt-8 inline-flex min-h-14 w-full items-center justify-center gap-3 rounded-2xl bg-slate-950 px-6 py-4 text-base font-semibold text-white shadow-sm transition-[background-color,transform,box-shadow] duration-150 hover:bg-slate-800 hover:shadow-md active:scale-[0.98] active:bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:shadow-none disabled:active:scale-100 sm:w-auto"
          >
            {isCartLoading && !isOutOfStock && (
              <span
                aria-hidden="true"
                className="size-5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
              />
            )}

            {buttonLabel}
          </button>

          {/* Cart synchronization error */}

          {isCartUnavailable && (
            <div
              role="alert"
              className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4"
            >
              <p className="text-sm font-semibold text-red-800">
                No hemos podido sincronizar tu carrito
              </p>

              <p className="mt-1 text-sm leading-6 text-red-700">
                Recarga la página para recuperar tu carrito e inténtalo de
                nuevo.
              </p>

              <button
                type="button"
                onClick={() => window.location.reload()}
                className="mt-3 min-h-11 rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-semibold text-red-800 transition-colors hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700 focus-visible:ring-offset-2"
              >
                Recargar página
              </button>
            </div>
          )}

          {/* Brand information */}

          <div className="mt-8 grid gap-4 border-t border-slate-200 pt-8 sm:grid-cols-3">
            <div>
              <p className="text-sm font-bold text-slate-950">Hogar</p>

              <p className="mt-1 text-sm text-slate-500">
                Detalles para tu espacio
              </p>
            </div>

            <div>
              <p className="text-sm font-bold text-slate-950">Amor</p>

              <p className="mt-1 text-sm text-slate-500">
                Regalos con significado
              </p>
            </div>

            <div>
              <p className="text-sm font-bold text-slate-950">SururHome</p>

              <p className="mt-1 text-sm text-slate-500">
                Inspiración para cada día
              </p>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}

export default ProductDetailsPage;
