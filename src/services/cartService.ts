import {
  clearPersistentCart,
  ensureCartSession,
  loadPersistentCart,
  removeCartItem,
  upsertCartItem,
} from "./cartPersistenceService";

import { supabase } from "../lib/supabase";
import type { CartItem } from "../types/cart";

// ============================================================
// SURURHOME
// Cart service
// ============================================================

// ============================================================
// 1. GET OR CREATE CART
// ============================================================

export async function getOrCreateCart(
  userId: string,
): Promise<string> {
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    throw new Error(
      "No hemos podido verificar tu sesión.",
    );
  }

  if (user.id !== userId) {
    throw new Error(
      "No tienes acceso a este carrito.",
    );
  }

  return ensureCartSession();
}

// ============================================================
// 2. GET CART ITEMS
// ============================================================

export async function getCartItems(
  cartId: string,
): Promise<CartItem[]> {
  return loadPersistentCart(cartId);
}

// ============================================================
// 3. SAVE CART ITEM
// ============================================================

export async function saveCartItem(
  cartId: string,
  productId: string,
  quantity: number,
): Promise<void> {
  return upsertCartItem(
    cartId,
    productId,
    quantity,
  );
}

// ============================================================
// 4. DELETE CART ITEM
// ============================================================

export async function deleteCartItem(
  cartId: string,
  productId: string,
): Promise<void> {
  return removeCartItem(
    cartId,
    productId,
  );
}

// ============================================================
// 5. CLEAR CART
// ============================================================

export async function clearCartItems(
  cartId: string,
): Promise<void> {
  return clearPersistentCart(cartId);
}
