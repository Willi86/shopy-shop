import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";

import { useToast } from "../components/ui/useToast";
import { useCart } from "../features/cart/useCart";
import { getProductById } from "../services/productService";
import type { Product } from "../types/product";

function ProductDetailsPage() {
  const { id } = useParams();

  const { addToCart, isHydrated, synchronizationError } = useCart();

  const { showToast } = useToast();

  const [product, setProduct] = useState<Product | null>(null);

  const [isLoading, setIsLoading] = useState(true);

  const [error, setError] = useState<string | null>(null);

  const isCartLoading = !isHydrated && !synchronizationError;

  const isCartUnavailable = synchronizationError !== null;

  const isAddToCartDisabled =
    !product || product.stock <= 0 || !isHydrated || isCartUnavailable;

  const buttonLabel =
    !product || product.stock <= 0
      ? "Slut i lager"
      : isCartUnavailable
        ? "Varukorg ej tillgänglig"
        : isCartLoading
          ? "Laddar varukorgen..."
          : "Lägg i varukorg";

  // ==========================================================
  // 1. LOAD PRODUCT
  // ==========================================================

  useEffect(() => {
    let cancelled = false;

    async function loadProduct() {
      if (!id) {
        setProduct(null);
        setError("Produkten kunde inte hittas.");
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
      } catch (error) {
        if (!cancelled) {
          setError(
            error instanceof Error
              ? error.message
              : "Produkten kunde inte laddas.",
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
  }, [id]);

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
        title: "Varukorgen är inte redo",
        description: "Vänta tills varukorgen har laddats och försök igen.",
        variant: "info",
      });

      return;
    }

    if (result === "out-of-stock") {
      showToast({
        title: "Produkten är slut i lager",
        description: `${product.name} kan inte läggas i varukorgen just nu.`,
        variant: "error",
      });

      return;
    }

    if (result === "max-stock") {
      showToast({
        title: "Max antal i varukorgen",
        description: `Du har redan lagt till maximalt tillgängligt antal av ${product.name}.`,
        variant: "info",
        action: {
          label: "Visa varukorg",
          to: "/cart",
        },
      });

      return;
    }

    if (result === "added") {
      showToast({
        title: "Tillagd i varukorgen",
        description: `${product.name} har lagts till.`,
        variant: "success",
        action: {
          label: "Visa varukorg",
          to: "/cart",
        },
      });
    }
  }

  // ==========================================================
  // 3. PRODUCT LOADING STATE
  // ==========================================================

  if (isLoading) {
    return (
      <main
        aria-busy="true"
        aria-label="Laddar produkt"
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
        <div className="mx-auto max-w-xl rounded-3xl border border-red-200 bg-red-50 p-8 text-center">
          <h1 className="text-2xl font-bold text-slate-950">
            Produkten kunde inte hittas
          </h1>

          <p className="mt-3 text-red-700">
            {error ?? "Produkten finns inte längre."}
          </p>

          <Link
            to="/products"
            className="mt-6 inline-flex rounded-xl bg-slate-950 px-5 py-3 font-semibold text-white transition-[background-color,transform] duration-150 hover:bg-slate-800 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
          >
            Tillbaka till produkter
          </Link>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 5. PRODUCT DETAILS
  // ==========================================================

  return (
    <main className="mx-auto max-w-7xl px-6 py-10 lg:py-16">
      <nav
        aria-label="Brödsmulor"
        className="mb-8 flex items-center gap-2 text-sm text-slate-500"
      >
        <Link
          to="/"
          className="rounded transition-colors hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
        >
          Hem
        </Link>

        <span aria-hidden="true">/</span>

        <Link
          to="/products"
          className="rounded transition-colors hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
        >
          Produkter
        </Link>

        <span aria-hidden="true">/</span>

        <span aria-current="page" className="truncate text-slate-950">
          {product.name}
        </span>
      </nav>

      <div className="grid items-start gap-10 lg:grid-cols-2 lg:gap-16">
        <section className="overflow-hidden rounded-4xl border border-slate-200 bg-white shadow-sm">
          <img
            src={product.imageUrl}
            alt={product.name}
            loading="eager"
            decoding="async"
            fetchPriority="high"
            className="block h-auto w-full"
          />
        </section>

        <section className="lg:sticky lg:top-28">
          <span className="inline-flex rounded-full bg-slate-100 px-3 py-1.5 text-sm font-semibold text-slate-600">
            {product.category}
          </span>

          <h1 className="mt-5 text-4xl font-bold tracking-[-0.03em] text-slate-950 sm:text-5xl">
            {product.name}
          </h1>

          <p className="mt-5 text-3xl font-bold tracking-tight text-slate-950">
            {product.price.toLocaleString("sv-SE")} kr
          </p>

          <p className="mt-6 max-w-xl text-base leading-8 text-slate-600">
            {product.description}
          </p>

          <div className="mt-8 border-y border-slate-200 py-5">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-slate-500">
                Lagerstatus
              </span>

              <span
                className={
                  product.stock > 0
                    ? "text-sm font-semibold text-emerald-700"
                    : "text-sm font-semibold text-red-600"
                }
              >
                {product.stock > 0
                  ? `${product.stock} i lager`
                  : "Slut i lager"}
              </span>
            </div>
          </div>

          <button
            type="button"
            disabled={isAddToCartDisabled}
            aria-busy={isCartLoading}
            onClick={handleAddToCart}
            className="mt-8 inline-flex min-h-14 w-full items-center justify-center gap-3 rounded-2xl bg-slate-950 px-6 py-4 text-base font-semibold text-white shadow-sm transition-[background-color,transform,box-shadow] duration-150 hover:bg-slate-800 hover:shadow-md active:scale-[0.98] active:bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:shadow-none disabled:active:scale-100 sm:w-auto"
          >
            {isCartLoading && product.stock > 0 && (
              <span
                aria-hidden="true"
                className="size-5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
              />
            )}

            {buttonLabel}
          </button>

          {isCartUnavailable && (
            <div
              role="alert"
              className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4"
            >
              <p className="text-sm font-semibold text-red-800">
                Varukorgen kunde inte synkroniseras
              </p>

              <p className="mt-1 text-sm leading-6 text-red-700">
                {synchronizationError}
              </p>

              <button
                type="button"
                onClick={() => window.location.reload()}
                className="mt-3 rounded-lg border border-red-200 bg-white px-4 py-2 text-sm font-semibold text-red-800 transition-colors hover:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700 focus-visible:ring-offset-2"
              >
                Ladda om sidan
              </button>
            </div>
          )}

          <div className="mt-8 grid gap-4 border-t border-slate-200 pt-8 sm:grid-cols-3">
            <div>
              <p className="text-sm font-bold text-slate-950">3D-printad</p>

              <p className="mt-1 text-sm text-slate-500">
                Tillverkad lager för lager
              </p>
            </div>

            <div>
              <p className="text-sm font-bold text-slate-950">Små serier</p>

              <p className="mt-1 text-sm text-slate-500">
                Producerad med omsorg
              </p>
            </div>

            <div>
              <p className="text-sm font-bold text-slate-950">Unik design</p>

              <p className="mt-1 text-sm text-slate-500">SururHome</p>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}

export default ProductDetailsPage;
