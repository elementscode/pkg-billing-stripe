import { customerFor } from "@elements/billing";
import { stripePost } from "./client";
import { requireConfigured } from "./configure";
import { StripePortalSession } from "./models";
import { VENDOR } from "./records";

/**
 * The user has no customer in Stripe: they have never started a checkout.
 * `portalUrl` throws it, so an app can catch it and send the user to its
 * pricing page instead.
 */
export class NoStripeCustomerError extends Error {
  constructor() {
    super("@elements/billing-stripe: this user has no Stripe customer, so there is no billing portal to open.");
    this.name = "NoStripeCustomerError";
  }
}

/**
 * Makes a session of Stripe's billing portal for one of the app's users and
 * returns its URL. In the portal the user changes their card, cancels or
 * changes their subscription, and reads their invoices. returnUrl is where
 * the portal's back link goes. The URL is for one visit: make a new one
 * each time the user asks.
 *
 * With no Stripe key set it throws a StripeNotConfiguredError, and for a
 * user who has no Stripe customer a NoStripeCustomerError.
 *
 * @server
 */
export async function portalUrl(userId: string, returnUrl: string): Promise<string> {
  requireConfigured();

  const customer = customerFor(userId);

  if (!customer || customer.vendor !== VENDOR || !customer.vendorId) {
    throw new NoStripeCustomerError();
  }

  // This request has no idempotency key. Stripe answers a key it has seen
  // with the session the first request made, and that session's URL is for
  // one visit, so a key would give the user a URL they have already used.
  const session = await stripePost<StripePortalSession>("/v1/billing_portal/sessions", {
    customer: customer.vendorId,
    return_url: returnUrl,
  });

  return session.url;
}
