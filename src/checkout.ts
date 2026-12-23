import { ValidationError, db } from "@elements/app";
import {
  Customer,
  findPrice,
  findProduct,
  listCustomerActivity,
  listSubscriptions,
  upsertCustomer,
} from "@elements/billing";
import { createHash } from "#crypto";
import { priceInStripe } from "./catalog";
import { StripeError, StripeNotReadyError, StripeParams, encodeParams, stripeGet, stripePost } from "./client";
import { requireConfigured } from "./configure";
import { CheckoutInput, StripeCheckoutSession, StripeCustomer } from "./models";
import { VENDOR, saveCheckoutPayment, saveCheckoutSubscription } from "./records";

/* What Stripe replaces with the session's id in a success URL. */
const SESSION_ID = "{CHECKOUT_SESSION_ID}";

/* The ids Stripe gives a checkout session. Anything else is not sent to
   Stripe as part of a path. */
const SESSION = /^cs_[A-Za-z0-9_]+$/;

/* The Stripe customer of a billing customer, made in Stripe the first time
   that customer checks out. Its metadata names the billing customer. */
async function stripeCustomerId(customer: Customer): Promise<string> {
  if (customer.vendor === VENDOR && customer.vendorId) {
    return customer.vendorId;
  }

  // Two checkouts one user starts at the same moment both get here. The
  // key makes Stripe answer both with one customer.
  const params = {
    email: customer.email || undefined,
    name: customer.name || undefined,
    metadata: { billingCustomerId: customer.id },
  };

  const made = await stripePost<StripeCustomer>("/v1/customers", params, `billing-customer-${customer.id}`);

  upsertCustomer({ id: customer.id, vendor: VENDOR, vendorId: made.id });

  return made.id;
}

/* A success URL that names the session, so the page the buyer lands on can
   pass the session's id to confirmCheckout. */
function withSessionId(url: string): string {
  if (url.includes(SESSION_ID)) {
    return url;
  }

  return `${url}${url.includes("?") ? "&" : "?"}session_id=${SESSION_ID}`;
}

/**
 * The idempotency key of a request that makes a checkout session: a hash of
 * the request's values and of how many subscriptions, payments and refunds
 * billing has for the customer. The same checkout started twice, by a
 * second press of the button or by a request sent again after a failure,
 * has the same key, so Stripe answers both with one session. When the buyer
 * finishes a session, billing records its subscription or its payment, the
 * count changes, and the next checkout of the same price gets a new
 * session.
 *
 * @server
 */
function sessionKey(params: StripeParams, customerId: string): string {
  const recorded = listSubscriptions(customerId).length + listCustomerActivity(customerId).length;
  const digest = createHash("sha256").update(`${encodeParams(params)}#${recorded}`).digest("hex");

  return `billing-checkout-${digest}`;
}

/**
 * Starts a checkout of a billing price for a signed-in user and returns the
 * Stripe Checkout URL to send them to. The user becomes a billing customer
 * with their userId, and that customer is made in Stripe once and used
 * again after that. The subscription Stripe makes is written to that
 * customer, so `currentPlan(userId)` answers with it. A price with an
 * interval starts a subscription, and any other price is paid once. A price
 * Stripe does not have yet is made there first, with its product, and the
 * Stripe ids are saved on the billing rows.
 *
 * A price or product that was archived is refused. With no Stripe key set
 * it throws a StripeNotConfiguredError and writes nothing.
 *
 * @server
 */
export async function checkout(input: CheckoutInput): Promise<string> {
  requireConfigured();

  const chosen = findPrice(input.priceId);
  const product = findProduct(chosen.productId);

  if (!chosen.active || !product.active) {
    throw new ValidationError("That price is no longer sold.");
  }

  const customer = upsertCustomer({
    userId: input.userId,
    email: input.email,
    name: input.name,
  });

  const metadata = { billingCustomerId: customer.id, billingPriceId: chosen.id };
  const recurring = chosen.interval !== null;
  // A price Stripe has is named by its id there. Any other is made first.
  const known = chosen.vendor === VENDOR && chosen.vendorId !== null;
  const price = known ? chosen : await priceInStripe(chosen);

  const params: StripeParams = {
    mode: recurring ? "subscription" : "payment",
    customer: await stripeCustomerId(customer),
    client_reference_id: customer.id,
    line_items: [{ price: price.vendorId as string, quantity: input.quantity ?? 1 }],
    success_url: withSessionId(input.successUrl),
    cancel_url: input.cancelUrl,
    metadata,
    subscription_data: recurring ? { metadata, trial_period_days: input.trialDays || undefined } : undefined,
    payment_intent_data: recurring ? undefined : { metadata },
  };

  const session = await stripePost<StripeCheckoutSession>(
    "/v1/checkout/sessions",
    params,
    sessionKey(params, customer.id),
  );

  if (!session.url) {
    throw new Error("@elements/billing-stripe: Stripe made a checkout session with no URL.");
  }

  return session.url;
}

/**
 * Reads a checkout session from Stripe and, when the buyer finished it,
 * records its subscription and payment now. Returns whether the session was
 * finished. The page the buyer lands on after a checkout calls it with the
 * `session_id` of its URL, so the user's plan is there without waiting for
 * the webhook, and on a machine Stripe's webhook cannot reach. A payment
 * whose fee Stripe has not worked out yet is not recorded by this call: the
 * webhook or the next import records it. It writes
 * only what it reads back from Stripe, and the webhook writes the same
 * rows, so calling both, in either order and any number of times, records
 * everything once.
 *
 * An id that is not a session's, or that Stripe does not know, returns
 * false.
 *
 * @server
 */
export async function confirmCheckout(sessionId: string): Promise<boolean> {
  requireConfigured();

  if (!SESSION.test(sessionId)) {
    return false;
  }

  let session: StripeCheckoutSession;

  try {
    session = await stripeGet<StripeCheckoutSession>(`/v1/checkout/sessions/${sessionId}`);
  } catch (error) {
    if (error instanceof StripeError && error.status === 404) {
      return false;
    }

    throw error;
  }

  if (session.status !== "complete") {
    return false;
  }

  await db.tx(async () => {
    await saveCheckoutSubscription(session);
  });

  // Stripe makes a charge's balance transaction, which has the fee, a short
  // time after the buyer pays. Until then the payment is left to the
  // webhook, which Stripe sends again until the payment is recorded.
  try {
    await db.tx(async () => {
      await saveCheckoutPayment(session);
    });
  } catch (error) {
    if (!(error instanceof StripeNotReadyError)) {
      throw error;
    }
  }

  return true;
}
