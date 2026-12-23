import { Price, Product, findProduct, upsertPrice, upsertProduct } from "@elements/billing";
import { StripeParams, stripePost } from "./client";
import { isConfigured, isTestMode } from "./configure";
import { StripePrice, StripeProduct } from "./models";
import { VENDOR } from "./records";

/**
 * Billing's products and prices, written to Stripe. A product or price the
 * app made has no Stripe id until one of these functions makes it in
 * Stripe and saves the id on the billing row.
 */

/* A row that came from another vendor is not Stripe's to change. */
function checkVendor(vendor: string | null, what: string): void {
  if (vendor !== null && vendor !== VENDOR) {
    throw new Error(`@elements/billing-stripe: the ${what} belongs to the vendor "${vendor}", so it is not sent to Stripe.`);
  }
}

/* What Stripe is told about a product. Stripe clears a description or the
   feature list when it is sent as an empty value, and refuses an empty
   value on a new product, so a new product leaves them out. */
function productParams(product: Product, isNew: boolean): StripeParams {
  const params: StripeParams = {
    name: product.name,
    active: product.active,
    metadata: { billingProductId: product.id },
  };

  if (product.description !== null) {
    params.description = product.description;
  }
  else if (!isNew) {
    params.description = "";
  }

  if (product.features.length > 0) {
    params.marketing_features = product.features.map((name) => ({ name }));
  }
  else if (!isNew) {
    params.marketing_features = "";
  }

  return params;
}

/**
 * Makes a billing product in Stripe, or brings the Stripe product up to
 * date with its name, description, features and whether it is active.
 * Returns the billing product, which has its Stripe id.
 *
 * @server
 */
export async function productInStripe(product: Product): Promise<Product> {
  checkVendor(product.vendor, "product");

  if (product.vendorId) {
    await stripePost<StripeProduct>(`/v1/products/${product.vendorId}`, productParams(product, false));

    return product;
  }

  // The key is the billing row's id, so a request sent again for the same
  // row, after a failure or at the same moment, makes one Stripe product.
  const made = await stripePost<StripeProduct>(
    "/v1/products",
    productParams(product, true),
    `billing-product-${product.id}`,
  );

  return upsertProduct({ id: product.id, name: product.name, vendor: VENDOR, vendorId: made.id });
}

/**
 * Makes a billing price in Stripe, and its product first when Stripe does
 * not have it. A price Stripe already has is only archived or restored
 * there, because Stripe never changes the amount of a price. Returns the
 * billing price, which has its Stripe id.
 *
 * @server
 */
export async function priceInStripe(price: Price): Promise<Price> {
  checkVendor(price.vendor, "price");

  if (price.vendorId) {
    await stripePost<StripePrice>(`/v1/prices/${price.vendorId}`, { active: price.active });

    return price;
  }

  let product = findProduct(price.productId);

  if (!product.vendorId) {
    product = await productInStripe(product);
  }

  const params = {
    product: product.vendorId as string,
    unit_amount: price.amountCents,
    currency: price.currency.toLowerCase(),
    recurring: price.interval ? { interval: price.interval } : undefined,
    active: price.active,
    metadata: { billingPriceId: price.id },
  };

  const made = await stripePost<StripePrice>("/v1/prices", params, `billing-price-${price.id}`);

  return upsertPrice({
    id: price.id,
    productId: price.productId,
    amountCents: price.amountCents,
    vendor: VENDOR,
    vendorId: made.id,
  });
}

/**
 * Billing's `onProductSaved` hook: writes a product that was saved on
 * billing's products page through to Stripe. With no Stripe key set it does
 * nothing, and the product is made in Stripe by the first checkout of one
 * of its prices.
 *
 * @server
 */
export async function pushProduct(product: Product): Promise<void> {
  if (isConfigured()) {
    await productInStripe(product);
  }
}

/**
 * Billing's `onPriceSaved` hook: writes a price that was added, archived or
 * restored on billing's products page through to Stripe. With no Stripe
 * key set it does nothing, and the price is made in Stripe by its first
 * checkout.
 *
 * @server
 */
export async function pushPrice(price: Price): Promise<void> {
  if (isConfigured()) {
    await priceInStripe(price);
  }
}

/* The Stripe dashboard of the key's mode. */
function dashboard(): string {
  return isTestMode() ? "https://dashboard.stripe.com/test" : "https://dashboard.stripe.com";
}

/**
 * Billing's `productUrl` hook: the page of a product in the Stripe
 * dashboard, in test mode for a test key, or null for a product Stripe does
 * not have.
 *
 * @server
 */
export function productUrl(product: Product): string | null {
  if (!isConfigured() || product.vendor !== VENDOR || !product.vendorId) {
    return null;
  }

  return `${dashboard()}/products/${product.vendorId}`;
}

/**
 * Billing's `priceUrl` hook: the page of a price in the Stripe dashboard,
 * or null for a price Stripe does not have.
 *
 * @server
 */
export function priceUrl(price: Price): string | null {
  if (!isConfigured() || price.vendor !== VENDOR || !price.vendorId) {
    return null;
  }

  return `${dashboard()}/prices/${price.vendorId}`;
}
