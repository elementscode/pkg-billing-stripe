import { test, equal } from "@elements/app";
import {
  Payment,
  PaymentState,
  PayoutStatus,
  PriceInterval,
  ProductKind,
  Subscription,
  SubscriptionStatus,
  configure as configureBilling,
  findCustomerByVendorId,
  findPaymentByVendorId,
  findSubscriptionByVendorId,
  listCustomers,
  listPayments,
  listPayouts,
  listPrices,
  listProducts,
  listRefunds,
  listSubscriptions,
  upsertCustomer,
  upsertPrice,
  upsertProduct,
} from "@elements/billing";
import { checkout } from "./checkout";
import { configure } from "./configure";
import { importHistory } from "./import";
import { StripeEvent, StripeRequest, StripeResponse } from "./models";
import { signPayload, verifySignature } from "./signature";
import { handleEvent, receiveWebhook } from "./webhook";
import { currencyOf, payoutStatusOf, priceIntervalOf, subscriptionStatusOf } from "./words";

/** The message of what the call throws, or "" when it throws nothing. */
function thrown(call: () => string | null): string {
  try {
    call();
  } catch (error) {
    return (error as Error).message;
  }

  return "";
}

/* Recorded Stripe objects, in the shape API version 2024-06-20 returns.
   Every value is invented. */

const CUSTOMER = { id: "cus_A1", created: 1700000000, email: "ada@example.com", name: "Ada Example", metadata: {} };

const PRODUCT = { id: "prod_T1", created: 1700000100, name: "Team plan", active: true };

const PRICE = {
  id: "price_M1",
  created: 1700000200,
  product: "prod_T1",
  unit_amount: 5000,
  currency: "usd",
  active: true,
  recurring: { interval: "month" },
};

const SUBSCRIPTION = {
  id: "sub_S1",
  created: 1700000300,
  customer: "cus_A1",
  status: "active",
  start_date: 1700000300,
  trial_end: null,
  current_period_end: 1702592300,
  canceled_at: null,
  ended_at: null,
  metadata: {},
  items: { data: [{ price: PRICE, quantity: 1 }] },
};

/* A subscription for two that began with a fourteen day trial, was canceled
   at the end of its period, and ended twenty days after the request. */
const SUBSCRIPTION_FOR_TWO = {
  ...SUBSCRIPTION,
  id: "sub_S2",
  status: "canceled",
  trial_end: 1701209900,
  canceled_at: 1702000000,
  ended_at: 1703728000,
  items: { data: [{ price: PRICE, quantity: 2 }] },
};

const INVOICE = { id: "in_I1", charge: "ch_C1", subscription: "sub_S1", tax: 400, number: "INV-0001" };

/* The first charge pays the subscription's invoice. Stripe kept $1.87. */
const CHARGE = {
  id: "ch_C1",
  created: 1700000400,
  amount: 5400,
  currency: "usd",
  status: "succeeded",
  description: null,
  customer: "cus_A1",
  invoice: INVOICE,
  balance_transaction: { id: "txn_B1", amount: 5400, fee: 187, net: 5213, currency: "usd" },
};

/* The second charge is a one-time payment with no invoice. */
const CHARGE_2 = {
  id: "ch_C2",
  created: 1700000500,
  amount: 2000,
  currency: "usd",
  status: "succeeded",
  description: "Setup",
  customer: "cus_A1",
  invoice: null,
  balance_transaction: { id: "txn_B2", amount: 2000, fee: 88, net: 1912, currency: "usd" },
};

const FAILED_CHARGE = { ...CHARGE_2, id: "ch_C3", created: 1700000550, status: "failed", balance_transaction: null };

const REFUND = {
  id: "re_R1",
  created: 1700000600,
  amount: 2000,
  charge: "ch_C2",
  status: "succeeded",
  balance_transaction: { id: "txn_B3", amount: -2000, fee: 0, net: -2000, currency: "usd" },
};

const PAYOUT = {
  id: "po_P1",
  created: 1700000700,
  arrival_date: 1700092800,
  amount: 5213,
  currency: "usd",
  status: "paid",
};

/** One recorded answer: a status, headers and a JSON body. */
interface Recorded {
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
}

/** One request the fake Stripe received. */
interface Call {
  method: string;
  path: string;
  query: string;
  body: string;
  authorization: string;
}

/**
 * A stand-in for Stripe that answers from recorded responses and keeps the
 * requests it was sent. `answers` maps "METHOD /path" to an answer, to a
 * list of answers given in order, or to a function of the request.
 */
function fakeStripe(answers: Record<string, Recorded | Recorded[] | ((call: Call) => Recorded)>) {
  const calls: Call[] = [];

  async function fetch(url: string, request: StripeRequest): Promise<StripeResponse> {
    const rest = url.replace("https://api.stripe.com", "");
    const at = rest.indexOf("?");

    const call: Call = {
      method: request.method,
      path: at < 0 ? rest : rest.slice(0, at),
      query: at < 0 ? "" : decodeURIComponent(rest.slice(at + 1)),
      body: decodeURIComponent(request.body ?? ""),
      authorization: request.headers["Authorization"],
    };

    calls.push(call);

    const found = answers[`${call.method} ${call.path}`];

    if (!found) {
      return respond({ status: 404, body: { error: { message: `No such object: ${call.path}` } } });
    }

    if (typeof found === "function") {
      return respond(found(call));
    }

    if (Array.isArray(found)) {
      return respond(found.length > 1 ? found.shift() as Recorded : found[0]);
    }

    return respond(found);
  }

  return { calls, fetch };
}

function respond(recorded: Recorded): StripeResponse {
  const headers = recorded.headers ?? {};

  return {
    status: recorded.status ?? 200,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => recorded.body,
  };
}

function list(data: unknown[], hasMore: boolean = false): Recorded {
  return { body: { object: "list", data, has_more: hasMore } };
}

/* The answers for reading each recorded object by id. */
const BY_ID = {
  "GET /v1/customers/cus_A1": { body: CUSTOMER },
  "GET /v1/products/prod_T1": { body: PRODUCT },
  "GET /v1/subscriptions/sub_S1": { body: SUBSCRIPTION },
  "GET /v1/invoices/in_I1": { body: INVOICE },
  "GET /v1/charges/ch_C1": { body: CHARGE },
  "GET /v1/charges/ch_C2": { body: CHARGE_2 },
  "GET /v1/payouts/po_P1": { body: PAYOUT },
};

function event(id: string, type: string, objectId: string): StripeEvent {
  return { id, type, data: { object: { id: objectId } } };
}

/* Sets both packages up against a fake Stripe, and collects what billing's
   hooks were called with. */
function setUp(answers: Parameters<typeof fakeStripe>[0]) {
  const stripe = fakeStripe(answers);
  const paid: Payment[] = [];
  const changed: Subscription[] = [];

  configure(
    { secretKey: "sk_test_recorded", webhookSecret: "whsec_recorded", appUrl: "https://app.example.com" },
    { fetch: stripe.fetch },
  );

  configureBilling({}, {
    onPaid: (payment) => { paid.push(payment); },
    onSubscriptionChanged: (subscription) => { changed.push(subscription); },
  });

  return { stripe, paid, changed };
}

/* The tests are nested in one block so they run one after another: they
   share what configure() sets. */
test("billing-stripe", () => {
  test("signature", () => {
    const payload = JSON.stringify(event("evt_1", "charge.succeeded", "ch_C1"));
    const now = new Date("2026-12-22T12:00:00Z");

    test("a signature made with the secret is accepted", () => {
      equal(verifySignature(payload, signPayload(payload, "whsec_a", now), "whsec_a", now), true);
      equal(verifySignature(Buffer.from(payload), signPayload(payload, "whsec_a", now), "whsec_a", now), true);
    });

    test("a signature made with another secret is refused", () => {
      equal(verifySignature(payload, signPayload(payload, "whsec_b", now), "whsec_a", now), false);
    });

    test("a signature older than five minutes is refused", () => {
      const sixMinutesAgo = new Date(now.getTime() - 6 * 60 * 1000);
      const fourMinutesAgo = new Date(now.getTime() - 4 * 60 * 1000);

      equal(verifySignature(payload, signPayload(payload, "whsec_a", sixMinutesAgo), "whsec_a", now), false);
      equal(verifySignature(payload, signPayload(payload, "whsec_a", fourMinutesAgo), "whsec_a", now), true);
    });

    test("a changed payload, a missing header and a header with no time are refused", () => {
      const header = signPayload(payload, "whsec_a", now);

      equal(verifySignature(payload + " ", header, "whsec_a", now), false);
      equal(verifySignature(payload, undefined, "whsec_a", now), false);
      equal(verifySignature(payload, header.replace(/^t=\d+,/, ""), "whsec_a", now), false);
      equal(verifySignature(payload, header, "", now), false);
    });
  });

  test("Stripe's words", () => {
    test("each of the eight subscription statuses Stripe documents has a billing status", () => {
      equal(subscriptionStatusOf("incomplete"), SubscriptionStatus.Incomplete);
      equal(subscriptionStatusOf("incomplete_expired"), SubscriptionStatus.Canceled);
      equal(subscriptionStatusOf("trialing"), SubscriptionStatus.Trialing);
      equal(subscriptionStatusOf("active"), SubscriptionStatus.Active);
      equal(subscriptionStatusOf("past_due"), SubscriptionStatus.PastDue);
      equal(subscriptionStatusOf("unpaid"), SubscriptionStatus.Unpaid);
      equal(subscriptionStatusOf("paused"), SubscriptionStatus.Paused);
      equal(subscriptionStatusOf("canceled"), SubscriptionStatus.Canceled);
    });

    test("a subscription status Stripe does not document throws", () => {
      equal(thrown(() => subscriptionStatusOf("on_hold")).includes("on_hold"), true);
      equal(thrown(() => subscriptionStatusOf("")).includes("does not know"), true);
      equal(thrown(() => subscriptionStatusOf("pastDue")).includes("does not know"), true);
    });

    test("each of the five payout statuses Stripe documents has a billing status", () => {
      equal(payoutStatusOf("pending"), PayoutStatus.Pending);
      equal(payoutStatusOf("in_transit"), PayoutStatus.InTransit);
      equal(payoutStatusOf("paid"), PayoutStatus.Paid);
      equal(payoutStatusOf("canceled"), PayoutStatus.Canceled);
      equal(payoutStatusOf("failed"), PayoutStatus.Failed);
    });

    test("a payout status Stripe does not document throws", () => {
      equal(thrown(() => payoutStatusOf("returned")).includes("returned"), true);
    });

    test("each of the four price intervals Stripe documents is month, year or none", () => {
      equal(priceIntervalOf("month"), PriceInterval.Month);
      equal(priceIntervalOf("year"), PriceInterval.Year);
      equal(priceIntervalOf("day"), null);
      equal(priceIntervalOf("week"), null);
    });

    test("a price interval Stripe does not document throws", () => {
      equal(thrown(() => priceIntervalOf("quarter")).includes("quarter"), true);
    });

    test("a currency is written in capitals", () => {
      equal(currencyOf("usd"), "USD");
    });
  });

  test("webhook events", () => {
    test("a subscription event with a status Stripe does not document throws and writes no row", async () => {
      setUp({
        ...BY_ID,
        "GET /v1/subscriptions/sub_S1": { body: { ...SUBSCRIPTION, status: "on_hold" } },
      });

      let message = "";

      try {
        await handleEvent(event("evt_1", "customer.subscription.updated", "sub_S1"));
      } catch (error) {
        message = (error as Error).message;
      }

      equal(message.includes("on_hold"), true);
      equal(findSubscriptionByVendorId("stripe", "sub_S1"), undefined);
    });

    test("charge.succeeded records a payment with gross, fee and net before onPaid", async () => {
      const { paid, stripe } = setUp(BY_ID);

      equal(await handleEvent(event("evt_1", "charge.succeeded", "ch_C2")), true);

      equal(paid.length, 1);
      equal(paid[0].grossCents, 2000);
      equal(paid[0].feeCents, 88);
      equal(paid[0].netCents, 1912);
      equal(paid[0].description, "Setup");
      equal(paid[0].customerId, findCustomerByVendorId("stripe", "cus_A1")?.id);
      equal(stripe.calls[0].query.includes("expand[0]=balance_transaction"), true);
    });

    test("an event delivered twice changes nothing and asks Stripe nothing", async () => {
      const { paid, stripe } = setUp(BY_ID);

      await handleEvent(event("evt_1", "charge.succeeded", "ch_C2"));

      const asked = stripe.calls.length;

      equal(await handleEvent(event("evt_1", "charge.succeeded", "ch_C2")), false);
      equal(stripe.calls.length, asked);
      equal(paid.length, 1);
      equal(listPayments().length, 1);
    });

    test("the same charge named by a second event is recorded once", async () => {
      const { paid } = setUp(BY_ID);

      await handleEvent(event("evt_1", "charge.succeeded", "ch_C1"));
      await handleEvent(event("evt_2", "invoice.paid", "in_I1"));

      equal(paid.length, 1);
    });

    test("invoice.paid records the subscription and its payment, with the tax", async () => {
      const { paid, changed } = setUp(BY_ID);

      await handleEvent(event("evt_1", "invoice.paid", "in_I1"));

      const subscription = findSubscriptionByVendorId("stripe", "sub_S1");

      equal(changed.length, 1);
      equal(subscription?.status, SubscriptionStatus.Active);
      equal(paid.length, 1);
      equal(paid[0].subscriptionId, subscription?.id);
      equal(paid[0].grossCents, 5400);
      equal(paid[0].taxCents, 400);
      equal(paid[0].feeCents, 187);
      equal(paid[0].netCents, 5213);
      equal(paid[0].description, "Invoice INV-0001");
      equal(paid[0].currency, "USD");
      equal(listProducts()[0].kind, ProductKind.Recurring);
      equal(listPrices()[0].interval, PriceInterval.Month);
      equal(listPrices()[0].currency, "USD");
    });

    test("checkout.session.completed for a subscription records it and its first payment", async () => {
      const { paid } = setUp({
        ...BY_ID,
        "GET /v1/checkout/sessions/cs_1": {
          body: { id: "cs_1", url: null, customer: "cus_A1", subscription: "sub_S1", payment_intent: null, invoice: "in_I1" },
        },
      });

      await handleEvent(event("evt_1", "checkout.session.completed", "cs_1"));

      equal(listSubscriptions().length, 1);
      equal(paid.length, 1);
      equal(paid[0].vendorId, "ch_C1");
    });

    test("checkout.session.completed for a one-time payment records the charge of its payment intent", async () => {
      const { paid } = setUp({
        ...BY_ID,
        "GET /v1/checkout/sessions/cs_2": {
          body: { id: "cs_2", url: null, customer: "cus_A1", subscription: null, payment_intent: "pi_1", invoice: null },
        },
        "GET /v1/payment_intents/pi_1": { body: { id: "pi_1", latest_charge: "ch_C2" } },
      });

      await handleEvent(event("evt_1", "checkout.session.completed", "cs_2"));

      equal(paid.length, 1);
      equal(paid[0].vendorId, "ch_C2");
      equal(listSubscriptions().length, 0);
    });

    test("charge.refunded records the refund and marks the payment", async () => {
      setUp({ ...BY_ID, "GET /v1/refunds": list([REFUND]) });

      await handleEvent(event("evt_1", "charge.succeeded", "ch_C2"));
      await handleEvent(event("evt_2", "charge.refunded", "ch_C2"));
      await handleEvent(event("evt_3", "charge.refunded", "ch_C2"));

      equal(listRefunds().length, 1);
      equal(listRefunds()[0].amountCents, 2000);
      equal(findPaymentByVendorId("stripe", "ch_C2")?.state, PaymentState.Refunded);
    });

    test("customer.subscription events keep one row and report each change", async () => {
      const canceled = { ...SUBSCRIPTION, status: "canceled", canceled_at: 1701000000, ended_at: 1701000000 };

      const { changed } = setUp({
        ...BY_ID,
        "GET /v1/subscriptions/sub_S1": [
          { body: SUBSCRIPTION },
          { body: { ...SUBSCRIPTION, status: "past_due" } },
          { body: canceled },
        ],
      });

      await handleEvent(event("evt_1", "customer.subscription.created", "sub_S1"));
      await handleEvent(event("evt_2", "customer.subscription.updated", "sub_S1"));
      await handleEvent(event("evt_3", "customer.subscription.deleted", "sub_S1"));

      equal(
        changed.map((each) => each.status),
        [SubscriptionStatus.Active, SubscriptionStatus.PastDue, SubscriptionStatus.Canceled],
      );
      equal(listSubscriptions().length, 1);
      equal(listSubscriptions()[0].canceledAt?.getTime(), 1701000000000);
    });

    test("a subscription event writes the start, trial end, quantity and end that Stripe has", async () => {
      setUp({
        ...BY_ID,
        "GET /v1/subscriptions/sub_S1": [
          { body: SUBSCRIPTION },
          { body: { ...SUBSCRIPTION, items: { data: [{ price: PRICE, quantity: 3 }] } } },
        ],
        "GET /v1/subscriptions/sub_S2": { body: SUBSCRIPTION_FOR_TWO },
      });

      await handleEvent(event("evt_1", "customer.subscription.created", "sub_S1"));

      const plain = findSubscriptionByVendorId("stripe", "sub_S1");

      equal(plain?.startedAt.getTime(), 1700000300000);
      equal(plain?.trialEndsAt, null);
      equal(plain?.quantity, 1);
      equal(plain?.endedAt, null);

      await handleEvent(event("evt_2", "customer.subscription.updated", "sub_S1"));

      equal(findSubscriptionByVendorId("stripe", "sub_S1")?.quantity, 3);

      await handleEvent(event("evt_3", "customer.subscription.deleted", "sub_S2"));

      const forTwo = findSubscriptionByVendorId("stripe", "sub_S2");

      equal(forTwo?.startedAt.getTime(), 1700000300000);
      equal(forTwo?.trialEndsAt?.getTime(), 1701209900000);
      equal(forTwo?.quantity, 2);
      equal(forTwo?.canceledAt?.getTime(), 1702000000000);
      equal(forTwo?.endedAt?.getTime(), 1703728000000);
    });

    test("payout.paid records the payout with its arrival day", async () => {
      setUp(BY_ID);

      await handleEvent(event("evt_1", "payout.paid", "po_P1"));
      await handleEvent(event("evt_2", "payout.paid", "po_P1"));

      equal(listPayouts().length, 1);
      equal(listPayouts()[0].amountCents, 5213);
      equal(listPayouts()[0].arrivalOn, "2023-11-16");
      equal(listPayouts()[0].status, PayoutStatus.Paid);
      equal(listPayouts()[0].currency, "USD");
    });

    test("a payout Stripe has not paid yet is not recorded", async () => {
      setUp({ ...BY_ID, "GET /v1/payouts/po_P1": { body: { ...PAYOUT, status: "in_transit" } } });

      await handleEvent(event("evt_1", "payout.paid", "po_P1"));

      equal(listPayouts().length, 0);
    });

    test("an event of another type is marked and writes nothing", async () => {
      const { stripe } = setUp(BY_ID);

      equal(await handleEvent(event("evt_1", "customer.updated", "cus_A1")), true);
      equal(stripe.calls.length, 0);
    });
  });

  test("receiveWebhook", () => {
    test("a body signed with the webhook secret is handled", async () => {
      setUp(BY_ID);

      const payload = JSON.stringify(event("evt_1", "charge.succeeded", "ch_C2"));

      equal(await receiveWebhook(Buffer.from(payload), signPayload(payload, "whsec_recorded")), true);
      equal(listPayments().length, 1);
    });

    test("a body signed with another secret is refused and writes nothing", async () => {
      const { stripe } = setUp(BY_ID);

      const payload = JSON.stringify(event("evt_1", "charge.succeeded", "ch_C2"));

      equal(await receiveWebhook(Buffer.from(payload), signPayload(payload, "whsec_other")), false);
      equal(await receiveWebhook(Buffer.from(payload), undefined), false);
      equal(stripe.calls.length, 0);
      equal(listPayments().length, 0);
    });
  });

  test("importHistory", () => {
    /* Charges come in two pages, newest first as Stripe lists them, and the
       first request for customers is answered 429. */
    function history() {
      return {
        ...BY_ID,
        "GET /v1/customers": [
          { status: 429, headers: { "retry-after": "0" }, body: { error: { message: "Too many requests" } } },
          list([CUSTOMER]),
        ],
        "GET /v1/products": list([PRODUCT]),
        "GET /v1/prices": list([PRICE]),
        "GET /v1/subscriptions": list([SUBSCRIPTION]),
        "GET /v1/charges": (call: Call) => {
          if (call.query.includes("starting_after=ch_C2")) {
            return list([CHARGE]);
          }

          return list([FAILED_CHARGE, CHARGE_2], true);
        },
        "GET /v1/refunds": list([REFUND]),
        "GET /v1/payouts": list([PAYOUT]),
      };
    }

    test("records every kind, follows the pages and waits out a 429", async () => {
      const { stripe, paid } = setUp(history());

      equal(await importHistory(), {
        customers: 1,
        products: 1,
        prices: 1,
        subscriptions: 1,
        payments: 2,
        refunds: 1,
        payouts: 1,
      });

      const customerCalls = stripe.calls.filter((call) => call.path === "/v1/customers");
      const chargeCalls = stripe.calls.filter((call) => call.path === "/v1/charges");

      equal(customerCalls.length, 2);
      equal(chargeCalls.length, 2);
      equal(chargeCalls[0].query.includes("expand[0]=data.balance_transaction"), true);
      equal(chargeCalls[1].query.includes("starting_after=ch_C2"), true);
      equal(stripe.calls.every((call) => call.method === "GET"), true);
      equal(stripe.calls.every((call) => call.authorization === "Bearer sk_test_recorded"), true);

      // Oldest first: the charge of the second page was made first.
      equal(paid.map((payment) => payment.vendorId), ["ch_C1", "ch_C2"]);
      equal(paid.map((payment) => payment.feeCents), [187, 88]);
      equal(listCustomers()[0].payments, 2);
      equal(findPaymentByVendorId("stripe", "ch_C2")?.state, PaymentState.Refunded);
      equal(findPaymentByVendorId("stripe", "ch_C3"), undefined);
    });

    test("records each subscription's start, trial end, quantity and end", async () => {
      setUp({ ...history(), "GET /v1/subscriptions": list([SUBSCRIPTION_FOR_TWO, SUBSCRIPTION]) });

      equal((await importHistory()).subscriptions, 2);

      const plain = findSubscriptionByVendorId("stripe", "sub_S1");
      const forTwo = findSubscriptionByVendorId("stripe", "sub_S2");

      equal(plain?.startedAt.getTime(), 1700000300000);
      equal(plain?.trialEndsAt, null);
      equal(plain?.quantity, 1);
      equal(plain?.endedAt, null);
      equal(forTwo?.startedAt.getTime(), 1700000300000);
      equal(forTwo?.trialEndsAt?.getTime(), 1701209900000);
      equal(forTwo?.quantity, 2);
      equal(forTwo?.canceledAt?.getTime(), 1702000000000);
      equal(forTwo?.endedAt?.getTime(), 1703728000000);
    });

    test("run again, it records nothing and calls no hook", async () => {
      const { paid } = setUp(history());

      await importHistory();

      const again = setUp(history());

      equal(await importHistory(), {
        customers: 0,
        products: 0,
        prices: 0,
        subscriptions: 0,
        payments: 0,
        refunds: 0,
        payouts: 0,
      });

      equal(paid.length, 2);
      equal(again.paid.length, 0);
      equal(again.changed.length, 0);
      equal(listPayments().length, 2);
    });

    test("since is sent to Stripe as a created filter", async () => {
      const { stripe } = setUp(history());

      await importHistory({ since: new Date(1700000450 * 1000) });

      equal(stripe.calls.filter((call) => call.path === "/v1/charges")[0].query.includes("created[gte]=1700000450"), true);
    });
  });

  test("checkout", () => {
    function checkoutAnswers() {
      return {
        "POST /v1/customers": { body: { ...CUSTOMER, id: "cus_NEW" } },
        "POST /v1/checkout/sessions": {
          body: { id: "cs_9", url: "https://checkout.stripe.com/c/pay/cs_9", customer: "cus_NEW" },
        },
      };
    }

    test("a price the app made is sent inline, and the customer is made in Stripe once", async () => {
      const { stripe } = setUp(checkoutAnswers());

      const product = upsertProduct({ name: "Team plan" });
      const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });
      const customer = upsertCustomer({ email: "ada@example.com", userId: "019b0000-0000-7000-8000-000000000001" });

      equal(await checkout({ price, product, customer }), "https://checkout.stripe.com/c/pay/cs_9");

      const session = stripe.calls[1].body;

      equal(stripe.calls[0].body.includes(`metadata[billingCustomerId]=${customer.id}`), true);
      equal(session.includes("mode=subscription"), true);
      equal(session.includes("customer=cus_NEW"), true);
      equal(session.includes("line_items[0][price_data][unit_amount]=5000"), true);
      equal(session.includes("line_items[0][price_data][recurring][interval]=month"), true);
      equal(session.includes("line_items[0][price_data][currency]=usd"), true);
      equal(session.includes("line_items[0][price_data][product_data][name]=Team plan"), true);
      equal(session.includes(`subscription_data[metadata][billingPriceId]=${price.id}`), true);
      equal(session.includes("success_url=https://app.example.com/"), true);
      equal(findCustomerByVendorId("stripe", "cus_NEW")?.id, customer.id);

      const linked = findCustomerByVendorId("stripe", "cus_NEW");

      await checkout({ price, product, customer: linked!, successUrl: "https://app.example.com/thanks" });

      equal(stripe.calls.filter((call) => call.path === "/v1/customers").length, 1);
      equal(stripe.calls[2].body.includes("success_url=https://app.example.com/thanks"), true);
    });

    test("a one-time price from Stripe is named by its Stripe id", async () => {
      const { stripe } = setUp(checkoutAnswers());

      const product = upsertProduct({ name: "Setup", vendor: "stripe", vendorId: "prod_X" });
      const price = upsertPrice({ productId: product.id, amountCents: 2000, vendor: "stripe", vendorId: "price_X" });
      const customer = upsertCustomer({ email: "ada@example.com", vendor: "stripe", vendorId: "cus_A1" });

      await checkout({ price, product, customer });

      equal(stripe.calls.length, 1);
      equal(stripe.calls[0].body.includes("mode=payment"), true);
      equal(stripe.calls[0].body.includes("line_items[0][price]=price_X"), true);
      equal(stripe.calls[0].body.includes("customer=cus_A1"), true);
    });

    test("a subscription made by checkout takes the billing price named in its metadata", async () => {
      const product = upsertProduct({ name: "Team plan" });
      const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

      setUp({
        ...BY_ID,
        "GET /v1/subscriptions/sub_S1": { body: { ...SUBSCRIPTION, metadata: { billingPriceId: price.id } } },
      });

      await handleEvent(event("evt_1", "customer.subscription.created", "sub_S1"));

      equal(findSubscriptionByVendorId("stripe", "sub_S1")?.priceId, price.id);
      equal(listPrices().length, 1);
    });
  });
});
