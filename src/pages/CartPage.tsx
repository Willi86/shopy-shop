import { Link } from "react-router";

import { useCart } from "../features/cart/useCart";

import {
  formatMoney,
  isMoney,
  toMinorUnits,
  MAX_MONEY_AMOUNT,
  STORE_CURRENCY,
  STORE_LOCALE,
} from "../lib/commerce";

import type { Currency } from "../lib/commerce";

// ============================================================
// SURURHOME
// Shopping cart page
// ============================================================

// ============================================================
// 1. CONFIGURATION
// ============================================================

const focusClass =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3A3531] focus-visible:ring-offset-2";

const extendedMoneyFormatter = new Intl.NumberFormat(STORE_LOCALE, {
  style: "currency",
  currency: STORE_CURRENCY,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// ============================================================
// 2. MONETARY HELPERS
// ============================================================

/*
 * Existing carts may exceed the monetary limit after
 * product prices have been updated.
 *
 * Customers must still be able to see their actual
 * subtotal and remove products.
 *
 * Checkout remains disabled until the amount is valid.
 */

function formatCartAmount(
  amount: number,
  currency: Currency = STORE_CURRENCY,
): string {
  if (isMoney(amount)) {
    return formatMoney(amount, currency);
  }

  if (
    currency === STORE_CURRENCY &&
    Number.isFinite(amount) &&
    amount > MAX_MONEY_AMOUNT
  ) {
    return extendedMoneyFormatter.format(amount);
  }

  return "Importe no disponible";
}

function calculateLineTotal(price: number, quantity: number): number {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    return Number.NaN;
  }

  const minorUnits = toMinorUnits(price) * quantity;

  if (!Number.isSafeInteger(minorUnits)) {
    return Number.NaN;
  }

  return minorUnits / 100;
}

// ============================================================
// 3. LOADING SKELETON
// ============================================================

function CartSkeleton() {
  return (
    <main
      aria-busy="true"
      aria-label="Cargando carrito"
      className="mx-auto max-w-7xl px-5 py-12 sm:px-6"
    >
      <div
        aria-hidden="true"
        className="animate-pulse motion-reduce:animate-none"
      >
        <div className="mb-3 h-4 w-32 rounded bg-slate-200" />

        <div className="mb-8 h-10 w-48 rounded bg-slate-200" />

        <div className="grid gap-8 lg:grid-cols-[1fr_360px]">
          <div className="space-y-4">
            {[0, 1].map((item) => (
              <div
                key={item}
                className="flex gap-5 rounded-3xl border border-slate-200 bg-white p-5"
              >
                <div className="size-28 shrink-0 rounded-2xl bg-slate-200" />

                <div className="flex-1 space-y-4 py-2">
                  <div className="h-3 w-24 rounded bg-slate-200" />

                  <div className="h-5 w-3/4 rounded bg-slate-200" />

                  <div className="h-4 w-20 rounded bg-slate-200" />

                  <div className="h-4 w-28 rounded bg-slate-100" />
                </div>
              </div>
            ))}
          </div>

          <div className="h-fit space-y-6 rounded-3xl border border-slate-200 bg-white p-6">
            <div className="h-6 w-40 rounded bg-slate-200" />

            <div className="h-4 w-full rounded bg-slate-100" />

            <div className="h-8 w-28 rounded bg-slate-200" />

            <div className="h-12 w-full rounded-2xl bg-slate-200" />
          </div>
        </div>
      </div>
    </main>
  );
}

// ============================================================
// 4. SHOPPING CART
// ============================================================

function CartPage() {
  const {
    items,
    totalItems,
    totalPrice,

    isHydrated,
    isSynchronizing,
    synchronizationError,

    increaseQuantity,
    decreaseQuantity,
    removeFromCart,
    canIncreaseQuantity,
  } = useCart();

  const hasSynchronizationError = synchronizationError !== null;

  const canModifyCart = isHydrated && !hasSynchronizationError;

  const isAmountValid = isMoney(totalPrice) && totalPrice > 0;

  const isAmountOverLimit = totalPrice > MAX_MONEY_AMOUNT;

  const canCheckout =
    isHydrated &&
    !isSynchronizing &&
    !hasSynchronizationError &&
    items.length > 0 &&
    isAmountValid;

  // ==========================================================
  // 5. INITIAL LOADING STATE
  // ==========================================================

  if (!isHydrated && !hasSynchronizationError) {
    return <CartSkeleton />;
  }

  // ==========================================================
  // 6. INITIALIZATION ERROR
  // ==========================================================

  if (!isHydrated && hasSynchronizationError) {
    return (
      <main className="mx-auto max-w-7xl px-5 py-16 sm:px-6">
        <div
          role="alert"
          className="mx-auto max-w-xl rounded-3xl border border-[#3A3531]/10 bg-[#FAF5F2] p-8 text-center sm:p-10"
        >
          <h1 className="text-2xl font-bold text-slate-950">
            No hemos podido cargar tu carrito
          </h1>

          <p className="mt-4 text-sm leading-7 text-slate-600">
            Ha ocurrido un problema al recuperar tus productos. Recarga la
            página para volver a intentarlo.
          </p>

          <button
            type="button"
            onClick={() => window.location.reload()}
            className={`mt-7 inline-flex min-h-12 items-center justify-center rounded-2xl bg-[#3A3531] px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#3A3531]/85 ${focusClass}`}
          >
            Volver a intentar
          </button>

          <div className="mt-5">
            <Link
              to="/products"
              className={`rounded text-sm text-slate-600 underline underline-offset-4 ${focusClass}`}
            >
              Seguir explorando
            </Link>
          </div>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 7. EMPTY CART
  // ==========================================================

  if (items.length === 0) {
    return (
      <main className="mx-auto max-w-7xl px-5 py-16 sm:px-6">
        <div className="mx-auto max-w-xl rounded-3xl border border-[#3A3531]/10 bg-white p-8 text-center shadow-sm sm:p-12">
          <div className="mx-auto flex size-20 items-center justify-center rounded-full bg-[#EED4BB]/40 text-[#3A3531]">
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
              <path d="M5 8h14l1 13H4L5 8Z" />

              <path d="M9 9V6a3 3 0 0 1 6 0v3" />
            </svg>
          </div>

          <h1 className="mt-6 text-3xl font-bold tracking-tight text-slate-950">
            Tu carrito está vacío
          </h1>

          <p className="mt-3 text-sm leading-7 text-slate-600">
            Descubre detalles especiales para tu hogar y regalos llenos de
            significado.
          </p>

          {hasSynchronizationError && (
            <div
              role="alert"
              className="mt-6 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700"
            >
              No hemos podido sincronizar tu carrito.
              <button
                type="button"
                onClick={() => window.location.reload()}
                className={`mt-3 block w-full rounded font-semibold underline underline-offset-4 ${focusClass}`}
              >
                Recargar página
              </button>
            </div>
          )}

          <Link
            to="/products"
            className={`mt-7 inline-flex min-h-12 items-center justify-center rounded-2xl bg-[#3A3531] px-6 py-3 font-semibold text-white transition-colors hover:bg-[#3A3531]/85 ${focusClass}`}
          >
            Explorar productos
          </Link>
        </div>
      </main>
    );
  }

  // ==========================================================
  // 8. SHOPPING CART CONTENT
  // ==========================================================

  return (
    <main className="mx-auto max-w-7xl px-5 py-10 sm:px-6 lg:py-12">
      {/* Breadcrumbs */}

      <nav
        aria-label="Ruta de navegación"
        className="mb-8 flex items-center gap-2 text-sm text-slate-500"
      >
        <Link to="/" className={`rounded hover:text-slate-950 ${focusClass}`}>
          Inicio
        </Link>

        <span aria-hidden="true">/</span>

        <Link
          to="/products"
          className={`rounded hover:text-slate-950 ${focusClass}`}
        >
          Productos
        </Link>

        <span aria-hidden="true">/</span>

        <span aria-current="page" className="text-slate-950">
          Carrito
        </span>
      </nav>

      {/* Page heading */}

      <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-slate-500">
            Tu selección
          </p>

          <h1 className="mt-2 text-4xl font-bold tracking-tight text-slate-950">
            Tu carrito
          </h1>

          <p className="mt-3 text-sm text-slate-500">
            {totalItems === 1 ? "1 artículo" : `${totalItems} artículos`}
          </p>
        </div>

        <Link
          to="/products"
          className={`rounded text-sm font-medium text-slate-600 underline underline-offset-4 hover:text-slate-950 ${focusClass}`}
        >
          Seguir comprando
        </Link>
      </div>

      {/* Synchronization error */}

      {hasSynchronizationError && (
        <div
          role="alert"
          className="mb-6 rounded-2xl border border-red-200 bg-red-50 p-5"
        >
          <p className="font-semibold text-red-800">
            No hemos podido sincronizar tu carrito
          </p>

          <p className="mt-2 text-sm leading-6 text-red-700">
            Recarga la página para recuperar tus productos antes de continuar
            con el pedido.
          </p>

          <button
            type="button"
            onClick={() => window.location.reload()}
            className={`mt-4 min-h-11 rounded-xl border border-red-200 bg-white px-4 py-2 text-sm font-semibold text-red-800 transition-colors hover:bg-red-100 ${focusClass}`}
          >
            Recargar página
          </button>
        </div>
      )}

      {/* Monetary limit warning */}

      {isAmountOverLimit && (
        <div
          role="alert"
          className="mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-5"
        >
          <p className="font-semibold text-amber-900">
            El importe del carrito supera el límite permitido
          </p>

          <p className="mt-2 text-sm leading-6 text-amber-800">
            Reduce la cantidad de productos para continuar con tu pedido.
          </p>
        </div>
      )}

      <div className="grid items-start gap-8 lg:grid-cols-[1fr_360px]">
        {/* ====================================================
            CART ITEMS
        ==================================================== */}

        <section aria-label="Productos de tu carrito" className="space-y-4">
          {items.map((item) => {
            const { product, quantity } = item;

            const canIncrease =
              canModifyCart && canIncreaseQuantity(product.id);

            const lineTotal = calculateLineTotal(product.price, quantity);

            const stockLabel =
              product.stock <= 0
                ? "Agotado"
                : product.stock === 1
                  ? "Última unidad"
                  : `${product.stock} unidades disponibles`;

            return (
              <article
                key={product.id}
                className="rounded-3xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5"
              >
                <div className="flex gap-4 sm:gap-5">
                  {/* Product image */}

                  <Link
                    to={`/products/${product.id}`}
                    aria-label={`Ver ${product.name}`}
                    className={`relative size-24 shrink-0 overflow-hidden rounded-2xl bg-[#FAF5F2] sm:size-28 ${focusClass}`}
                  >
                    {product.imageUrl ? (
                      <img
                        src={product.imageUrl}
                        alt={product.name}
                        loading="lazy"
                        decoding="async"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-[#3A3531]/40">
                        <svg
                          aria-hidden="true"
                          width="28"
                          height="28"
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
                      </div>
                    )}
                  </Link>

                  {/* Product information */}

                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-slate-500">
                      {product.category}
                    </p>

                    <Link
                      to={`/products/${product.id}`}
                      className={`inline-block rounded ${focusClass}`}
                    >
                      <h2 className="mt-1 text-base font-bold text-slate-950 transition-colors hover:text-slate-600 sm:text-lg">
                        {product.name}
                      </h2>
                    </Link>

                    <p className="mt-2 text-sm font-semibold text-slate-950 tabular-nums">
                      {formatMoney(product.price, product.currency)}

                      <span className="ml-1 text-xs font-normal text-slate-500">
                        / unidad
                      </span>
                    </p>

                    <p
                      className={`mt-2 text-xs ${
                        product.stock > 0
                          ? "text-slate-500"
                          : "font-semibold text-red-600"
                      }`}
                    >
                      {stockLabel}
                    </p>
                  </div>

                  {/* Desktop line total */}

                  <div className="hidden text-right sm:block">
                    <p className="text-xs text-slate-500">Importe</p>

                    <p className="mt-1 text-lg font-bold text-slate-950 tabular-nums">
                      {formatCartAmount(lineTotal, product.currency)}
                    </p>
                  </div>
                </div>

                {/* Quantity and removal controls */}

                <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-t border-slate-100 pt-4">
                  <div className="flex flex-wrap items-center gap-4">
                    <div
                      role="group"
                      aria-label={`Cantidad de ${product.name}`}
                      className="flex items-center rounded-xl border border-slate-200"
                    >
                      <button
                        type="button"
                        disabled={!canModifyCart}
                        onClick={() => decreaseQuantity(product.id)}
                        aria-label={`Reducir cantidad de ${product.name}`}
                        className={`flex size-11 items-center justify-center rounded-l-xl text-xl transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 ${focusClass}`}
                      >
                        −
                      </button>

                      <span
                        aria-live="polite"
                        className="min-w-10 text-center text-sm font-semibold tabular-nums"
                      >
                        {quantity}
                      </span>

                      <button
                        type="button"
                        disabled={!canIncrease}
                        onClick={() => increaseQuantity(product.id)}
                        aria-label={`Aumentar cantidad de ${product.name}`}
                        className={`flex size-11 items-center justify-center rounded-r-xl text-xl transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${focusClass}`}
                      >
                        +
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={!canModifyCart}
                      onClick={() => removeFromCart(product.id)}
                      aria-label={`Eliminar ${product.name} del carrito`}
                      className={`inline-flex min-h-11 items-center gap-2 rounded text-xs font-medium text-slate-500 transition-colors hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-40 ${focusClass}`}
                    >
                      <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M3 6h18" />

                        <path d="M8 6V3h8v3" />

                        <path d="m5 6 1 15h12l1-15" />

                        <path d="M10 10v7M14 10v7" />
                      </svg>
                      Eliminar
                    </button>
                  </div>

                  {/* Mobile line total */}

                  <p className="text-lg font-bold text-slate-950 tabular-nums sm:hidden">
                    {formatCartAmount(lineTotal, product.currency)}
                  </p>
                </div>

                {canModifyCart && quantity >= product.stock && (
                  <p className="mt-3 text-xs font-medium text-amber-700">
                    Has alcanzado la cantidad disponible.
                  </p>
                )}

                {canModifyCart && quantity < product.stock && !canIncrease && (
                  <p className="mt-3 text-xs font-medium text-amber-700">
                    No puedes aumentar el importe del carrito.
                  </p>
                )}
              </article>
            );
          })}
        </section>

        {/* ====================================================
            ORDER SUMMARY
        ==================================================== */}

        <aside
          aria-labelledby="order-summary-title"
          className="h-fit rounded-3xl border border-slate-200 bg-white p-6 shadow-sm lg:sticky lg:top-28"
        >
          <h2
            id="order-summary-title"
            className="text-xl font-bold text-slate-950"
          >
            Resumen del pedido
          </h2>

          <div className="mt-6 space-y-4">
            <div className="flex items-center justify-between gap-3 text-sm text-slate-600">
              <span>Artículos</span>

              <span className="font-medium text-slate-950 tabular-nums">
                {totalItems}
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 text-sm text-slate-600">
              <span>Subtotal</span>

              <span className="font-semibold text-slate-950 tabular-nums">
                {formatCartAmount(totalPrice)}
              </span>
            </div>

            <div className="flex items-start justify-between gap-3 text-sm text-slate-600">
              <span>Envío</span>

              <span className="max-w-40 text-right text-xs leading-5 text-slate-500">
                Se calcula al finalizar la compra
              </span>
            </div>
          </div>

          <div className="mt-6 flex items-center justify-between gap-3 border-t border-slate-200 pt-6">
            <span className="font-semibold text-slate-950">
              Subtotal del pedido
            </span>

            <span className="text-right text-2xl font-bold text-slate-950 tabular-nums">
              {formatCartAmount(totalPrice)}
            </span>
          </div>

          {/* Synchronization status */}

          <div
            role="status"
            aria-live="polite"
            className="mt-4 text-xs leading-5 text-slate-500"
          >
            {isSynchronizing
              ? "Guardando los cambios de tu carrito..."
              : "Los gastos de envío se mostrarán antes del pago."}
          </div>

          {/* Checkout action */}

          {canCheckout ? (
            <Link
              to="/checkout"
              className={`mt-6 flex min-h-13 w-full items-center justify-center gap-3 rounded-2xl bg-[#3A3531] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#3A3531]/85 ${focusClass}`}
            >
              Finalizar compra
              <svg
                aria-hidden="true"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5 12h14M12 5l7 7-7 7" />
              </svg>
            </Link>
          ) : (
            <button
              type="button"
              disabled
              aria-busy={isSynchronizing}
              className="mt-6 flex min-h-13 w-full cursor-not-allowed items-center justify-center gap-3 rounded-2xl bg-slate-200 px-5 py-3 text-sm font-semibold text-slate-500"
            >
              {isSynchronizing && (
                <span
                  aria-hidden="true"
                  className="size-4 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
                />
              )}

              {hasSynchronizationError
                ? "Carrito no disponible"
                : isSynchronizing
                  ? "Actualizando carrito..."
                  : "Revisa tu carrito"}
            </button>
          )}

          {/* Continue shopping */}

          <Link
            to="/products"
            className={`mt-3 flex min-h-11 w-full items-center justify-center rounded-2xl border border-slate-200 px-5 py-3 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-50 ${focusClass}`}
          >
            Seguir comprando
          </Link>

          {/* Payment information */}

          <div className="mt-6 flex items-center justify-center gap-2 border-t border-slate-100 pt-5 text-xs text-slate-500">
            <svg
              aria-hidden="true"
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="5" y="10" width="14" height="11" rx="2" />

              <path d="M8 10V7a4 4 0 0 1 8 0v3" />
            </svg>
            Pago seguro con Stripe
          </div>
        </aside>
      </div>
    </main>
  );
}

export default CartPage;
