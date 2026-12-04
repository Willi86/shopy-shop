import { Link } from "react-router";

import { useToast } from "../../../components/ui/useToast";
import { formatMoney } from "../../../lib/commerce";
import { useCart } from "../../cart/useCart";
import type { Product } from "../../../types/product";

// ============================================================
// SURURHOME
// Product card
// ============================================================

type ProductCardProps = {
  product: Product;
  priority?: boolean;
};

function ProductCard({ product, priority = false }: ProductCardProps) {
  const { addToCart, isHydrated, synchronizationError } = useCart();

  const { showToast } = useToast();

  const isCartLoading = !isHydrated && !synchronizationError;

  const isCartUnavailable = synchronizationError !== null;

  const isOutOfStock = product.stock <= 0;

  const isAddToCartDisabled = isOutOfStock || !isHydrated || isCartUnavailable;

  const formattedPrice = formatMoney(product.price, product.currency);

  const buttonLabel = isOutOfStock
    ? "Agotado"
    : isCartUnavailable
      ? "Carrito no disponible"
      : isCartLoading
        ? "Cargando..."
        : "Añadir al carrito";

  // ==========================================================
  // ADD TO CART
  // ==========================================================

  function handleAddToCart() {
    if (isAddToCartDisabled) {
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
  // PRODUCT CARD
  // ==========================================================

  return (
    <article className="flex h-full flex-col overflow-hidden rounded-[1.75rem] border border-slate-200 bg-white shadow-sm transition-[border-color,box-shadow] duration-200 hover:border-slate-300 hover:shadow-lg">
      {/* Product image */}

      <Link
        to={`/products/${product.id}`}
        aria-label={`Ver ${product.name}`}
        className="relative block min-h-65 overflow-hidden bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-slate-950 sm:min-h-75"
      >
        {product.imageUrl ? (
          <img
            src={product.imageUrl}
            alt={product.name}
            loading={priority ? "eager" : "lazy"}
            decoding="async"
            fetchPriority={priority ? "high" : "auto"}
            className="absolute inset-0 h-full w-full object-cover"
          />
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#FAF5F2] text-[#3A3531]/50">
            <svg
              aria-hidden="true"
              width="36"
              height="36"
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

            <span className="text-xs">Imagen no disponible</span>
          </div>
        )}

        <span className="absolute left-4 top-4 rounded-full border border-white/50 bg-white/90 px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm backdrop-blur">
          {product.category}
        </span>
      </Link>

      {/* Product information */}

      <div className="flex flex-1 flex-col p-5">
        <div className="flex-1">
          <Link
            to={`/products/${product.id}`}
            className="group/title rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2"
          >
            <h2 className="text-lg font-bold tracking-tight text-slate-950 transition-colors group-hover/title:text-slate-600">
              {product.name}
            </h2>
          </Link>

          <p className="mt-2 line-clamp-2 text-sm leading-6 text-slate-600">
            {product.description}
          </p>
        </div>

        {/* Price, availability and cart action */}

        <div className="mt-6 flex flex-wrap items-end justify-between gap-4 border-t border-slate-100 pt-5">
          <div>
            <p
              className={
                isOutOfStock
                  ? "text-xs font-semibold text-red-600"
                  : "text-xs font-medium text-slate-500"
              }
            >
              {isOutOfStock
                ? "Agotado"
                : product.stock === 1
                  ? "Última unidad"
                  : `${product.stock} unidades disponibles`}
            </p>

            <p className="mt-1 text-xl font-bold tracking-tight text-slate-950 tabular-nums">
              {formattedPrice}
            </p>
          </div>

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
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-slate-950 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-[background-color,transform,box-shadow] duration-150 hover:bg-slate-800 hover:shadow-md active:scale-[0.97] active:bg-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-950 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:shadow-none disabled:active:scale-100"
          >
            {isCartLoading && !isOutOfStock && (
              <span
                aria-hidden="true"
                className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
              />
            )}

            {buttonLabel}
          </button>
        </div>

        {/* Cart synchronization error */}

        {isCartUnavailable && (
          <p role="alert" className="mt-3 text-xs leading-5 text-red-700">
            Recarga la página para recuperar tu carrito.
          </p>
        )}
      </div>
    </article>
  );
}

export default ProductCard;
