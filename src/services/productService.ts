import { supabase } from "../lib/supabase";
import { isCurrency, isMoney } from "../lib/commerce";
import type { Product } from "../types/product";

// ============================================================
// 1. DATABASE PRODUCT SELECTION
// ============================================================

const PRODUCT_SELECT = `
  id,
  name,
  description,
  price,
  currency,
  image_url,
  stock,
  category
`;

// ============================================================
// 2. PRODUCT VALIDATION AND MAPPING
// ============================================================

function mapProduct(row: unknown): Product {
  if (
    typeof row !== "object" ||
    row === null
  ) {
    throw new Error(
      "Invalid product data received",
    );
  }

  if (
    !("id" in row) ||
    typeof row.id !== "string" ||
    row.id.trim().length === 0 ||
    !("name" in row) ||
    typeof row.name !== "string" ||
    row.name.trim().length === 0 ||
    !("description" in row) ||
    typeof row.description !== "string" ||
    !("price" in row) ||
    !isMoney(row.price) ||
    row.price <= 0 ||
    !("currency" in row) ||
    !isCurrency(row.currency) ||
    !("image_url" in row) ||
    typeof row.image_url !== "string" ||
    !("stock" in row) ||
    typeof row.stock !== "number" ||
    !Number.isSafeInteger(row.stock) ||
    row.stock < 0 ||
    !("category" in row) ||
    typeof row.category !== "string"
  ) {
    throw new Error(
      "Invalid product data received",
    );
  }

  return {
    id: row.id,
    name: row.name,
    description: row.description,
    price: row.price,
    currency: row.currency,
    imageUrl: row.image_url,
    stock: row.stock,
    category: row.category,
  };
}

// ============================================================
// 3. GET PUBLIC PRODUCTS
// ============================================================

export async function getProducts(): Promise<Product[]> {
  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("publication_status", "active")
    .lte("published_at", new Date().toISOString())
    .order("created_at", {
      ascending: false,
    })
    .order("id", {
      ascending: true,
    });

  if (error) {
    throw new Error(
      `Failed to load products: ${error.message}`,
    );
  }

  if (!Array.isArray(data)) {
    throw new Error(
      "Invalid product list received",
    );
  }

  return data.map(mapProduct);
}

// ============================================================
// 4. GET PUBLIC PRODUCT BY ID
// ============================================================

export async function getProductById(
  productId: string,
): Promise<Product> {
  const normalizedProductId = productId.trim();

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      normalizedProductId,
    )
  ) {
    throw new Error(
      "Invalid product identifier",
    );
  }

  const { data, error } = await supabase
    .from("products")
    .select(PRODUCT_SELECT)
    .eq("id", normalizedProductId)
    .eq("publication_status", "active")
    .lte("published_at", new Date().toISOString())
    .single();

  if (error) {
    throw new Error(
      `Failed to load product: ${error.message}`,
    );
  }

  return mapProduct(data);
}
