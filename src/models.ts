/**
 * The parts of Stripe's objects this package reads, as Stripe API version
 * 2024-06-20 returns them. Every request names that version, so the shapes
 * here do not change when the account's default version does.
 */

/** An id, or the whole object when the request asked to expand it. */
export type Expandable<T> = string | T | null;

export interface StripeList<T> {
  data: T[];
  has_more: boolean;
}

export interface StripeCustomer {
  id: string;
  created: number;
  email: string | null;
  name: string | null;
  deleted?: boolean;
  metadata?: Record<string, string>;
}

export interface StripeProduct {
  id: string;
  created: number;
  name: string;
  active: boolean;
  description?: string | null;
  marketing_features?: { name?: string }[];
}

export interface StripePrice {
  id: string;
  created: number;
  product: string;
  unit_amount: number | null;
  currency: string;
  active: boolean;
  recurring: { interval: string } | null;
}

/**
 * status is one of the eight words subscriptionStatusOf maps to billing's
 * status. start_date, trial_end, ended_at and the other times are Unix seconds.
 * trial_end is null with no trial, and ended_at is null until the
 * subscription has ended. An item of a metered price has no quantity.
 */
export interface StripeSubscription {
  id: string;
  created: number;
  customer: string;
  status: string;
  start_date: number | null;
  trial_end: number | null;
  current_period_end: number | null;
  canceled_at: number | null;
  ended_at: number | null;
  metadata?: Record<string, string>;
  items: { data: { price: StripePrice; quantity?: number }[] };
}

export interface StripeBalanceTransaction {
  id: string;
  amount: number;
  fee: number;
  net: number;
  currency: string;
}

export interface StripeInvoice {
  id: string;
  charge: string | null;
  subscription: string | null;
  tax: number | null;
  number: string | null;
}

export interface StripeCharge {
  id: string;
  created: number;
  amount: number;
  currency: string;
  status: string;
  description: string | null;
  customer: string | null;
  invoice: Expandable<StripeInvoice>;
  balance_transaction: Expandable<StripeBalanceTransaction>;
}

/**
 * amount is in currency, the currency of the charge. The balance
 * transaction is in the account's own currency, and its amount is negative.
 */
export interface StripeRefund {
  id: string;
  created: number;
  amount: number;
  currency: string;
  charge: string | null;
  status: string | null;
  balance_transaction: Expandable<StripeBalanceTransaction>;
}

export interface StripePayout {
  id: string;
  created: number;
  arrival_date: number | null;
  amount: number;
  currency: string;
  status: string;
}

/**
 * status is "open" until the buyer finishes, then "complete", and "expired"
 * for a session nobody finished. client_reference_id is the id of the
 * billing customer, as `checkout` sets it, and metadata.billingCustomerId
 * is the same id. Only the account's secret key writes metadata.
 */
export interface StripeCheckoutSession {
  id: string;
  url: string | null;
  status?: string | null;
  client_reference_id?: string | null;
  metadata?: { [name: string]: string } | null;
  customer: string | null;
  subscription: string | null;
  payment_intent: string | null;
  invoice: string | null;
}

/** A session of Stripe's billing portal. url is where to send the customer. */
export interface StripePortalSession {
  id: string;
  url: string;
}

/**
 * What `checkout` takes: the signed-in user, the billing price they chose,
 * and where Stripe sends them afterwards. successUrl is given
 * `session_id={CHECKOUT_SESSION_ID}` when it does not name the session
 * itself, and Stripe puts the session's id there. trialDays starts a
 * subscription with a trial of that many days, and null or left out starts
 * none. The request billing's `checkout` hook is given has the product's
 * trialDays, so an app that spreads the request gives Stripe the trial
 * billing shows on its pages.
 */
export interface CheckoutInput {
  userId: string;
  email: string;
  name?: string;
  priceId: string;
  successUrl: string;
  cancelUrl: string;
  quantity?: number;
  trialDays?: number | null;
}

export interface StripePaymentIntent {
  id: string;
  latest_charge: string | null;
}

/** An event as Stripe posts it to the webhook. */
export interface StripeEvent {
  id: string;
  type: string;
  data: { object: { id: string } & Record<string, unknown> };
}

/**
 * How far a Stripe refund has got. Succeeded is money back to the buyer,
 * Waiting is a refund Stripe has not finished, and Failed is a refund that
 * returned no money.
 */
export enum RefundProgress {
  Succeeded = "succeeded",
  Waiting = "waiting",
  Failed = "failed",
}

/**
 * How many records of each kind an import added. notReady is the charges
 * and refunds Stripe has not finished, which the next import reads again.
 */
export interface ImportCounts {
  customers: number;
  products: number;
  prices: number;
  subscriptions: number;
  payments: number;
  refunds: number;
  payouts: number;
  notReady: number;
}

/** What importHistory takes. since leaves out records made before it. */
export interface ImportOptions {
  since?: Date;
}

/** What a request to Stripe sends, as `fetch` takes it. */
export interface StripeRequest {
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** The parts of a `fetch` response this package reads. */
export interface StripeResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}
