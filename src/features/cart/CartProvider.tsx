import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  ensureCartSession,
  loadPersistentCart,
  upsertCartItem,
  removeCartItem,
  clearPersistentCart,
} from "../../services/cartPersistenceService";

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
  "Varukorgen kunde inte synkroniseras. Ladda om sidan och försök igen.";

const CART_INITIALIZATION_ERROR =
  "Varukorgen kunde inte laddas. Ladda om sidan och försök igen.";

// ============================================================
// 2. CART COMPARISON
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

// ============================================================
// 3. CART PROVIDER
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
  // 4. SHARED STATE HELPERS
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
    return isHydratedRef.current && cartIdRef.current !== null;
  }

  // ==========================================================
  // 5. SERIALIZED DATABASE OPERATIONS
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
        // Keep the queue operational, but remember that
        // a database operation failed.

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
    // Continue waiting if another operation was added
    // while the previous queue was being processed.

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
  // 6. PERSIST CART CHANGES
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
  // 7. INITIALIZE PERSISTENT CART
  // ==========================================================

  useEffect(() => {
    let cancelled = false;

    isMountedRef.current = true;

    async function initializeCart() {
      try {
        const cartId = await ensureCartSession();

        const persistedItems = await loadPersistentCart(cartId);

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
  // 8. ADD PRODUCT
  // ==========================================================

  function addToCart(product: Product): AddToCartResult {
    if (!canModifyCart()) {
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

    updateItems(nextItems);

    persistQuantity(product.id, nextQuantity);

    return "added";
  }

  // ==========================================================
  // 9. INCREASE QUANTITY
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

    updateItems(nextItems);

    persistQuantity(productId, nextQuantity);
  }

  // ==========================================================
  // 10. DECREASE QUANTITY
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
  // 11. REMOVE PRODUCT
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
  // 12. MANUAL CART CLEARING
  // ==========================================================

  function clearCart() {
    const cartId = cartIdRef.current;

    if (!cartId || !isHydratedRef.current) {
      return;
    }

    updateItems([]);

    enqueueSync(async () => {
      await clearPersistentCart(cartId);
    });
  }

  // ==========================================================
  // 13. QUANTITY VALIDATION
  // ==========================================================

  function canIncreaseQuantity(productId: string): boolean {
    if (!canModifyCart()) {
      return false;
    }

    const cartItem = itemsRef.current.find(
      (item) => item.product.id === productId,
    );

    return !cartItem || cartItem.quantity < cartItem.product.stock;
  }

  // ==========================================================
  // 14. PREPARE CART FOR CHECKOUT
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
      throw new Error("Din varukorg är tom.");
    }

    const persistedItems = await loadPersistentCart(cartId);

    if (
      currentRevision !== cartRevisionRef.current ||
      pendingOperationsRef.current > 0
    ) {
      throw new Error("Varukorgen ändrades under kontrollen. Försök igen.");
    }

    if (synchronizationErrorRef.current) {
      throw new Error(synchronizationErrorRef.current);
    }

    if (!cartsMatch(currentItems, persistedItems)) {
      updateItems(persistedItems);

      throw new Error(
        "Varukorgen har uppdaterats. Kontrollera dina produkter och försök igen.",
      );
    }

    const pricesChanged = currentItems.some((item) => {
      const persistedItem = persistedItems.find(
        (persisted) => persisted.product.id === item.product.id,
      );

      return persistedItem?.product.price !== item.product.price;
    });

    updateItems(persistedItems);

    if (pricesChanged) {
      throw new Error(
        "Produktpriserna har uppdaterats. Kontrollera totalsumman innan du fortsätter.",
      );
    }

    return persistedItems;
  }

  // ==========================================================
  // 15. REFRESH CART FROM DATABASE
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

    // Do not overwrite newer local cart changes.

    if (
      currentRevision !== cartRevisionRef.current ||
      pendingOperationsRef.current > 0
    ) {
      throw new Error("Varukorgen ändrades under uppdateringen. Försök igen.");
    }

    if (synchronizationErrorRef.current) {
      throw new Error(synchronizationErrorRef.current);
    }

    updateItems(persistedItems);
  }

  // ==========================================================
  // 16. COMPUTED TOTALS
  // ==========================================================

  const totalItems = useMemo(
    () => items.reduce((total, item) => total + item.quantity, 0),
    [items],
  );

  const totalPrice = useMemo(
    () =>
      items.reduce(
        (total, item) => total + item.product.price * item.quantity,
        0,
      ),
    [items],
  );

  // ==========================================================
  // 17. PROVIDER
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
