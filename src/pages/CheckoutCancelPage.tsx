import { Link, useSearchParams } from "react-router";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================
// 2. VALIDATE ORDER REFERENCE
// ============================================================

function getOrderReference(searchParams: URLSearchParams): string | null {
  const orderIds = searchParams.getAll("order_id");

  if (orderIds.length !== 1) {
    return null;
  }

  const orderId = orderIds[0];

  if (!orderId || !UUID_PATTERN.test(orderId)) {
    return null;
  }

  return orderId.toLowerCase();
}

// ============================================================
// 3. CHECKOUT CANCELLATION PAGE
// ============================================================

function CheckoutCancelPage() {
  const [searchParams] = useSearchParams();

  const orderId = getOrderReference(searchParams);

  return (
    <main className="min-h-[70vh] bg-[#FAF5F2] px-4 py-12 sm:px-6 sm:py-20">
      <section
        aria-labelledby="checkout-cancel-title"
        className="mx-auto w-full max-w-xl"
      >
        <div className="rounded-3xl border border-[#E8DDD6] bg-white/80 px-6 py-10 text-center shadow-[0_8px_40px_rgba(58,53,49,0.04)] sm:px-12 sm:py-14">
          {/* Brand */}

          <p className="text-xs font-medium tracking-[0.3em] text-[#756B65]">
            SURURHOME
          </p>

          {/* Payment interruption icon */}

          <div
            aria-hidden="true"
            className="mx-auto mt-8 flex size-20 items-center justify-center rounded-full bg-[#E8DDD6] text-[#756B65]"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-10"
            >
              <circle cx="12" cy="12" r="9" />

              <path d="M10 8v8" />

              <path d="M14 8v8" />
            </svg>
          </div>

          {/* Main message */}

          <h1
            id="checkout-cancel-title"
            className="mt-7 text-3xl font-medium tracking-tight text-[#3A3531] sm:text-4xl"
          >
            Has salido del pago
          </h1>

          <p className="mx-auto mt-4 max-w-sm text-sm leading-7 text-[#756B65] sm:text-base">
            Has vuelto de la página de pago. Todavía puedes continuar con tu
            compra.
          </p>

          <p className="mx-auto mt-3 max-w-sm text-sm leading-7 text-[#756B65]">
            Si ya has realizado el pago, comprueba tu correo electrónico o
            contacta con nosotros antes de volver a pagar.
          </p>

          {/* Order reference */}

          {orderId && (
            <div className="mt-8 rounded-2xl border border-[#E8DDD6] bg-[#FAF5F2]/60 p-5 text-left sm:p-6">
              <dl>
                <dt className="text-xs font-medium uppercase tracking-wider text-[#756B65]">
                  Referencia del pedido
                </dt>

                <dd className="mt-2 break-all text-sm font-medium leading-6 text-[#3A3531]">
                  {orderId}
                </dd>
              </dl>
            </div>
          )}

          {/* Customer actions */}

          <div className="mt-8 flex flex-col gap-3">
            <Link
              to="/checkout"
              className="flex min-h-13 w-full items-center justify-center gap-3 rounded-xl bg-[#3A3531] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#514943] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
            >
              Continuar con mi compra
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-4"
              >
                <path d="M5 12h14" />

                <path d="m12 5 7 7-7 7" />
              </svg>
            </Link>

            <Link
              to="/cart"
              className="flex min-h-13 w-full items-center justify-center rounded-xl border border-[#D8CCC4] bg-white px-6 py-3.5 text-sm font-medium text-[#3A3531] transition-colors hover:bg-[#FAF5F2] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
            >
              Volver al carrito
            </Link>

            <Link
              to="/products"
              className="mt-2 rounded-sm py-2 text-sm text-[#756B65] transition-colors hover:text-[#3A3531] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
            >
              Seguir comprando
            </Link>
          </div>

          {/* Customer support */}

          <div className="mt-8 border-t border-[#E8DDD6] pt-6">
            <p className="text-sm leading-6 text-[#756B65]">
              Estamos aquí para ayudarte.
            </p>

            <Link
              to="/contact"
              className="mt-2 inline-block rounded-sm text-sm font-medium text-[#3A3531] underline decoration-[#CDB5B1] underline-offset-4 transition-colors hover:text-[#756B65] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#3A3531]"
            >
              Contactar con atención al cliente
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}

export default CheckoutCancelPage;
