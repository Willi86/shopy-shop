import { useState } from "react";

import { Link, NavLink, useLocation, useNavigate } from "react-router";

import { useAuth } from "../../features/auth/useAuth";
import { useCart } from "../../features/cart/useCart";
import { useCatalog } from "../../features/catalog/useCatalog";

// ============================================================
// SURURHOME
// Storefront navigation
// ============================================================

const navigation = [
  {
    label: "Inicio",
    to: "/",
  },
  {
    label: "Todos los productos",
    to: "/products",
  },
  {
    label: "Contacto",
    to: "/contact",
  },
];

const focusClass =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3A3531] focus-visible:ring-offset-2";

// ============================================================
// HEADER
// ============================================================

function Header() {
  const navigate = useNavigate();
  const location = useLocation();

  const { totalItems } = useCart();

  const { categories, collections, isLoading: isCatalogLoading } = useCatalog();

  const {
    customer,
    githubAdmin,
    isAdmin,
    isCustomer,
    isLoading,
    isLoggedIn,
    signOut,
    signOutCustomer,
  } = useAuth();

  const accountPath = isCustomer
    ? "/my-account"
    : isAdmin
      ? "/admin"
      : "/login";

  const accountLabel = isCustomer
    ? "Mi cuenta"
    : isAdmin
      ? "Administración"
      : "Iniciar sesión";

  const accountName =
    customer?.name.trim() ||
    customer?.email ||
    githubAdmin?.login ||
    accountLabel;

  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  const [isSigningOut, setIsSigningOut] = useState(false);

  const [signOutError, setSignOutError] = useState<string | null>(null);

  const searchParams = new URLSearchParams(location.search);

  const selectedCategory =
    location.pathname === "/products" ? searchParams.get("category") : null;

  const selectedCollection =
    location.pathname === "/products" ? searchParams.get("collection") : null;

  function closeMobileMenu() {
    setIsMobileMenuOpen(false);
  }

  function isNavigationActive(to: string): boolean {
    if (to === "/products") {
      return (
        location.pathname === "/products" &&
        selectedCategory === null &&
        selectedCollection === null
      );
    }

    return location.pathname === to;
  }

  async function handleSignOut() {
    if (isSigningOut) {
      return;
    }

    setIsSigningOut(true);
    setSignOutError(null);

    try {
      if (isCustomer) {
        await signOutCustomer();
      } else {
        await signOut();
      }

      closeMobileMenu();
      navigate("/", { replace: true });
    } catch {
      setSignOutError("No hemos podido cerrar tu sesión. Inténtalo de nuevo.");
    } finally {
      setIsSigningOut(false);
    }
  }

  return (
    <header
      className="sticky top-0 z-50 border-b border-[#3A3531]/10 bg-[#FAF5F2]/95 text-[#3A3531] backdrop-blur-xl"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          closeMobileMenu();
        }
      }}
    >
      {/* ====================================================
          MAIN HEADER
      ==================================================== */}

      <div className="mx-auto flex min-h-20 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
        {/* Mobile menu toggle */}

        <button
          type="button"
          aria-label={isMobileMenuOpen ? "Cerrar menú" : "Abrir menú"}
          aria-expanded={isMobileMenuOpen}
          aria-controls="mobile-navigation"
          onClick={() => setIsMobileMenuOpen((previous) => !previous)}
          className={`flex size-11 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[#CDB5B1]/25 lg:hidden ${focusClass}`}
        >
          {isMobileMenuOpen ? (
            <svg
              aria-hidden="true"
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            >
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          ) : (
            <svg
              aria-hidden="true"
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            >
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          )}
        </button>

        {/* Brand */}

        <NavLink
          to="/"
          aria-label="SururHome — Inicio"
          onClick={closeMobileMenu}
          className={`shrink-0 rounded-lg text-center ${focusClass}`}
        >
          <span
            lang="ar"
            dir="rtl"
            className="block font-serif text-2xl leading-none sm:text-3xl"
          >
            سرور
          </span>

          <span className="mt-1.5 block text-xs font-semibold tracking-[0.22em] sm:text-sm">
            SURURHOME
          </span>
        </NavLink>

        {/* Desktop navigation */}

        <nav
          aria-label="Navegación principal"
          className="hidden items-center gap-6 lg:flex"
        >
          {navigation.map((item) => {
            const active = isNavigationActive(item.to);

            return (
              <Link
                key={item.to}
                to={item.to}
                aria-current={active ? "page" : undefined}
                className={`rounded text-sm transition-colors ${focusClass} ${
                  active
                    ? "font-semibold text-[#3A3531]"
                    : "text-[#3A3531]/65 hover:text-[#3A3531]"
                }`}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        {/* Account and cart actions */}

        <div className="flex shrink-0 items-center gap-1 sm:gap-3">
          {isLoading ? (
            <div
              role="status"
              aria-label="Comprobando sesión"
              className="flex size-11 shrink-0 items-center justify-center rounded-full"
            >
              <span className="size-5 animate-pulse rounded-full bg-[#CDB5B1]/40 motion-reduce:animate-none" />
            </div>
          ) : (
            <NavLink
              to={accountPath}
              aria-label={accountLabel}
              title={accountLabel}
              onClick={closeMobileMenu}
              className={`relative flex size-11 shrink-0 items-center justify-center gap-2 rounded-full transition-colors hover:bg-[#CDB5B1]/25 sm:w-auto sm:px-3 ${focusClass}`}
            >
              <svg
                aria-hidden="true"
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="8" r="3.5" />
                <path d="M4.5 21v-2a7.5 7.5 0 0 1 15 0v2" />
              </svg>

              {isLoggedIn && (
                <span
                  aria-hidden="true"
                  className="absolute right-1 top-1 size-2.5 rounded-full border-2 border-[#FAF5F2] bg-[#557A60]"
                />
              )}

              <span className="hidden max-w-32 truncate text-sm font-medium xl:block">
                {isLoggedIn ? accountName : "Mi cuenta"}
              </span>
            </NavLink>
          )}

          {!isLoading && isLoggedIn && (
            <button
              type="button"
              disabled={isSigningOut}
              onClick={() => {
                void handleSignOut();
              }}
              className={`hidden min-h-11 rounded-full border border-[#3A3531]/15 px-4 py-2.5 text-xs font-medium transition-colors hover:bg-[#CDB5B1]/25 disabled:cursor-not-allowed disabled:opacity-50 lg:inline-flex lg:items-center ${focusClass}`}
            >
              {isSigningOut ? "Cerrando..." : "Cerrar sesión"}
            </button>
          )}

          {/* Shopping bag */}

          <NavLink
            to="/cart"
            aria-label={`Cesta, ${totalItems} productos`}
            onClick={closeMobileMenu}
            className={`relative flex size-11 items-center justify-center gap-2 rounded-full transition-colors hover:bg-[#CDB5B1]/25 sm:w-auto sm:px-3 ${focusClass}`}
          >
            <svg
              aria-hidden="true"
              width="23"
              height="23"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M5 7h14l1.5 14h-17L5 7Z" />
              <path d="M9 9V6a3 3 0 0 1 6 0v3" />
            </svg>

            <span className="hidden text-sm font-medium xl:block">Cesta</span>

            {totalItems > 0 && (
              <span
                aria-hidden="true"
                className="absolute right-0 top-0 flex h-5 min-w-5 items-center justify-center rounded-full bg-[#3A3531] px-1 text-[10px] font-semibold text-white sm:static"
              >
                {totalItems > 99 ? "99+" : totalItems}
              </span>
            )}
          </NavLink>
        </div>
      </div>

      {/* ====================================================
          DESKTOP CATALOG NAVIGATION
      ==================================================== */}

      <div className="hidden border-t border-[#3A3531]/5 lg:block">
        <nav
          aria-label="Categorías y colecciones"
          className="mx-auto flex min-h-12 max-w-7xl flex-wrap items-center justify-center gap-x-8 gap-y-2 px-6 py-2"
        >
          {isCatalogLoading ? (
            <div
              aria-label="Cargando categorías"
              className="flex items-center gap-8"
            >
              {[0, 1, 2, 3].map((item) => (
                <div
                  key={item}
                  className="h-3 w-24 animate-pulse rounded-full bg-[#CDB5B1]/30 motion-reduce:animate-none"
                />
              ))}
            </div>
          ) : (
            categories.map((category) => {
              const active = selectedCategory === category.slug;

              return (
                <Link
                  key={category.id}
                  to={`/products?category=${encodeURIComponent(category.slug)}`}
                  aria-current={active ? "page" : undefined}
                  className={`relative rounded py-2 text-sm transition-colors ${focusClass} ${
                    active
                      ? "font-semibold text-[#3A3531]"
                      : "text-[#3A3531]/75 hover:text-[#3A3531]"
                  }`}
                >
                  {category.name}

                  {active && (
                    <span className="absolute inset-x-0 bottom-0 h-px bg-[#CBA48F]" />
                  )}
                </Link>
              );
            })
          )}

          {collections.length > 0 && (
            <div className="relative">
              <details key={location.key} className="group">
                <summary
                  className={`flex cursor-pointer list-none items-center gap-2 rounded py-2 text-sm font-medium transition-colors hover:text-[#3A3531] [&::-webkit-details-marker]:hidden ${focusClass}`}
                >
                  Colecciones
                  <svg
                    aria-hidden="true"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="transition-transform group-open:rotate-180"
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </summary>

                <div className="absolute right-0 top-full z-50 mt-2 w-64 rounded-2xl border border-[#3A3531]/10 bg-[#FAF5F2] p-2 shadow-xl">
                  {collections.map((collection) => (
                    <Link
                      key={collection.id}
                      to={`/products?collection=${encodeURIComponent(collection.slug)}`}
                      aria-current={
                        selectedCollection === collection.slug
                          ? "page"
                          : undefined
                      }
                      className={`block rounded-xl px-4 py-3 text-sm transition-colors hover:bg-[#CDB5B1]/20 ${focusClass} ${
                        selectedCollection === collection.slug
                          ? "bg-[#CDB5B1]/25 font-semibold"
                          : ""
                      }`}
                    >
                      {collection.name}
                    </Link>
                  ))}
                </div>
              </details>
            </div>
          )}
        </nav>
      </div>

      {/* ====================================================
          DESKTOP ADMIN NAVIGATION
      ==================================================== */}

      {isAdmin && (
        <nav
          aria-label="Administración"
          className="hidden items-center justify-center gap-6 border-t border-[#3A3531]/5 bg-[#C7D0C5]/30 px-6 py-2 lg:flex"
        >
          <span className="text-[10px] font-semibold uppercase tracking-widest text-[#3A3531]/60">
            Administración
          </span>

          <NavLink
            to="/admin"
            end
            className={`rounded text-xs font-medium hover:underline ${focusClass}`}
          >
            Pedidos
          </NavLink>

          <NavLink
            to="/admin/products"
            className={`rounded text-xs font-medium hover:underline ${focusClass}`}
          >
            Productos
          </NavLink>

          <NavLink
            to="/admin/support"
            className={`rounded text-xs font-medium hover:underline ${focusClass}`}
          >
            Atención al cliente
          </NavLink>
        </nav>
      )}

      {/* ====================================================
          MOBILE NAVIGATION
      ==================================================== */}

      <nav
        id="mobile-navigation"
        aria-label="Navegación móvil"
        hidden={!isMobileMenuOpen}
        className="max-h-[calc(100dvh-5rem)] overflow-y-auto overscroll-contain border-t border-[#3A3531]/10 bg-[#FAF5F2] px-5 pb-8 pt-4 lg:hidden"
      >
        <div className="mx-auto max-w-lg">
          {/* General navigation */}

          <div className="space-y-1">
            {navigation.map((item) => {
              const active = isNavigationActive(item.to);

              return (
                <Link
                  key={item.to}
                  to={item.to}
                  onClick={closeMobileMenu}
                  aria-current={active ? "page" : undefined}
                  className={`flex min-h-12 items-center justify-between rounded-xl px-4 py-3 text-sm transition-colors ${focusClass} ${
                    active
                      ? "bg-[#CDB5B1]/25 font-semibold"
                      : "hover:bg-[#CDB5B1]/15"
                  }`}
                >
                  {item.label}

                  <span aria-hidden="true">›</span>
                </Link>
              );
            })}
          </div>

          {/* Categories */}

          {categories.length > 0 && (
            <section className="mt-6 border-t border-[#3A3531]/10 pt-5">
              <h2 className="mb-3 px-4 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#3A3531]/60">
                Categorías
              </h2>

              <div className="space-y-1">
                {categories.map((category) => (
                  <Link
                    key={category.id}
                    to={`/products?category=${encodeURIComponent(category.slug)}`}
                    onClick={closeMobileMenu}
                    aria-current={
                      selectedCategory === category.slug ? "page" : undefined
                    }
                    className={`flex min-h-12 items-center justify-between rounded-xl px-4 py-3 text-sm transition-colors ${focusClass} ${
                      selectedCategory === category.slug
                        ? "bg-[#CDB5B1]/25 font-semibold"
                        : "hover:bg-[#CDB5B1]/15"
                    }`}
                  >
                    {category.name}

                    <span aria-hidden="true">›</span>
                  </Link>
                ))}
              </div>
            </section>
          )}

          {/* Collections */}

          {collections.length > 0 && (
            <section className="mt-6 border-t border-[#3A3531]/10 pt-5">
              <h2 className="mb-3 px-4 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#3A3531]/60">
                Colecciones
              </h2>

              <div className="space-y-1">
                {collections.map((collection) => (
                  <Link
                    key={collection.id}
                    to={`/products?collection=${encodeURIComponent(collection.slug)}`}
                    onClick={closeMobileMenu}
                    aria-current={
                      selectedCollection === collection.slug
                        ? "page"
                        : undefined
                    }
                    className={`flex min-h-12 items-center justify-between rounded-xl px-4 py-3 text-sm transition-colors ${focusClass} ${
                      selectedCollection === collection.slug
                        ? "bg-[#CDB5B1]/25 font-semibold"
                        : "hover:bg-[#CDB5B1]/15"
                    }`}
                  >
                    {collection.name}

                    <span aria-hidden="true">›</span>
                  </Link>
                ))}
              </div>
            </section>
          )}

          {/* Mobile administration */}

          {isAdmin && (
            <section className="mt-6 border-t border-[#3A3531]/10 pt-5">
              <h2 className="mb-3 px-4 text-[11px] font-semibold uppercase tracking-[0.18em] text-[#3A3531]/60">
                Administración
              </h2>

              <div className="space-y-1">
                {[
                  {
                    label: "Pedidos",
                    to: "/admin",
                  },
                  {
                    label: "Productos",
                    to: "/admin/products",
                  },
                  {
                    label: "Atención al cliente",
                    to: "/admin/support",
                  },
                ].map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.to === "/admin"}
                    onClick={closeMobileMenu}
                    className={`flex min-h-12 items-center rounded-xl px-4 py-3 text-sm transition-colors hover:bg-[#C7D0C5]/30 ${focusClass}`}
                  >
                    {item.label}
                  </NavLink>
                ))}
              </div>
            </section>
          )}

          {/* Mobile account */}

          {!isLoading && (
            <section className="mt-6 border-t border-[#3A3531]/10 pt-5">
              {isLoggedIn ? (
                <div className="space-y-4 rounded-2xl bg-[#CDB5B1]/15 p-4">
                  <div>
                    <p className="text-xs text-[#3A3531]/60">Sesión iniciada</p>

                    <p className="mt-1 break-all text-sm font-medium">
                      {accountName}
                    </p>
                  </div>

                  <NavLink
                    to={accountPath}
                    onClick={closeMobileMenu}
                    className={`flex min-h-12 w-full items-center justify-between rounded-xl bg-[#FAF5F2] px-4 py-3 text-sm font-medium transition-colors hover:bg-white ${focusClass}`}
                  >
                    {accountLabel}
                    <span aria-hidden="true">›</span>
                  </NavLink>

                  <button
                    type="button"
                    disabled={isSigningOut}
                    onClick={() => {
                      void handleSignOut();
                    }}
                    className={`min-h-12 w-full rounded-xl border border-[#3A3531]/15 bg-[#FAF5F2] px-4 py-3 text-sm font-medium transition-colors hover:bg-white disabled:opacity-50 ${focusClass}`}
                  >
                    {isSigningOut ? "Cerrando sesión..." : "Cerrar sesión"}
                  </button>
                </div>
              ) : (
                <NavLink
                  to="/login"
                  onClick={closeMobileMenu}
                  className={`flex min-h-12 items-center justify-center rounded-xl bg-[#3A3531] px-4 py-3 text-sm font-medium text-white transition-colors hover:bg-[#3A3531]/90 ${focusClass}`}
                >
                  Iniciar sesión
                </NavLink>
              )}
            </section>
          )}
        </div>
      </nav>

      {/* Authentication feedback */}

      {signOutError && (
        <div
          role="alert"
          className="border-t border-[#3A3531]/10 bg-[#F2D3C9]/50 px-4 py-3 text-center text-sm"
        >
          {signOutError}
        </div>
      )}
    </header>
  );
}

export default Header;
