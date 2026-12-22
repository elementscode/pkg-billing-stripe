import { StripeParams, stripeList } from "./client";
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

/**
 * Reads the account's whole history from Stripe and records it in billing:
 * customers, products, prices, subscriptions, payments, refunds and
 * payouts, each kind oldest first. A charge is read with its balance
 * transaction, so each payment has gross, fee and net.
 *
 * It can be run again at any time. A record billing already has is not
 * recorded again and calls no hook, and the counts returned are of the
 * records this run added. It only reads from Stripe, so a restricted key
 * with read access is enough.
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
  };

  const since: StripeParams = options.since
    ? { created: { gte: Math.floor(options.since.getTime() / 1000) } }
    : {};

  for (const customer of await stripeList<StripeCustomer>("/v1/customers", since)) {
    if (saveCustomer(customer)) {
      counts.customers += 1;
    }
  }

  for (const product of await stripeList<StripeProduct>("/v1/products", since)) {
    if (saveProduct(product)) {
      counts.products += 1;
    }
  }

  for (const price of await stripeList<StripePrice>("/v1/prices", since)) {
    if (await savePrice(price)) {
      counts.prices += 1;
    }
  }

  // Without a status, Stripe leaves out the subscriptions that have ended.
  for (const subscription of await stripeList<StripeSubscription>("/v1/subscriptions", { ...since, status: "all" })) {
    if (await saveSubscription(subscription)) {
      counts.subscriptions += 1;
    }
  }

  const charges = await stripeList<StripeCharge>("/v1/charges", {
    ...since,
    expand: ["data.balance_transaction", "data.invoice"],
  });

  for (const charge of charges) {
    if (await saveCharge(charge)) {
      counts.payments += 1;
    }
  }

  const refunds = await stripeList<StripeRefund>("/v1/refunds", {
    ...since,
    expand: ["data.balance_transaction"],
  });

  for (const refund of refunds) {
    if (await saveRefund(refund)) {
      counts.refunds += 1;
    }
  }

  for (const payout of await stripeList<StripePayout>("/v1/payouts", since)) {
    if (await savePayout(payout)) {
      counts.payouts += 1;
    }
  }

  return counts;
}
