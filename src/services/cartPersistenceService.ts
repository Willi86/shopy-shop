import { supabase } from "../lib/supabase";
import { isCurrency, isMoney } from "../lib/commerce";

import type { CartItem } from "../types/cart";
import type { Product } from "../types/product";

// ============================================================
// 1. CONFIGURATION
// ============================================================

const CART_PRODUCT_SELECT = `
  id,
  quantity,
  products (
    id,
    name,
    description,
    price,
    currency,
    image_url,
    stock,
    category
  )
`;

let ensureCartPromise: Promise<string> | null = null;

// ============================================================
// 2. RUNTIME VALIDATION
// ============================================================

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

function validateIdentifier(
  value: string,
  label: string,
): void {
  if (!isUuid(value)) {
    throw new Error(
      `El identificador de ${label} no es válido.`,
    );
  }
}

function parseCartId(
  value: unknown,
  expectedUserId: string,
): string {
  if (
    !isRecord(value) ||
    !isUuid(value.id) ||
    value.user_id !== expectedUserId
  ) {
    throw new Error(
      "Los datos del carrito no son válidos.",
    );
  }

  return value.id;
}

// ============================================================
// 3. PRODUCT MAPPING
// ============================================================

function mapProduct(value: unknown): Product {
  if (!isRecord(value)) {
    throw new Error(
      "Los datos del producto no son válidos.",
    );
  }

  const {
    id,
    name,
    description,
    price,
    currency,
    image_url,
    stock,
    category,
  } = value;

  if (
    !isUuid(id) ||
    typeof name !== "string" ||
    name.trim().length === 0 ||
    typeof description !== "string" ||
    !isMoney(price) ||
    price <= 0 ||
    !isCurrency(currency) ||
    (image_url !== null &&
      typeof image_url !== "string") ||
    typeof stock !== "number" ||
    !Number.isSafeInteger(stock) ||
    stock < 0 ||
    typeof category !== "string"
  ) {
    throw new Error(
      "Los datos del producto no son válidos.",
    );
  }

  return {
    id,
    name,
    description,
    price,
    currency,
    imageUrl: image_url ?? "",
    stock,
    category,
  };
}

// ============================================================
// 4. CART ITEM MAPPING
// ============================================================

function parseCartItem(
  value: unknown,
): CartItem | null {
  if (!isRecord(value)) {
    throw new Error(
      "Los datos del carrito no son válidos.",
    );
  }

  const {
    id,
    quantity,
    products,
  } = value;

  if (
    !isUuid(id) ||
    typeof quantity !== "number" ||
    !Number.isSafeInteger(quantity) ||
    quantity <= 0
  ) {
    throw new Error(
      "La cantidad del producto no es válida.",
    );
  }

  /*
   * Products that are no longer publicly accessible
   * may be returned as null by Supabase RLS.
   */
  if (products === null) {
    return null;
  }

  const product = mapProduct(products);

  const availableQuantity = Math.min(
    quantity,
    product.stock,
  );

  if (availableQuantity <= 0) {
    return null;
  }

  return {
    product,
    quantity: availableQuantity,
  };
}

// ============================================================
// 5. GET OR CREATE CART
// ============================================================

async function getOrCreateCart(
  userId: string,
): Promise<string> {
  validateIdentifier(userId, "usuario");

  const {
    data: existingCart,
    error: existingCartError,
  } = await supabase
    .from("carts")
    .select("id, user_id")
    .eq("user_id", userId)
    .maybeSingle();

  if (existingCartError) {
    throw new Error(
      "No hemos podido recuperar tu carrito.",
    );
  }

  if (existingCart) {
    return parseCartId(
      existingCart,
      userId,
    );
  }

  const {
    data: createdCart,
    error: createCartError,
  } = await supabase
    .from("carts")
    .insert({
      user_id: userId,
    })
    .select("id, user_id")
    .single();

  if (!createCartError && createdCart) {
    return parseCartId(
      createdCart,
      userId,
    );
  }

  /*
   * Another initialization may have created the cart
   * between the SELECT and INSERT operations.
   *
   * The unique constraint on carts.user_id prevents
   * duplicate carts.
   */
  if (createCartError?.code === "23505") {
    const {
      data: concurrentCart,
      error: concurrentCartError,
    } = await supabase
      .from("carts")
      .select("id, user_id")
      .eq("user_id", userId)
      .single();

    if (concurrentCartError) {
      throw new Error(
        "No hemos podido recuperar el carrito creado.",
      );
    }

    return parseCartId(
      concurrentCart,
      userId,
    );
  }

  throw new Error(
    "No hemos podido crear tu carrito.",
  );
}

// ============================================================
// 6. INITIALIZE CUSTOMER SESSION
// ============================================================

async function initializeCartSession(): Promise<string> {
  const {
    data: { session },
    error: sessionError,
  } = await supabase.auth.getSession();

  if (sessionError) {
    throw new Error(
      "No hemos podido recuperar tu sesión.",
    );
  }

  /*
   * Create an anonymous guest identity when no
   * Supabase session exists.
   */
  if (!session) {
    const {
      data,
      error,
    } = await supabase.auth.signInAnonymously();

    if (error || !data.session) {
      throw new Error(
        "No hemos podido iniciar tu sesión de invitado.",
      );
    }
  }

  /*
   * Verify the user against Supabase Auth rather than
   * relying only on locally cached session information.
   */
  let {
    data: userData,
    error: userError,
  } = await supabase.auth.getUser();

  /*
   * Attempt one session refresh if the access token
   * is no longer usable.
   */
  if (userError || !userData.user) {
    const {
      data: refreshedData,
      error: refreshError,
    } = await supabase.auth.refreshSession();

    if (
      refreshError ||
      !refreshedData.session
    ) {
      throw new Error(
        "No hemos podido actualizar tu sesión.",
      );
    }

    const verifiedUser = await supabase.auth.getUser();

    userData = verifiedUser.data;
    userError = verifiedUser.error;
  }

  if (userError || !userData.user) {
    throw new Error(
      "No hemos podido verificar tu sesión.",
    );
  }

  return getOrCreateCart(
    userData.user.id,
  );
}

// ============================================================
// 7. ENSURE CART SESSION
// ============================================================

export async function ensureCartSession(): Promise<string> {
  /*
   * Share one initialization promise between
   * simultaneous callers.
   */
  if (!ensureCartPromise) {
    ensureCartPromise = initializeCartSession().finally(() => {
      ensureCartPromise = null;
    });
  }

  return ensureCartPromise;
}

// ============================================================
// 8. LOAD PERSISTENT CART
// ============================================================

export async function loadPersistentCart(
  cartId: string,
): Promise<CartItem[]> {
  validateIdentifier(cartId, "carrito");

  const {
    data,
    error,
  } = await supabase
    .from("cart_items")
    .select(CART_PRODUCT_SELECT)
    .eq("cart_id", cartId);

  if (error) {
    throw new Error(
      "No hemos podido cargar tu carrito.",
    );
  }

  if (!Array.isArray(data)) {
    throw new Error(
      "Los datos del carrito no son válidos.",
    );
  }

  const items: CartItem[] = [];

  for (const row of data) {
    const item = parseCartItem(row);

    if (item !== null) {
      items.push(item);
    }
  }

  return items;
}

// ============================================================
// 9. CREATE OR UPDATE CART ITEM
// ============================================================

export async function upsertCartItem(
  cartId: string,
  productId: string,
  quantity: number,
): Promise<void> {
  validateIdentifier(cartId, "carrito");
  validateIdentifier(productId, "producto");

  if (!Number.isSafeInteger(quantity)) {
    throw new Error(
      "La cantidad del producto no es válida.",
    );
  }

  if (quantity <= 0) {
    await removeCartItem(
      cartId,
      productId,
    );

    return;
  }

  const { error } = await supabase
    .from("cart_items")
    .upsert(
      {
        cart_id: cartId,
        product_id: productId,
        quantity,
      },
      {
        onConflict: "cart_id,product_id",
      },
    );

  if (error) {
    throw new Error(
      "No hemos podido guardar los cambios en tu carrito.",
    );
  }
}

// ============================================================
// 10. REMOVE CART ITEM
// ============================================================

export async function removeCartItem(
  cartId: string,
  productId: string,
): Promise<void> {
  validateIdentifier(cartId, "carrito");
  validateIdentifier(productId, "producto");

  const { error } = await supabase
    .from("cart_items")
    .delete()
    .eq("cart_id", cartId)
    .eq("product_id", productId);

  if (error) {
    throw new Error(
      "No hemos podido eliminar el producto del carrito.",
    );
  }
}

// ============================================================
// 11. CLEAR PERSISTENT CART
// ============================================================

export async function clearPersistentCart(
  cartId: string,
): Promise<void> {
  validateIdentifier(cartId, "carrito");

  const { error } = await supabase
    .from("cart_items")
    .delete()
    .eq("cart_id", cartId);

  if (error) {
    throw new Error(
      "No hemos podido vaciar tu carrito.",
    );
  }
}
