import {
  Customer,
  Payment,
  PayoutStatus,
  Price,
  Subscription,
  findCustomer,
  findCustomerByVendorId,
  findPaymentByVendorId,
  findPrice,
  findPriceByVendorId,
  findProductByVendorId,
  findSubscriptionByVendorId,
  recordPayment,
  recordPayout,
  recordRefund,
  upsertCustomer,
  upsertPrice,
  upsertProduct,
  upsertSubscription,
} from "@elements/billing";
import { StripeError, stripeGet, stripeList } from "./client";
import { currencyOf, payoutStatusOf, priceIntervalOf, subscriptionStatusOf } from "./words";
import {
  StripeBalanceTransaction,
  StripeCharge,
  StripeCheckoutSession,
  StripeCustomer,
  StripeInvoice,
  StripePaymentIntent,
  StripePayout,
  StripePrice,
  StripeProduct,
  StripeRefund,
  StripeSubscription,
} from "./models";

/**
 * Each function here writes one Stripe object to billing through the
 * functions billing exports, and returns whether it added a record. All of
 * them can be given the same object again: the row is kept as it is or
 * brought up to date, and no payment, refund or payout is recorded twice.
 */

/** The vendor name on every row this package writes. */
export const VENDOR = "stripe";

/* Stripe gives a time as seconds since 1970. */
function toDate(seconds: number): Date {
  return new Date(seconds * 1000);
}

function toDateOrNull(seconds: number | null | undefined): Date | null {
  return seconds ? toDate(seconds) : null;
}

/* The billing row with an id, or undefined when the id names none. An id
   from Stripe metadata is only as good as whoever wrote the metadata. */
function customerWithId(id: string | undefined): Customer | undefined {
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
    return undefined;
  }

  try {
    return findCustomer(id);
  } catch {
    return undefined;
  }
}

function priceWithId(id: string | undefined): Price | undefined {
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
    return undefined;
  }

  try {
    return findPrice(id);
  } catch {
    return undefined;
  }
}

/**
 * Writes a Stripe customer. A customer whose metadata names a billing
 * customer, as `checkout` sets it, is put on that row.
 *
 * @server
 */
export function saveCustomer(customer: StripeCustomer): boolean {
  const known = findCustomerByVendorId(VENDOR, customer.id);
  const own = known ? undefined : customerWithId(customer.metadata?.billingCustomerId);

  upsertCustomer({
    id: own && own.vendorId === null ? own.id : undefined,
    vendor: VENDOR,
    vendorId: customer.id,
    email: customer.email ?? undefined,
    name: customer.name ?? undefined,
  });

  return !known && !own;
}

/* The billing customer for a Stripe customer id, read from Stripe when
   billing has not seen it. */
async function customerFor(vendorId: string): Promise<Customer> {
  const known = findCustomerByVendorId(VENDOR, vendorId);

  if (known) {
    return known;
  }

  const customer = await stripeGet<StripeCustomer>(`/v1/customers/${vendorId}`);

  if (customer.deleted) {
    return upsertCustomer({ vendor: VENDOR, vendorId });
  }

  saveCustomer(customer);

  return findCustomerByVendorId(VENDOR, vendorId) as Customer;
}

/** @server */
export function saveProduct(product: StripeProduct): boolean {
  const known = findProductByVendorId(VENDOR, product.id);

  upsertProduct({
    vendor: VENDOR,
    vendorId: product.id,
    name: product.name,
    active: product.active,
  });

  return !known;
}

/**
 * Writes a Stripe price, and its product first when billing has not seen
 * it. Billing tells that a product is recurring from its prices.
 *
 * @server
 */
export async function savePrice(price: StripePrice): Promise<boolean> {
  const known = findPriceByVendorId(VENDOR, price.id);
  let product = findProductByVendorId(VENDOR, price.product);

  if (!product) {
    saveProduct(await stripeGet<StripeProduct>(`/v1/products/${price.product}`));
    product = findProductByVendorId(VENDOR, price.product);
  }

  if (!product) {
    throw new Error(`@elements/billing-stripe: the product of price ${price.id} was not saved.`);
  }

  upsertPrice({
    vendor: VENDOR,
    vendorId: price.id,
    productId: product.id,
    amountCents: price.unit_amount ?? 0,
    currency: currencyOf(price.currency),
    interval: price.recurring ? priceIntervalOf(price.recurring.interval) : null,
    active: price.active,
  });

  return !known;
}

/**
 * Writes a Stripe subscription, with its customer and price first when
 * billing has not seen them. A subscription whose metadata names a billing
 * price, as `checkout` sets it, takes that price.
 *
 * @server
 */
export async function saveSubscription(subscription: StripeSubscription): Promise<boolean> {
  const known = findSubscriptionByVendorId(VENDOR, subscription.id);
  const customer = await customerFor(subscription.customer);
  const item = subscription.items.data[0];
  const stripePrice = item?.price;
  let price = priceWithId(subscription.metadata?.billingPriceId);

  if (!price && stripePrice) {
    await savePrice(stripePrice);
    price = findPriceByVendorId(VENDOR, stripePrice.id);
  }

  await upsertSubscription({
    vendor: VENDOR,
    vendorId: subscription.id,
    customerId: customer.id,
    priceId: price ? price.id : null,
    status: subscriptionStatusOf(subscription.status),
    startedAt: toDate(subscription.start_date ?? subscription.created),
    trialEndsAt: toDateOrNull(subscription.trial_end),
    currentPeriodEndsAt: toDateOrNull(subscription.current_period_end),
    canceledAt: toDateOrNull(subscription.canceled_at),
    endedAt: toDateOrNull(subscription.ended_at),
    quantity: item?.quantity,
  });

  return !known;
}

/* The billing subscription for a Stripe subscription id, read from Stripe
   when billing has not seen it. */
async function subscriptionFor(vendorId: string): Promise<Subscription | undefined> {
  const known = findSubscriptionByVendorId(VENDOR, vendorId);

  if (known) {
    return known;
  }

  await saveSubscription(await stripeGet<StripeSubscription>(`/v1/subscriptions/${vendorId}`));

  return findSubscriptionByVendorId(VENDOR, vendorId);
}

/* What to ask Stripe to put inside a charge: the balance transaction has
   the fee and the net, and the invoice has the tax and the subscription. */
export const CHARGE_EXPAND = ["balance_transaction", "invoice"];

function expanded<T>(value: string | T | null): T | undefined {
  if (value && typeof value === "object") {
    return value as T;
  }

  return undefined;
}

/**
 * Records a charge as a payment, once. The charge must come with its
 * balance transaction and invoice expanded, because the fee is on the
 * balance transaction, and billing's `onPaid` is called with gross, fee and
 * net. A charge that did not succeed, or whose balance transaction Stripe
 * has not made yet, is left for a later event or import.
 *
 * @server
 */
export async function saveCharge(charge: StripeCharge): Promise<boolean> {
  const balance = expanded<StripeBalanceTransaction>(charge.balance_transaction);

  if (charge.status !== "succeeded" || !balance) {
    return false;
  }

  if (findPaymentByVendorId(VENDOR, charge.id)) {
    return false;
  }

  const invoice = expanded<StripeInvoice>(charge.invoice);
  const customer = charge.customer ? await customerFor(charge.customer) : undefined;
  const subscription = invoice?.subscription ? await subscriptionFor(invoice.subscription) : undefined;

  // The balance transaction is in the account's own currency. When the
  // buyer paid in another one, its amount is the gross in that currency.
  // Billing works out the net as gross less fee, which is the net Stripe
  // has on the balance transaction.
  const result = await recordPayment({
    vendor: VENDOR,
    vendorId: charge.id,
    customerId: customer ? customer.id : null,
    subscriptionId: subscription ? subscription.id : null,
    occurredAt: toDate(charge.created),
    grossCents: balance.currency === charge.currency ? charge.amount : balance.amount,
    feeCents: balance.fee,
    taxCents: balance.currency === charge.currency ? invoice?.tax ?? 0 : 0,
    currency: currencyOf(balance.currency),
    description: charge.description ?? (invoice?.number ? `Invoice ${invoice.number}` : ""),
  });

  return result.isNew;
}

/**
 * Reads a charge from Stripe with its fee and records it, once.
 *
 * @server
 */
export async function saveChargeWithId(chargeId: string): Promise<boolean> {
  if (findPaymentByVendorId(VENDOR, chargeId)) {
    return false;
  }

  return await saveCharge(await stripeGet<StripeCharge>(`/v1/charges/${chargeId}`, { expand: CHARGE_EXPAND }));
}

/**
 * Reads a subscription from Stripe and writes it as it is now.
 *
 * @server
 */
export async function saveSubscriptionWithId(subscriptionId: string): Promise<void> {
  await saveSubscription(await stripeGet<StripeSubscription>(`/v1/subscriptions/${subscriptionId}`));
}

/**
 * Reads an invoice from Stripe and writes its subscription and its charge.
 *
 * @server
 */
export async function saveInvoiceWithId(invoiceId: string): Promise<void> {
  const invoice = await stripeGet<StripeInvoice>(`/v1/invoices/${invoiceId}`);

  if (invoice.subscription) {
    await saveSubscriptionWithId(invoice.subscription);
  }

  if (invoice.charge) {
    await saveChargeWithId(invoice.charge);
  }
}

/* A checkout session names the billing customer it was started for in
   client_reference_id. When that customer has no Stripe id yet, it is given
   the session's, so the subscription that follows is written to the row
   that has the app's userId. */
function tieCustomer(session: StripeCheckoutSession): void {
  if (!session.customer || findCustomerByVendorId(VENDOR, session.customer)) {
    return;
  }

  const own = customerWithId(session.client_reference_id ?? undefined);

  if (own && own.vendorId === null) {
    upsertCustomer({ id: own.id, vendor: VENDOR, vendorId: session.customer });
  }
}

/**
 * Writes what a finished checkout session made: its subscription with the
 * subscription's customer and price, and its payment. The webhook and
 * `confirmCheckout` both call it, in either order and any number of times.
 *
 * @server
 */
export async function saveCheckoutSession(session: StripeCheckoutSession): Promise<void> {
  tieCustomer(session);

  if (session.subscription) {
    await saveSubscriptionWithId(session.subscription);
  }

  if (session.invoice) {
    await saveInvoiceWithId(session.invoice);
  }

  if (session.payment_intent) {
    const intent = await stripeGet<StripePaymentIntent>(`/v1/payment_intents/${session.payment_intent}`);

    if (intent.latest_charge) {
      await saveChargeWithId(intent.latest_charge);
    }
  }
}

/* The payment a refund belongs to, recorded first when billing has not
   seen its charge. */
async function paymentFor(chargeId: string): Promise<Payment | undefined> {
  await saveChargeWithId(chargeId);

  return findPaymentByVendorId(VENDOR, chargeId);
}

/**
 * Records a refund, once. The refund comes with its balance transaction
 * expanded when Stripe gave part of its fee back: that fee is negative
 * there. A refund that did not succeed is left out.
 *
 * @server
 */
export async function saveRefund(refund: StripeRefund): Promise<boolean> {
  if (!refund.charge || (refund.status !== null && refund.status !== "succeeded")) {
    return false;
  }

  const payment = await paymentFor(refund.charge);

  if (!payment) {
    return false;
  }

  const balance = expanded<StripeBalanceTransaction>(refund.balance_transaction);

  const result = await recordRefund({
    vendor: VENDOR,
    vendorId: refund.id,
    paymentId: payment.id,
    occurredAt: toDate(refund.created),
    amountCents: refund.amount,
    feeRefundedCents: balance && balance.fee < 0 ? -balance.fee : 0,
  });

  return result.isNew;
}

/**
 * Reads the refunds of a charge from Stripe and records each one, once.
 *
 * @server
 */
export async function saveRefundsOfCharge(chargeId: string): Promise<number> {
  const refunds = await stripeList<StripeRefund>("/v1/refunds", {
    charge: chargeId,
    expand: ["data.balance_transaction"],
  });

  let added = 0;

  for (const refund of refunds) {
    if (await saveRefund(refund)) {
      added += 1;
    }
  }

  return added;
}

/**
 * Records a payout that reached the bank, once. A payout in any other
 * status is left for the event that says it was paid.
 *
 * @server
 */
export async function savePayout(payout: StripePayout): Promise<boolean> {
  const status = payoutStatusOf(payout.status);

  if (status !== PayoutStatus.Paid) {
    return false;
  }

  const result = await recordPayout({
    vendor: VENDOR,
    vendorId: payout.id,
    occurredAt: toDate(payout.created),
    arrivalOn: payout.arrival_date ? toDate(payout.arrival_date).toISOString().slice(0, 10) : null,
    amountCents: payout.amount,
    currency: currencyOf(payout.currency),
    status,
  });

  return result.isNew;
}

/** Whether an error is Stripe saying it has no such object. */
export function isMissing(error: unknown): boolean {
  return error instanceof StripeError && error.status === 404;
}
