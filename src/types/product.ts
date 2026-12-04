import type { Currency } from "../lib/commerce";

export type Product = {
  id: string;

  name: string;

  description: string;

  price: number;

  currency: Currency;

  imageUrl: string;

  stock: number;

  category: string;
};
