import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  ensureCartSession,
  loadPersistentCart,
  upsertCartItem,
  removeCartItem,
  clearPersistentCart,
} from "../../services/cartPersistenceService";

import {
  isCurrency,
  isMoney,
  toMinorUnits,
  fromMinorUnits,
  MAX_MONEY_AMOUNT,
} from "../../lib/commerce";

import { CartContext, type AddToCartResult } from "./cartContext";

import type { CartItem } from "../../types/cart";
import type { Product } from "../../types/product";

// ============================================================
// 1. TYPES AND CONFIGURATION
// ============================================================

type CartProviderProps = {
  children: ReactNode;
};

const CART_SYNC_ERROR =
  "No hemos podido sincronizar tu carrito. Recarga la página e inténtalo de nuevo.";

const CART_INITIALIZATION_ERROR =
  "No hemos podido cargar tu carrito. Recarga la página e inténtalo de nuevo.";

const CART_AMOUNT_ERROR =
  "El importe de tu carrito supera el límite permitido. Reduce la cantidad de productos.";

const CART_PRODUCT_ERROR =
  "El carrito contiene información de productos no válida.";

const MAX_CART_MINOR_UNITS = toMinorUnits(MAX_MONEY_AMOUNT);

// ============================================================
// 2. MONETARY CALCULATIONS
// ============================================================

function isValidCartProduct(product: Product): boolean {
  return (
    isCurrency(product.currency) &&
    isMoney(product.price) &&
    product.price > 0 &&
    Number.isSafeInteger(product.stock) &&
    product.stock >= 0
  );
}

function calculateCartMinorUnits(cartItems: CartItem[]): number {
  let total = 0;

  for (const item of cartItems) {
    if (
      !isValidCartProduct(item.product) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0
    ) {
      throw new Error(CART_PRODUCT_ERROR);
    }

    const unitPrice = toMinorUnits(item.product.price);

    const lineTotal = unitPrice * item.quantity;

    if (!Number.isSafeInteger(lineTotal)) {
      throw new Error(CART_AMOUNT_ERROR);
    }

    total += lineTotal;

    if (!Number.isSafeInteger(total)) {
      throw new Error(CART_AMOUNT_ERROR);
    }
  }

  return total;
}

function isCartAmountAllowed(cartItems: CartItem[]): boolean {
  try {
    return calculateCartMinorUnits(cartItems) <= MAX_CART_MINOR_UNITS;
  } catch {
    return false;
  }
}

// ============================================================
// 3. CART COMPARISON
// ============================================================

function cartsMatch(
  localItems: CartItem[],
  persistedItems: CartItem[],
): boolean {
  if (localItems.length !== persistedItems.length) {
    return false;
  }

  const persistedQuantities = new Map(
    persistedItems.map((item) => [item.product.id, item.quantity]),
  );

  return localItems.every(
    (item) => persistedQuantities.get(item.product.id) === item.quantity,
  );
}

function cartPricesChanged(
  localItems: CartItem[],
  persistedItems: CartItem[],
): boolean {
  const persistedProducts = new Map(
    persistedItems.map((item) => [item.product.id, item.product]),
  );

  return localItems.some((item) => {
    const persistedProduct = persistedProducts.get(item.product.id);

    if (!persistedProduct) {
      return true;
    }

    return (
      persistedProduct.currency !== item.product.currency ||
      toMinorUnits(persistedProduct.price) !== toMinorUnits(item.product.price)
    );
  });
}

// ============================================================
// 4. CART PROVIDER
// ============================================================

export function CartProvider({ children }: CartProviderProps) {
  const [items, setItems] = useState<CartItem[]>([]);

  const [isHydrated, setIsHydrated] = useState(false);

  const [isSynchronizing, setIsSynchronizing] = useState(false);

  const [synchronizationError, setSynchronizationError] = useState<
    string | null
  >(null);

  const itemsRef = useRef<CartItem[]>([]);

  const cartIdRef = useRef<string | null>(null);

  const isHydratedRef = useRef(false);

  const initializationRef = useRef<Promise<void> | null>(null);

  const synchronizationErrorRef = useRef<string | null>(null);

  const syncQueueRef = useRef<Promise<void>>(Promise.resolve());

  const pendingOperationsRef = useRef(0);

  const cartRevisionRef = useRef(0);

  const isMountedRef = useRef(false);

  // ==========================================================
  // 5. SHARED STATE HELPERS
  // ==========================================================

  function updateItems(nextItems: CartItem[]) {
    itemsRef.current = nextItems;

    cartRevisionRef.current += 1;

    if (isMountedRef.current) {
      setItems(nextItems);
    }
  }

  function updateSynchronizationError(message: string | null) {
    synchronizationErrorRef.current = message;

    if (isMountedRef.current) {
      setSynchronizationError(message);
    }
  }

  function canModifyCart(): boolean {
    return (
      isHydratedRef.current &&
      cartIdRef.current !== null &&
      synchronizationErrorRef.current === null
    );
  }

  // ==========================================================
  // 6. SERIALIZED DATABASE OPERATIONS
  // ==========================================================

  function enqueueSync(operation: () => Promise<void>) {
    pendingOperationsRef.current += 1;

    if (isMountedRef.current) {
      setIsSynchronizing(true);
    }

    syncQueueRef.current = syncQueueRef.current
      .then(async () => {
        await operation();
      })
      .catch(() => {
        /*
         * Keep the queue operational while recording
         * the synchronization failure.
         */

        updateSynchronizationError(CART_SYNC_ERROR);

        console.error("Cart synchronization operation failed");
      })
      .finally(() => {
        pendingOperationsRef.current -= 1;

        if (pendingOperationsRef.current === 0 && isMountedRef.current) {
          setIsSynchronizing(false);
        }
      });
  }

  async function waitForSynchronization() {
    /*
     * Continue waiting if another operation was
     * added while the previous queue was running.
     */

    while (true) {
      const currentQueue = syncQueueRef.current;

      await currentQueue;

      if (currentQueue === syncQueueRef.current) {
        break;
      }
    }

    if (synchronizationErrorRef.current) {
      throw new Error(synchronizationErrorRef.current);
    }
  }

  // ==========================================================
  // 7. PERSIST CART CHANGES
  // ==========================================================

  function persistQuantity(productId: string, quantity: number) {
    const cartId = cartIdRef.current;

    if (!cartId || !isHydratedRef.current) {
      return;
    }

    enqueueSync(async () => {
      await upsertCartItem(cartId, productId, quantity);
    });
  }

  function persistRemoval(productId: string) {
    const cartId = cartIdRef.current;

    if (!cartId || !isHydratedRef.current) {
      return;
    }

    enqueueSync(async () => {
      await removeCartItem(cartId, productId);
    });
  }

  // ==========================================================
  // 8. INITIALIZE PERSISTENT CART
  // ==========================================================

  useEffect(() => {
    let cancelled = false;

    isMountedRef.current = true;

    async function initializeCart() {
      try {
        const cartId = await ensureCartSession();

        const persistedItems = await loadPersistentCart(cartId);

        /*
         * Validate monetary data before making the
         * persistent cart available to the UI.
         */

        calculateCartMinorUnits(persistedItems);

        if (cancelled) {
          return;
        }

        cartIdRef.current = cartId;

        itemsRef.current = persistedItems;

        cartRevisionRef.current += 1;

        synchronizationErrorRef.current = null;

        isHydratedRef.current = true;

        setItems(persistedItems);

        setSynchronizationError(null);

        setIsHydrated(true);
      } catch {
        if (cancelled) {
          return;
        }

        isHydratedRef.current = false;

        synchronizationErrorRef.current = CART_INITIALIZATION_ERROR;

        setIsHydrated(false);

        setSynchronizationError(CART_INITIALIZATION_ERROR);

        console.error("Persistent cart initialization failed");
      }
    }

    initializationRef.current = initializeCart();

    return () => {
      cancelled = true;

      isMountedRef.current = false;
    };
  }, []);

  // ==========================================================
  // 9. ADD PRODUCT
  // ==========================================================

  function addToCart(product: Product): AddToCartResult {
    if (!canModifyCart()) {
      return "not-ready";
    }

    if (!isValidCartProduct(product)) {
      return "not-ready";
    }

    if (product.stock <= 0) {
      return "out-of-stock";
    }

    const currentItems = itemsRef.current;

    const existingItem = currentItems.find(
      (item) => item.product.id === product.id,
    );

    if (existingItem && existingItem.quantity >= product.stock) {
      return "max-stock";
    }

    const nextQuantity = existingItem ? existingItem.quantity + 1 : 1;

    const nextItems = existingItem
      ? currentItems.map((item) =>
          item.product.id === product.id
            ? {
                ...item,
                product,
                quantity: nextQuantity,
              }
            : item,
        )
      : [
          ...currentItems,
          {
            product,
            quantity: nextQuantity,
          },
        ];

    if (!isCartAmountAllowed(nextItems)) {
      return "not-ready";
    }

    updateItems(nextItems);

    persistQuantity(product.id, nextQuantity);

    return "added";
  }

  // ==========================================================
  // 10. INCREASE QUANTITY
  // ==========================================================

  function increaseQuantity(productId: string) {
    if (!canModifyCart()) {
      return;
    }

    const currentItems = itemsRef.current;

    const existingItem = currentItems.find(
      (item) => item.product.id === productId,
    );

    if (!existingItem) {
      return;
    }

    if (existingItem.quantity >= existingItem.product.stock) {
      return;
    }

    const nextQuantity = existingItem.quantity + 1;

    const nextItems = currentItems.map((item) =>
      item.product.id === productId
        ? {
            ...item,
            quantity: nextQuantity,
          }
        : item,
    );

    if (!isCartAmountAllowed(nextItems)) {
      return;
    }

    updateItems(nextItems);

    persistQuantity(productId, nextQuantity);
  }

  // ==========================================================
  // 11. DECREASE QUANTITY
  // ==========================================================

  function decreaseQuantity(productId: string) {
    if (!canModifyCart()) {
      return;
    }

    const currentItems = itemsRef.current;

    const existingItem = currentItems.find(
      (item) => item.product.id === productId,
    );

    if (!existingItem) {
      return;
    }

    const nextQuantity = existingItem.quantity - 1;

    if (nextQuantity <= 0) {
      updateItems(currentItems.filter((item) => item.product.id !== productId));

      persistRemoval(productId);

      return;
    }

    updateItems(
      currentItems.map((item) =>
        item.product.id === productId
          ? {
              ...item,
              quantity: nextQuantity,
            }
          : item,
      ),
    );

    persistQuantity(productId, nextQuantity);
  }

  // ==========================================================
  // 12. REMOVE PRODUCT
  // ==========================================================

  function removeFromCart(productId: string) {
    if (!canModifyCart()) {
      return;
    }

    updateItems(
      itemsRef.current.filter((item) => item.product.id !== productId),
    );

    persistRemoval(productId);
  }

  // ==========================================================
  // 13. MANUAL CART CLEARING
  // ==========================================================

  function clearCart() {
    const cartId = cartIdRef.current;

    if (!cartId || !canModifyCart()) {
      return;
    }

    updateItems([]);

    enqueueSync(async () => {
      await clearPersistentCart(cartId);
    });
  }

  // ==========================================================
  // 14. QUANTITY VALIDATION
  // ==========================================================

  function canIncreaseQuantity(productId: string): boolean {
    if (!canModifyCart()) {
      return false;
    }

    const currentItems = itemsRef.current;

    const cartItem = currentItems.find((item) => item.product.id === productId);

    if (!cartItem) {
      return true;
    }

    if (cartItem.quantity >= cartItem.product.stock) {
      return false;
    }

    const nextItems = currentItems.map((item) =>
      item.product.id === productId
        ? {
            ...item,
            quantity: item.quantity + 1,
          }
        : item,
    );

    return isCartAmountAllowed(nextItems);
  }

  // ==========================================================
  // 15. PREPARE CART FOR CHECKOUT
  // ==========================================================

  async function prepareCheckout(): Promise<CartItem[]> {
    await initializationRef.current;

    if (!isHydratedRef.current || !cartIdRef.current) {
      throw new Error(CART_INITIALIZATION_ERROR);
    }

    await waitForSynchronization();

    const cartId = cartIdRef.current;

    const currentRevision = cartRevisionRef.current;

    const currentItems = itemsRef.current;

    if (currentItems.length === 0) {
      throw new Error("Tu carrito está vacío.");
    }

    const persistedItems = await loadPersistentCart(cartId);

    if (
      currentRevision !== cartRevisionRef.current ||
      pendingOperationsRef.current > 0
    ) {
      throw new Error(
        "Tu carrito ha cambiado durante la comprobación. Inténtalo de nuevo.",
      );
    }

    if (synchronizationErrorRef.current) {
      throw new Error(synchronizationErrorRef.current);
    }

    if (!cartsMatch(currentItems, persistedItems)) {
      updateItems(persistedItems);

      throw new Error(
        "Tu carrito se ha actualizado. Revisa los productos antes de continuar.",
      );
    }

    const pricesChanged = cartPricesChanged(currentItems, persistedItems);

    updateItems(persistedItems);

    if (pricesChanged) {
      throw new Error(
        "Los precios o la moneda de los productos han cambiado. Revisa el importe total antes de continuar.",
      );
    }

    const totalMinorUnits = calculateCartMinorUnits(persistedItems);

    if (totalMinorUnits > MAX_CART_MINOR_UNITS) {
      throw new Error(CART_AMOUNT_ERROR);
    }

    if (totalMinorUnits <= 0) {
      throw new Error(CART_PRODUCT_ERROR);
    }

    return persistedItems;
  }

  // ==========================================================
  // 16. REFRESH CART FROM DATABASE
  // ==========================================================

  async function refreshCart(): Promise<void> {
    await initializationRef.current;

    if (!isHydratedRef.current || !cartIdRef.current) {
      throw new Error(CART_INITIALIZATION_ERROR);
    }

    await waitForSynchronization();

    const cartId = cartIdRef.current;

    const currentRevision = cartRevisionRef.current;

    const persistedItems = await loadPersistentCart(cartId);

    /*
     * Do not overwrite newer local cart changes.
     */

    if (
      currentRevision !== cartRevisionRef.current ||
      pendingOperationsRef.current > 0
    ) {
      throw new Error(
        "Tu carrito ha cambiado durante la actualización. Inténtalo de nuevo.",
      );
    }

    if (synchronizationErrorRef.current) {
      throw new Error(synchronizationErrorRef.current);
    }

    calculateCartMinorUnits(persistedItems);

    updateItems(persistedItems);
  }

  // ==========================================================
  // 17. COMPUTED TOTALS
  // ==========================================================

  const totalItems = useMemo(
    () => items.reduce((total, item) => total + item.quantity, 0),
    [items],
  );

  const totalPrice = useMemo(() => {
    const minorUnits = calculateCartMinorUnits(items);

    /*
     * Existing carts can exceed the configured limit
     * after a product price update.
     *
     * Preserve the actual subtotal so customers can
     * remove products instead of losing their cart.
     *
     * Checkout independently rejects such amounts.
     */

    if (minorUnits > MAX_CART_MINOR_UNITS) {
      return minorUnits / 100;
    }

    return fromMinorUnits(minorUnits);
  }, [items]);

  // ==========================================================
  // 18. PROVIDER
  // ==========================================================

  return (
    <CartContext.Provider
      value={{
        items,
        totalItems,
        totalPrice,

        isHydrated,
        isSynchronizing,
        synchronizationError,

        addToCart,
        increaseQuantity,
        decreaseQuantity,
        removeFromCart,
        clearCart,
        canIncreaseQuantity,

        prepareCheckout,
        refreshCart,
      }}
    >
      {children}
    </CartContext.Provider>
  );
}
