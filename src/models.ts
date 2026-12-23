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

export interface StripeRefund {
  id: string;
  created: number;
  amount: number;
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

export interface StripeCheckoutSession {
  id: string;
  url: string | null;
  customer: string | null;
  subscription: string | null;
  payment_intent: string | null;
  invoice: string | null;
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

/** How many records of each kind an import added. */
export interface ImportCounts {
  customers: number;
  products: number;
  prices: number;
  subscriptions: number;
  payments: number;
  refunds: number;
  payouts: number;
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
