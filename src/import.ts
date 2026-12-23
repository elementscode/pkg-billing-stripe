import { StripeNotReadyError, StripeParams, stripeEach } from "./client";
import {
  ImportCounts,
  ImportOptions,
  StripeCharge,
  StripeCustomer,
  StripePayout,
  StripePrice,
  StripeProduct,
  StripeRefund,
  StripeSubscription,
} from "./models";
import {
  saveCharge,
  saveCustomer,
  savePayout,
  savePrice,
  saveProduct,
  saveRefund,
  saveSubscription,
} from "./records";

/* Adds one to a count when `save` added a record. A charge or a refund that
   Stripe has not finished is counted as not ready and the import goes on:
   nothing marks it as done, so the next import, or the webhook event Stripe
   sends again, records it. */
async function count(counts: ImportCounts, kind: keyof ImportCounts, save: () => boolean | Promise<boolean>) {
  try {
    if (await save()) {
      counts[kind] += 1;
    }
  } catch (error) {
    if (!(error instanceof StripeNotReadyError)) {
      throw error;
    }

    counts.notReady += 1;
  }
}

/**
 * Reads the account's history from Stripe and records it in billing:
 * customers, products, prices, subscriptions, payments, refunds and
 * payouts, in that order. Each kind is read one page of 100 at a time, the
 * newest first as Stripe lists it, and a page is recorded before the next
 * one is read. A charge is read with its balance transaction, so each
 * payment has gross, fee and net.
 *
 * It can be run again at any time. A record billing already has is not
 * recorded again and calls no hook, and the counts returned are of the
 * records this run added. `notReady` counts the charges and refunds Stripe
 * has not finished, which a later run records. It only reads from Stripe,
 * so a restricted key with read access is enough.
 *
 * @server
 */
export async function importHistory(options: ImportOptions = {}): Promise<ImportCounts> {
  const counts: ImportCounts = {
    customers: 0,
    products: 0,
    prices: 0,
    subscriptions: 0,
    payments: 0,
    refunds: 0,
    payouts: 0,
    notReady: 0,
  };

  const since: StripeParams = options.since
    ? { created: { gte: Math.floor(options.since.getTime() / 1000) } }
    : {};

  await stripeEach<StripeCustomer>("/v1/customers", since, (customer) => {
    return count(counts, "customers", () => saveCustomer(customer));
  });

  await stripeEach<StripeProduct>("/v1/products", since, (product) => {
    return count(counts, "products", () => saveProduct(product));
  });

  await stripeEach<StripePrice>("/v1/prices", since, (price) => {
    return count(counts, "prices", () => savePrice(price));
  });

  // Without a status, Stripe leaves out the subscriptions that have ended.
  await stripeEach<StripeSubscription>("/v1/subscriptions", { ...since, status: "all" }, (subscription) => {
    return count(counts, "subscriptions", () => saveSubscription(subscription));
  });

  const chargeParams = { ...since, expand: ["data.balance_transaction", "data.invoice"] };

  await stripeEach<StripeCharge>("/v1/charges", chargeParams, (charge) => {
    return count(counts, "payments", () => saveCharge(charge));
  });

  await stripeEach<StripeRefund>("/v1/refunds", { ...since, expand: ["data.balance_transaction"] }, (refund) => {
    return count(counts, "refunds", () => saveRefund(refund));
  });

  await stripeEach<StripePayout>("/v1/payouts", since, (payout) => {
    return count(counts, "payouts", () => savePayout(payout));
  });

  return counts;
}
