import { NotFoundError } from "@elements/app";
import {
  Customer,
  Payment,
  PayoutStatus,
  Price,
  Subscription,
  changePayoutStatus,
  findCustomer,
  findCustomerByVendorId,
  findPaymentByVendorId,
  findPayoutByVendorId,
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
import { StripeNotReadyError, stripeGet, stripeList } from "./client";
import { currencyOf, payoutStatusOf, priceIntervalOf, refundProgressOf, subscriptionStatusOf } from "./words";
import {
  RefundProgress,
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

/* A uuid as billing writes one: 8, 4, 4, 4 and 12 hex digits with a hyphen
   between each group. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* The billing row with an id, or undefined when the id names none. An id
   from Stripe metadata is only as good as whoever wrote the metadata, so an
   id that is not a uuid is given to no query: these run inside the
   transaction of an event, and a statement Postgres refuses there fails
   every statement after it. Billing's find functions throw a NotFoundError
   for a uuid of no row, after a select that ran and returned no row. Only
   that error is taken as undefined, and an error from Postgres is thrown
   on. */
function customerWithId(id: string | undefined): Customer | undefined {
  if (!id || !UUID.test(id)) {
    return undefined;
  }

  try {
    return findCustomer(id);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return undefined;
    }

    throw error;
  }
}

function priceWithId(id: string | undefined): Price | undefined {
  if (!id || !UUID.test(id)) {
    return undefined;
  }

  try {
    return findPrice(id);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return undefined;
    }

    throw error;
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

  // A tiered price, or one whose buyer names the amount, has no unit amount.
  // Billing has one amount for a price, so such a price cannot be stored.
  if (price.unit_amount === null || price.unit_amount === undefined) {
    throw new Error(`@elements/billing-stripe: the price ${price.id} has no unit amount, so billing cannot store it.`);
  }

  upsertPrice({
    vendor: VENDOR,
    vendorId: price.id,
    productId: product.id,
    amountCents: price.unit_amount,
    currency: currencyOf(price.currency),
    interval: price.recurring ? priceIntervalOf(price.recurring.interval) : null,
    active: price.active,
  });

  return !known;
}

/* Whether a billing price charges what a Stripe price charges: the same
   amount, in the same currency, at the same interval. */
function hasTermsOf(price: Price, billed: StripePrice): boolean {
  const interval = billed.recurring ? priceIntervalOf(billed.recurring.interval) : null;

  return price.amountCents === billed.unit_amount
    && price.currency === currencyOf(billed.currency)
    && price.interval === interval;
}

/**
 * Writes a Stripe subscription, with its customer and price first when
 * billing has not seen them. Its price is the billing price that has the
 * Stripe id of the item Stripe bills now, so a plan a user changes in the
 * billing portal is recorded as the plan they changed to. The metadata
 * `checkout` set names the price of the day the checkout started, and is
 * read only for an item whose Stripe price billing has no row for, and
 * only when the price it names has the item's amount, currency and
 * interval.
 *
 * @server
 */
export async function saveSubscription(subscription: StripeSubscription): Promise<boolean> {
  // Billing has one price and one quantity for a subscription. A
  // subscription with more items would be stored with part of its amount.
  if (subscription.items.data.length !== 1) {
    throw new Error(
      `@elements/billing-stripe: the subscription ${subscription.id} has ${subscription.items.data.length} items, ` +
      "and billing stores a subscription with one.",
    );
  }

  const known = findSubscriptionByVendorId(VENDOR, subscription.id);
  const customer = await customerFor(subscription.customer);
  const item = subscription.items.data[0];
  let price = findPriceByVendorId(VENDOR, item.price.id);

  if (!price) {
    const named = priceWithId(subscription.metadata?.billingPriceId);

    price = named && hasTermsOf(named, item.price) ? named : undefined;
  }

  if (!price) {
    await savePrice(item.price);
    price = findPriceByVendorId(VENDOR, item.price.id);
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
    quantity: item.quantity,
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
 * net. A charge that did not succeed is no payment and is left out. A
 * charge that succeeded and whose balance transaction Stripe has not made
 * yet throws a StripeNotReadyError, so its caller does not count the charge
 * as done.
 *
 * @server
 */
export async function saveCharge(charge: StripeCharge): Promise<boolean> {
  if (charge.status !== "succeeded") {
    return false;
  }

  if (findPaymentByVendorId(VENDOR, charge.id)) {
    return false;
  }

  const balance = expanded<StripeBalanceTransaction>(charge.balance_transaction);

  if (!balance) {
    throw new StripeNotReadyError(`Stripe has not made the balance transaction of the charge ${charge.id}`);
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
    description: charge.description ?? (invoice?.number ? `Invoice ${invoice.number}` : null),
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
   that has the app's userId.

   A session is tied only when its metadata names the same billing customer.
   `checkout` writes both with the secret key. A buyer who opens a Stripe
   Payment Link sets client_reference_id in the link's address and cannot
   set metadata, so a session from a link, with the id of another person's
   billing customer in it, ties nothing. */
function tieCustomer(session: StripeCheckoutSession): void {
  if (!session.customer || findCustomerByVendorId(VENDOR, session.customer)) {
    return;
  }

  const named = session.client_reference_id ?? undefined;

  if (!named || session.metadata?.billingCustomerId !== named) {
    return;
  }

  const own = customerWithId(named);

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
  await saveCheckoutSubscription(session);
  await saveCheckoutPayment(session);
}

/**
 * Writes the subscription a finished checkout session made, on the billing
 * customer the session was started for.
 *
 * @server
 */
export async function saveCheckoutSubscription(session: StripeCheckoutSession): Promise<void> {
  tieCustomer(session);

  if (session.subscription) {
    await saveSubscriptionWithId(session.subscription);
  }
}

/**
 * Records the payment of a finished checkout session. It throws a
 * StripeNotReadyError while Stripe has not made the balance transaction of
 * the session's charge.
 *
 * @server
 */
export async function saveCheckoutPayment(session: StripeCheckoutSession): Promise<void> {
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
 * expanded: the fee Stripe gave back is negative there, and so is the
 * refund's amount in the account's own currency. A refund that failed or
 * was canceled returned no money and is left out. A refund Stripe has not
 * finished throws a StripeNotReadyError, so its caller does not count the
 * refund as done.
 *
 * @server
 */
export async function saveRefund(refund: StripeRefund): Promise<boolean> {
  if (!refund.charge) {
    return false;
  }

  const progress = refundProgressOf(refund.status);

  if (progress === RefundProgress.Failed) {
    return false;
  }

  if (progress === RefundProgress.Waiting) {
    throw new StripeNotReadyError(`the refund ${refund.id} is ${refund.status} in Stripe`);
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
    amountCents: refundCents(refund, payment, balance),
    feeRefundedCents: balance && balance.fee < 0 ? -balance.fee : 0,
  });

  return result.isNew;
}

/* The refund's amount in the currency of its payment. A payment is stored
   in the account's own currency. When the buyer paid in another one, the
   refund's own amount is in the buyer's currency, and the amount in the
   account's currency is on the refund's balance transaction, as a negative
   number. */
function refundCents(refund: StripeRefund, payment: Payment, balance: StripeBalanceTransaction | undefined): number {
  if (currencyOf(refund.currency) === payment.currency) {
    return refund.amount;
  }

  if (!balance) {
    throw new StripeNotReadyError(`Stripe has not made the balance transaction of the refund ${refund.id}`);
  }

  return -balance.amount;
}

/**
 * Reads a refund from Stripe with its balance transaction and records it,
 * once.
 *
 * @server
 */
export async function saveRefundWithId(refundId: string): Promise<boolean> {
  return await saveRefund(await stripeGet<StripeRefund>(`/v1/refunds/${refundId}`, { expand: ["balance_transaction"] }));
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
 * Records a payout that reached the bank, once, and returns whether this
 * call added it. A payout billing has not recorded that is in any other
 * status is left for the event that says it was paid.
 *
 * A payout billing has recorded gets the status Stripe has for it now,
 * through billing's `changePayoutStatus`. Stripe can mark a payout paid and
 * mark it failed some days later, when the bank sends the money back.
 * Billing then calls the app's `onPayoutChanged` hook, where the app
 * reverses what it posted for the payout.
 *
 * @server
 */
export async function savePayout(payout: StripePayout): Promise<boolean> {
  const status = payoutStatusOf(payout.status);
  const recorded = findPayoutByVendorId(VENDOR, payout.id);

  if (recorded) {
    if (recorded.status !== status) {
      await changePayoutStatus(recorded.id, status);
    }

    return false;
  }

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
