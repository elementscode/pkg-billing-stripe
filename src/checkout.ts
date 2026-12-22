import { getAppUrl } from "@elements/app";
import { CheckoutRequest, upsertCustomer } from "@elements/billing";
import { StripeParams, stripePost } from "./client";
import { stripeOptions } from "./configure";
import { StripeCheckoutSession, StripeCustomer } from "./models";
import { VENDOR } from "./records";

/* The Stripe customer of a billing customer, made in Stripe the first time
   that customer checks out. Its metadata names the billing customer. */
async function stripeCustomerId(request: CheckoutRequest): Promise<string> {
  const customer = request.customer;

  if (customer.vendor === VENDOR && customer.vendorId !== "") {
    return customer.vendorId;
  }

  const made = await stripePost<StripeCustomer>("/v1/customers", {
    email: customer.email || undefined,
    name: customer.name || undefined,
    metadata: { billingCustomerId: customer.id },
  });

  upsertCustomer({ id: customer.id, vendor: VENDOR, vendorId: made.id });

  return made.id;
}

/* The line a buyer pays for. A price that came from Stripe is named by its
   id there. A price the app made is sent inline, so nobody copies it into
   the Stripe dashboard. */
function lineItem(request: CheckoutRequest): StripeParams {
  const price = request.price;
  const quantity = request.quantity ?? 1;

  if (price.vendor === VENDOR && price.vendorId !== "") {
    return { price: price.vendorId, quantity };
  }

  return {
    quantity,
    price_data: {
      currency: price.currency,
      unit_amount: price.amountCents,
      product_data: { name: request.product.name },
      recurring: price.interval ? { interval: price.interval } : undefined,
    },
  };
}

/**
 * Creates a Stripe Checkout Session for a price and a customer and returns
 * its URL. Pass it to billing as the `checkout` hook. A price with an
 * interval starts a subscription, and any other price is paid once.
 *
 * @server
 */
export async function checkout(request: CheckoutRequest): Promise<string> {
  const appUrl = stripeOptions().appUrl || getAppUrl();
  const metadata = { billingCustomerId: request.customer.id, billingPriceId: request.price.id };
  const recurring = request.price.interval !== null;

  const session = await stripePost<StripeCheckoutSession>("/v1/checkout/sessions", {
    mode: recurring ? "subscription" : "payment",
    customer: await stripeCustomerId(request),
    client_reference_id: request.customer.id,
    line_items: [lineItem(request)],
    success_url: request.successUrl ?? `${appUrl}/`,
    cancel_url: request.cancelUrl ?? `${appUrl}/`,
    metadata,
    subscription_data: recurring ? { metadata } : undefined,
    payment_intent_data: recurring ? undefined : { metadata },
  });

  if (!session.url) {
    throw new Error("@elements/billing-stripe: Stripe made a checkout session with no URL.");
  }

  return session.url;
}
