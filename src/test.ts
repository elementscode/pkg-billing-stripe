import { Request, Response, session, test, equal, throwsAsync } from "@elements/app";
import {
  Payment,
  PaymentState,
  PayoutStatus,
  PlanChange,
  PriceInterval,
  ProductKind,
  Subscription,
  SubscriptionStatus,
  addPrice,
  configure as configureBilling,
  currentPlan,
  customerFor,
  findCustomerByVendorId,
  findPaymentByVendorId,
  findPrice,
  findProduct,
  findSubscriptionByVendorId,
  listCustomers,
  listPayments,
  listPayouts,
  listPrices,
  listProducts,
  listRefunds,
  listSubscriptions,
  saveProduct,
  recordPayment,
  setPriceActive,
  upsertCustomer,
  upsertPrice,
  upsertProduct,
} from "@elements/billing";
import { priceUrl, productUrl, pushPrice, pushProduct } from "./catalog";
import { checkout, confirmCheckout } from "./checkout";
import { RATE_LIMIT_RETRIES, StripeError, StripeNotReadyError, retryWait, stripeGet, stripePost } from "./client";
import { StripeNotConfiguredError, configure, isConfigured, isTestMode } from "./configure";
import { NoStripeCustomerError, portalUrl } from "./portal";
import { importHistory } from "./import";
import { RefundProgress, StripeEvent, StripeRequest, StripeResponse } from "./models";
import { signPayload, verifySignature } from "./signature";
import { handleEvent, receiveWebhook, webhookRoute } from "./webhook";
import { currencyOf, payoutStatusOf, priceIntervalOf, refundProgressOf, subscriptionStatusOf } from "./words";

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
  currency: "usd",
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

/* The session of a checkout the buyer finished: Stripe made the
   subscription and its first invoice. */
const FINISHED_SESSION = {
  id: "cs_test_1",
  url: null,
  status: "complete",
  client_reference_id: null,
  customer: "cus_A1",
  subscription: "sub_S1",
  payment_intent: null,
  invoice: "in_I1",
};

/* The id of one of the app's users. */
const ADA = "019b0000-0000-7000-8000-000000000001";

/** What the call throws, or undefined when it throws nothing. */
async function errorOf(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }

  return undefined;
}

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
  idempotencyKey: string | undefined;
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
      idempotencyKey: request.headers["Idempotency-Key"],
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
    { secretKey: "sk_test_recorded", webhookSecret: "whsec_recorded" },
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

    test("each of the five refund statuses Stripe documents is succeeded, waiting or failed", () => {
      equal(refundProgressOf("succeeded"), RefundProgress.Succeeded);
      equal(refundProgressOf(null), RefundProgress.Succeeded);
      equal(refundProgressOf("pending"), RefundProgress.Waiting);
      equal(refundProgressOf("requires_action"), RefundProgress.Waiting);
      equal(refundProgressOf("failed"), RefundProgress.Failed);
      equal(refundProgressOf("canceled"), RefundProgress.Failed);
    });

    test("a refund status Stripe does not document throws", () => {
      equal(thrown(() => refundProgressOf("reversed")).includes("reversed"), true);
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

    test("payout.failed for a payout recorded as paid changes its status and calls onPayoutChanged once", async () => {
      const { stripe } = setUp({ "GET /v1/payouts/po_P1": [{ body: PAYOUT }, { body: { ...PAYOUT, status: "failed" } }] });
      const changes: string[] = [];

      configureBilling({}, {
        onPayoutChanged: (change) => { changes.push(`${change.previousStatus} to ${change.payout.status}`); },
      });

      await handleEvent(event("evt_1", "payout.paid", "po_P1"));
      await handleEvent(event("evt_2", "payout.failed", "po_P1"));
      await handleEvent(event("evt_3", "payout.failed", "po_P1"));

      equal(stripe.calls.length, 3);
      equal(listPayouts().length, 1);
      equal(listPayouts()[0].status, PayoutStatus.Failed);
      equal(changes, ["paid to failed"]);
    });

    test("a payout Stripe has not paid yet is not recorded", async () => {
      setUp({ ...BY_ID, "GET /v1/payouts/po_P1": { body: { ...PAYOUT, status: "in_transit" } } });

      await handleEvent(event("evt_1", "payout.paid", "po_P1"));

      equal(listPayouts().length, 0);
    });

    /* That an event which throws is not marked as handled is tested in
       retry.test.ts, whose tests commit. A test here runs in one
       transaction, which a caught throw does not undo. */

    test("a charge with no balance transaction yet throws, and charge.updated records its payment", async () => {
      const { paid } = setUp({
        ...BY_ID,
        "GET /v1/charges/ch_C2": [{ body: { ...CHARGE_2, balance_transaction: null } }, { body: CHARGE_2 }],
      });

      const error = await errorOf(() => handleEvent(event("evt_1", "charge.succeeded", "ch_C2")));

      equal(error instanceof StripeNotReadyError, true);
      equal(listPayments().length, 0);

      equal(await handleEvent(event("evt_2", "charge.updated", "ch_C2")), true);
      equal(await handleEvent(event("evt_3", "charge.updated", "ch_C2")), true);
      equal(paid.length, 1);
      equal(paid[0].feeCents, 88);
    });

    test("a refund that is still pending throws, and refund.updated records it after it succeeded", async () => {
      const pending = { ...REFUND, status: "pending", balance_transaction: null };

      const { stripe } = setUp({
        ...BY_ID,
        "GET /v1/refunds": list([pending]),
        "GET /v1/refunds/re_R1": [{ body: { ...pending, status: "requires_action" } }, { body: REFUND }],
      });

      await handleEvent(event("evt_1", "charge.succeeded", "ch_C2"));

      const first = await errorOf(() => handleEvent(event("evt_2", "charge.refunded", "ch_C2")));
      const second = await errorOf(() => handleEvent(event("evt_3", "refund.updated", "re_R1")));

      equal(first instanceof StripeNotReadyError, true);
      equal(second instanceof StripeNotReadyError, true);
      equal(listRefunds().length, 0);

      await handleEvent(event("evt_4", "refund.updated", "re_R1"));
      await handleEvent(event("evt_5", "charge.refund.updated", "re_R1"));

      const refundCalls = stripe.calls.filter((call) => call.path === "/v1/refunds/re_R1");

      equal(refundCalls[0].query.includes("expand[0]=balance_transaction"), true);
      equal(listRefunds().length, 1);
      equal(listPayments().length, 1);
      equal(findPaymentByVendorId("stripe", "ch_C2")?.state, PaymentState.Refunded);
    });

    test("a refund that failed or was canceled records nothing, and its event is handled", async () => {
      setUp({
        ...BY_ID,
        "GET /v1/refunds": list([
          { ...REFUND, id: "re_R2", status: "failed", balance_transaction: null },
          { ...REFUND, id: "re_R3", status: "canceled", balance_transaction: null },
        ]),
      });

      equal(await handleEvent(event("evt_1", "charge.refunded", "ch_C2")), true);
      equal(listRefunds().length, 0);
    });

    test("a refund of a charge in another currency is recorded in the payment's currency", async () => {
      // The buyer paid 20.00 euros, which Stripe settled as 21.60 dollars.
      const euroCharge = {
        ...CHARGE_2,
        currency: "eur",
        balance_transaction: { id: "txn_B2", amount: 2160, fee: 93, net: 2067, currency: "usd" },
      };

      // Half is refunded: 10.00 euros, which Stripe took back as 10.80 dollars.
      const euroRefund = {
        ...REFUND,
        amount: 1000,
        currency: "eur",
        balance_transaction: { id: "txn_B3", amount: -1080, fee: 0, net: -1080, currency: "usd" },
      };

      setUp({
        ...BY_ID,
        "GET /v1/charges/ch_C2": { body: euroCharge },
        "GET /v1/refunds": [list([{ ...euroRefund, balance_transaction: null }]), list([euroRefund])],
      });

      // With no balance transaction the amount in dollars is not known yet.
      const error = await errorOf(() => handleEvent(event("evt_1", "charge.refunded", "ch_C2")));

      equal(error instanceof StripeNotReadyError, true);
      equal(listRefunds().length, 0);

      await handleEvent(event("evt_2", "charge.refunded", "ch_C2"));

      equal(findPaymentByVendorId("stripe", "ch_C2")?.grossCents, 2160);
      equal(findPaymentByVendorId("stripe", "ch_C2")?.currency, "USD");
      equal(listRefunds()[0].amountCents, 1080);
    });

    test("a subscription with two items throws and writes no row", async () => {
      const twoItems = { ...SUBSCRIPTION, items: { data: [{ price: PRICE, quantity: 1 }, { price: PRICE, quantity: 3 }] } };

      setUp({ ...BY_ID, "GET /v1/subscriptions/sub_S1": { body: twoItems } });

      const error = await errorOf(() => handleEvent(event("evt_1", "customer.subscription.updated", "sub_S1")));

      equal((error as Error).message.includes("sub_S1 has 2 items"), true);
      equal(findSubscriptionByVendorId("stripe", "sub_S1"), undefined);
    });

    test("a price with no unit amount throws and writes no row", async () => {
      const tiered = { ...SUBSCRIPTION, items: { data: [{ price: { ...PRICE, unit_amount: null }, quantity: 1 }] } };

      setUp({ ...BY_ID, "GET /v1/subscriptions/sub_S1": { body: tiered } });

      const error = await errorOf(() => handleEvent(event("evt_1", "customer.subscription.updated", "sub_S1")));

      equal((error as Error).message.includes("price_M1 has no unit amount"), true);
      equal(listPrices().length, 0);
      equal(findSubscriptionByVendorId("stripe", "sub_S1"), undefined);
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

    test("with no webhook secret every body is refused, also one signed with the empty key", async () => {
      const { stripe } = setUp(BY_ID);

      const payload = JSON.stringify(event("evt_1", "charge.succeeded", "ch_C2"));
      const body = Buffer.from(payload);

      for (const webhookSecret of ["", "   ", undefined]) {
        configure({ secretKey: "sk_test_recorded", webhookSecret }, { fetch: stripe.fetch });

        equal(await receiveWebhook(body, signPayload(payload, "")), false);
        equal(await receiveWebhook(body, signPayload(payload, webhookSecret ?? "")), false);
        equal(await receiveWebhook(body, signPayload(payload, "whsec_recorded")), false);
        equal(await receiveWebhook(body, ""), false);
        equal(await receiveWebhook(body, undefined), false);
        equal(verifySignature(payload, signPayload(payload, webhookSecret ?? ""), webhookSecret as string), false);
      }

      // configure() with no options is an app that passed no webhook secret.
      configure(undefined, { fetch: stripe.fetch });

      equal(await receiveWebhook(body, signPayload(payload, "")), false);
      equal(stripe.calls.length, 0);
      equal(listPayments().length, 0);
    });

    test("the route answers 400 with no webhook secret, and handles a signed body with one", async () => {
      const { stripe } = setUp(BY_ID);

      const payload = JSON.stringify(event("evt_1", "charge.succeeded", "ch_C2"));

      function post(signature: string | undefined) {
        const answer = { status: 0, sent: "" };

        const req = {
          headers: signature === undefined ? {} : { "stripe-signature": signature },
          bytes: () => Buffer.from(payload),
          bytesAsync: async () => Buffer.from(payload),
        } as unknown as Request;

        const res = {
          status(code: number) {
            answer.status = code;

            return res;
          },
          send(text: string) {
            answer.sent = text;
          },
        };

        return { answer, result: webhookRoute(req, res as unknown as Response) };
      }

      // A secret of three spaces is the case a person can sign for: the
      // body below is signed with those three spaces, as the header Stripe
      // would send for that secret.
      for (const webhookSecret of ["", "   "]) {
        configure({ secretKey: "sk_test_recorded", webhookSecret }, { fetch: stripe.fetch });

        for (const signature of [signPayload(payload, webhookSecret), "", undefined]) {
          const refused = post(signature);

          equal(await refused.result, undefined, `webhookSecret ${JSON.stringify(webhookSecret)}`);
          equal([refused.answer.status, refused.answer.sent], [400, "invalid signature"]);
        }

        // Nothing was read from Stripe and no row was written.
        equal(stripe.calls.length, 0);
        equal(listPayments().length, 0);
        equal(listSubscriptions().length, 0);
        equal(findPaymentByVendorId("stripe", "ch_C2"), undefined);
      }

      configure({ secretKey: "sk_test_recorded", webhookSecret: "whsec_recorded" }, { fetch: stripe.fetch });

      // An event that was marked before is not handled again, so the payment
      // this post writes also shows that no refused post marked evt_1.
      const accepted = post(signPayload(payload, "whsec_recorded"));

      equal(await accepted.result, "ok");
      equal(accepted.answer.status, 0);
      equal(listPayments().length, 1);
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
        notReady: 0,
      });

      const customerCalls = stripe.calls.filter((call) => call.path === "/v1/customers");
      const chargeCalls = stripe.calls.filter((call) => call.path === "/v1/charges");

      equal(customerCalls.length, 2);
      equal(chargeCalls.length, 2);
      equal(chargeCalls[0].query.includes("expand[0]=data.balance_transaction"), true);
      equal(chargeCalls[1].query.includes("starting_after=ch_C2"), true);
      equal(stripe.calls.every((call) => call.method === "GET"), true);
      equal(stripe.calls.every((call) => call.authorization === "Bearer sk_test_recorded"), true);

      // Each page is recorded before the next is read, in Stripe's order.
      equal(paid.map((payment) => payment.vendorId), ["ch_C2", "ch_C1"]);
      equal(paid.map((payment) => payment.feeCents), [88, 187]);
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
        notReady: 0,
      });

      equal(paid.length, 2);
      equal(again.paid.length, 0);
      equal(again.changed.length, 0);
      equal(listPayments().length, 2);
    });

    test("a charge with no balance transaction yet is counted as not ready, and the next import records it", async () => {
      const waiting = { ...CHARGE_2, balance_transaction: null };

      const { paid } = setUp({
        ...history(),
        "GET /v1/charges": [list([waiting, CHARGE]), list([CHARGE_2, CHARGE])],
        "GET /v1/charges/ch_C2": [{ body: waiting }, { body: CHARGE_2 }],
      });

      // The charge is not ready, and neither is its refund, which needs the payment.
      const first = await importHistory();

      equal(first.payments, 1);
      equal(first.refunds, 0);
      equal(first.notReady, 2);
      equal(first.payouts, 1);
      equal(paid.map((payment) => payment.vendorId), ["ch_C1"]);

      const second = await importHistory();

      equal(second.payments, 1);
      equal(second.refunds, 1);
      equal(second.notReady, 0);
      equal(paid.map((payment) => payment.vendorId), ["ch_C1", "ch_C2"]);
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
        "POST /v1/products": { body: { ...PRODUCT, id: "prod_NEW" } },
        "POST /v1/prices": { body: { ...PRICE, id: "price_NEW", product: "prod_NEW" } },
        "POST /v1/customers": { body: { ...CUSTOMER, id: "cus_NEW" } },
        "POST /v1/checkout/sessions": {
          body: { id: "cs_9", url: "https://checkout.stripe.com/c/pay/cs_9", customer: "cus_NEW" },
        },
      };
    }

    test("the first checkout makes the customer, product and price in Stripe, and the next one uses them again", async () => {
      const { stripe } = setUp(checkoutAnswers());

      const product = upsertProduct({ name: "Team plan", description: "For a small team.", features: ["Five seats"] });
      const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

      const url = await checkout({
        userId: ADA,
        email: "ada@example.com",
        priceId: price.id,
        successUrl: "https://app.example.com/thanks",
        cancelUrl: "https://app.example.com/pricing",
      });

      equal(url, "https://checkout.stripe.com/c/pay/cs_9");

      const customer = customerFor(ADA);
      const paths = stripe.calls.map((call) => `${call.method} ${call.path}`);

      equal(paths, ["POST /v1/products", "POST /v1/prices", "POST /v1/customers", "POST /v1/checkout/sessions"]);

      // Each request that makes an object is keyed on its billing row, so
      // the same request sent twice makes one object in Stripe.
      equal(stripe.calls[0].idempotencyKey, `billing-product-${product.id}`);
      equal(stripe.calls[1].idempotencyKey, `billing-price-${price.id}`);
      equal(stripe.calls[2].idempotencyKey, `billing-customer-${customer?.id}`);

      equal(stripe.calls[0].body.includes("name=Team plan"), true);
      equal(stripe.calls[0].body.includes("description=For a small team."), true);
      equal(stripe.calls[0].body.includes("marketing_features[0][name]=Five seats"), true);
      equal(stripe.calls[0].body.includes(`metadata[billingProductId]=${product.id}`), true);

      equal(stripe.calls[1].body.includes("product=prod_NEW"), true);
      equal(stripe.calls[1].body.includes("unit_amount=5000"), true);
      equal(stripe.calls[1].body.includes("currency=usd"), true);
      equal(stripe.calls[1].body.includes("recurring[interval]=month"), true);
      equal(stripe.calls[1].body.includes(`metadata[billingPriceId]=${price.id}`), true);

      equal(stripe.calls[2].body.includes("email=ada@example.com"), true);
      equal(stripe.calls[2].body.includes(`metadata[billingCustomerId]=${customer?.id}`), true);

      const session = stripe.calls[3].body;

      equal(session.includes("mode=subscription"), true);
      equal(session.includes("customer=cus_NEW"), true);
      equal(session.includes(`client_reference_id=${customer?.id}`), true);
      equal(session.includes("line_items[0][price]=price_NEW"), true);
      equal(session.includes("line_items[0][quantity]=1"), true);
      equal(session.includes(`subscription_data[metadata][billingPriceId]=${price.id}`), true);
      equal(session.includes("success_url=https://app.example.com/thanks?session_id={CHECKOUT_SESSION_ID}"), true);
      equal(session.includes("cancel_url=https://app.example.com/pricing"), true);
      equal(session.includes("trial_period_days"), false);

      equal(customer?.userId, ADA);
      equal(customer?.vendorId, "cus_NEW");
      equal(findProduct(product.id).vendorId, "prod_NEW");
      equal(findProduct(product.id).features, ["Five seats"]);
      equal(findPrice(price.id).vendor, "stripe");
      equal(findPrice(price.id).vendorId, "price_NEW");

      await checkout({
        userId: ADA,
        email: "ada@example.com",
        priceId: price.id,
        successUrl: "https://app.example.com/thanks?from=pricing",
        cancelUrl: "https://app.example.com/pricing",
        quantity: 3,
        trialDays: 14,
      });

      equal(stripe.calls.length, 5);
      equal(stripe.calls[4].path, "/v1/checkout/sessions");
      equal(stripe.calls[4].body.includes("customer=cus_NEW"), true);
      equal(stripe.calls[4].body.includes("line_items[0][price]=price_NEW"), true);
      equal(stripe.calls[4].body.includes("line_items[0][quantity]=3"), true);
      equal(stripe.calls[4].body.includes("subscription_data[trial_period_days]=14"), true);
      equal(stripe.calls[4].body.includes("thanks?from=pricing&session_id={CHECKOUT_SESSION_ID}"), true);
      equal(listCustomers().length, 1);
    });

    test("a one-time price from Stripe is named by its Stripe id, and a success URL that names the session is kept", async () => {
      const { stripe } = setUp(checkoutAnswers());

      const product = upsertProduct({ name: "Setup", vendor: "stripe", vendorId: "prod_X" });
      const price = upsertPrice({ productId: product.id, amountCents: 2000, vendor: "stripe", vendorId: "price_X" });

      upsertCustomer({ email: "ada@example.com", userId: ADA, vendor: "stripe", vendorId: "cus_A1" });

      await checkout({
        userId: ADA,
        email: "ada@example.com",
        priceId: price.id,
        successUrl: "https://app.example.com/thanks/{CHECKOUT_SESSION_ID}",
        cancelUrl: "https://app.example.com/pricing",
      });

      const sessions = stripe.calls.filter((call) => call.path === "/v1/checkout/sessions");

      equal(stripe.calls.filter((call) => call.path === "/v1/prices").length, 0);
      equal(stripe.calls.filter((call) => call.path === "/v1/customers").length, 0);
      equal(sessions.length, 1);
      equal(sessions[0].body.includes("mode=payment"), true);
      equal(sessions[0].body.includes("line_items[0][price]=price_X"), true);
      equal(sessions[0].body.includes("customer=cus_A1"), true);
      equal(sessions[0].body.includes("success_url=https://app.example.com/thanks/{CHECKOUT_SESSION_ID}&"), true);
    });

    test("an archived price is refused and nothing is sent to Stripe", async () => {
      const { stripe } = setUp(checkoutAnswers());

      const product = upsertProduct({ name: "Team plan" });
      const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month, active: false });

      await throwsAsync(() => checkout({
        userId: ADA,
        email: "ada@example.com",
        priceId: price.id,
        successUrl: "https://app.example.com/thanks",
        cancelUrl: "https://app.example.com/pricing",
      }));

      equal(stripe.calls.length, 0);
      equal(customerFor(ADA), null);
    });

    test("the same checkout started twice has one key, and a checkout after a recorded payment has another", async () => {
      const { stripe } = setUp(checkoutAnswers());

      const product = upsertProduct({ name: "Setup", vendor: "stripe", vendorId: "prod_X" });
      const price = upsertPrice({ productId: product.id, amountCents: 2000, vendor: "stripe", vendorId: "price_X" });
      const ada = upsertCustomer({ email: "ada@example.com", userId: ADA, vendor: "stripe", vendorId: "cus_A1" });

      const input = {
        userId: ADA,
        email: "ada@example.com",
        priceId: price.id,
        successUrl: "https://app.example.com/thanks",
        cancelUrl: "https://app.example.com/pricing",
      };

      await checkout(input);
      await checkout(input);
      await checkout({ ...input, quantity: 2 });

      await recordPayment({ vendor: "stripe", vendorId: "ch_SETUP", customerId: ada.id, grossCents: 2000 });
      await checkout(input);

      const keys = stripe.calls.map((call) => call.idempotencyKey ?? "");

      equal(keys.length, 4);
      equal(keys[0].startsWith("billing-checkout-"), true);
      equal(keys[1], keys[0]);
      equal(keys[2] === keys[0], false);
      equal(keys[3] === keys[0], false);
      equal(keys[3] === keys[2], false);
    });

    test("a portal session is made with no idempotency key, so each visit has its own URL", async () => {
      const { stripe } = setUp({
        "POST /v1/billing_portal/sessions": { body: { id: "bps_1", url: "https://billing.stripe.com/p/session/bps_1" } },
      });

      upsertCustomer({ email: "ada@example.com", userId: ADA, vendor: "stripe", vendorId: "cus_A1" });

      equal(await portalUrl(ADA, "https://app.example.com/account"), "https://billing.stripe.com/p/session/bps_1");
      equal(stripe.calls[0].idempotencyKey, undefined);
    });

    test("with no Stripe key, every function that talks to Stripe throws a StripeNotConfiguredError and writes nothing", async () => {
      const stripe = fakeStripe(checkoutAnswers());

      configure({}, { fetch: stripe.fetch });
      configureBilling();

      const product = upsertProduct({ name: "Team plan" });
      const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

      const input = {
        userId: ADA,
        email: "ada@example.com",
        priceId: price.id,
        successUrl: "https://app.example.com/thanks",
        cancelUrl: "https://app.example.com/pricing",
      };

      equal(isConfigured(), false);
      equal(await errorOf(() => checkout(input)) instanceof StripeNotConfiguredError, true);
      equal(await errorOf(() => confirmCheckout("cs_test_1")) instanceof StripeNotConfiguredError, true);
      equal(await errorOf(() => portalUrl(ADA, "https://app.example.com/account")) instanceof StripeNotConfiguredError, true);
      equal(await errorOf(() => importHistory()) instanceof StripeNotConfiguredError, true);
      equal(stripe.calls.length, 0);
      equal(customerFor(ADA), null);

      configure({ secretKey: "sk_test_recorded" }, { fetch: stripe.fetch });

      equal(isConfigured(), true);
    });
  });

  test("confirmCheckout", () => {
    /* Ada chose a price on the pricing page and started a checkout. */
    async function startedCheckout(more: Parameters<typeof fakeStripe>[0] = {}) {
      const product = upsertProduct({ name: "Team plan" });
      const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });
      const plans: PlanChange[] = [];

      const stripe = fakeStripe({
        ...BY_ID,
        "POST /v1/products": { body: { ...PRODUCT, id: "prod_T1" } },
        "POST /v1/prices": { body: { ...PRICE, id: "price_M1" } },
        "POST /v1/customers": { body: CUSTOMER },
        "POST /v1/checkout/sessions": { body: { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" } },
        "GET /v1/subscriptions/sub_S1": {
          body: { ...SUBSCRIPTION, metadata: { billingPriceId: price.id } },
        },
        "GET /v1/checkout/sessions/cs_test_1": { body: FINISHED_SESSION },
        "GET /v1/checkout/sessions/cs_test_open": { body: { ...FINISHED_SESSION, status: "open", subscription: null, invoice: null } },
        ...more,
      });

      configure({ secretKey: "sk_test_recorded", webhookSecret: "whsec_recorded" }, { fetch: stripe.fetch });
      configureBilling({}, { onPlanChanged: (change) => { plans.push(change); } });

      await checkout({
        userId: ADA,
        email: "ada@example.com",
        priceId: price.id,
        successUrl: "https://app.example.com/thanks",
        cancelUrl: "https://app.example.com/pricing",
      });

      return { stripe, plans, price };
    }

    test("a finished session records the subscription on the user's customer, so currentPlan answers", async () => {
      const { plans, price } = await startedCheckout();

      equal(await currentPlan(ADA), null);
      equal(await confirmCheckout("cs_test_1"), true);

      const plan = await currentPlan(ADA);

      equal(plan?.priceId, price.id);
      equal(plan?.productName, "Team plan");
      equal(plan?.amountCents, 5000);
      equal(plan?.status, SubscriptionStatus.Active);
      equal(plan?.customerId, customerFor(ADA)?.id);
      equal(plans.length, 1);
      equal(plans[0].userId, ADA);
      equal(plans[0].previous, null);
      equal(plans[0].current?.priceId, price.id);
      equal(listPayments().length, 1);
    });

    test("a finished session whose charge has no balance transaction yet records the plan, and a later event records the payment", async () => {
      const { price } = await startedCheckout({
        "GET /v1/charges/ch_C1": [
          { body: { ...CHARGE, balance_transaction: null } },
          { body: { ...CHARGE, balance_transaction: null } },
          { body: CHARGE },
        ],
      });

      equal(await confirmCheckout("cs_test_1"), true);
      equal((await currentPlan(ADA))?.priceId, price.id);
      equal(listPayments().length, 0);

      const error = await errorOf(() => handleEvent(event("evt_1", "checkout.session.completed", "cs_test_1")));

      equal(error instanceof StripeNotReadyError, true);
      equal(listPayments().length, 0);

      equal(await handleEvent(event("evt_2", "charge.updated", "ch_C1")), true);
      equal(listPayments().length, 1);
      equal(listPayments()[0].feeCents, 187);
      equal(listSubscriptions().length, 1);
    });

    test("confirmCheckout and the webhook record the same checkout once, in either order", async () => {
      const first = await startedCheckout();

      await confirmCheckout("cs_test_1");
      await confirmCheckout("cs_test_1");
      await handleEvent(event("evt_1", "checkout.session.completed", "cs_test_1"));
      await handleEvent(event("evt_2", "customer.subscription.created", "sub_S1"));

      equal(listSubscriptions().length, 1);
      equal(listPayments().length, 1);
      equal(listCustomers().length, 1);
      equal(listPrices().length, 1);
      equal(first.plans.length, 1);
    });

    test("the webhook alone ties the subscription to the user, and confirmCheckout after it changes nothing", async () => {
      const { plans, price } = await startedCheckout();

      await handleEvent(event("evt_1", "checkout.session.completed", "cs_test_1"));

      equal((await currentPlan(ADA))?.priceId, price.id);
      equal(plans.length, 1);
      equal(await confirmCheckout("cs_test_1"), true);
      equal(listSubscriptions().length, 1);
      equal(listPayments().length, 1);
      equal(plans.length, 1);
    });

    test("a session nobody finished, an id Stripe does not know and text that is no session id record nothing", async () => {
      const { stripe } = await startedCheckout();
      const sent = stripe.calls.length;

      equal(await confirmCheckout("cs_test_open"), false);
      equal(await confirmCheckout("cs_test_unknown"), false);
      equal(stripe.calls.length, sent + 2);

      equal(await confirmCheckout("../customers/cus_A1"), false);
      equal(await confirmCheckout(""), false);
      equal(stripe.calls.length, sent + 2);
      equal(listSubscriptions().length, 0);
      equal(await currentPlan(ADA), null);
    });

    test("a session from a Payment Link that names another person's billing customer ties nothing to that person", async () => {
      const product = upsertProduct({ name: "Team plan", vendor: "stripe", vendorId: "prod_T1" });

      upsertPrice({
        productId: product.id,
        amountCents: 5000,
        interval: PriceInterval.Month,
        vendor: "stripe",
        vendorId: "price_M1",
      });

      // Ada has a billing customer and has never been to Stripe.
      const ada = upsertCustomer({ email: "ada@example.com", userId: ADA });

      // A stranger pays through a Payment Link with Ada's customer id in its
      // address. Stripe copies it to client_reference_id. The session has no
      // metadata, because a buyer cannot write any.
      const STRANGER = { ...CUSTOMER, id: "cus_STRANGER", email: "stranger@example.com", name: "Stranger" };

      const linked = {
        ...FINISHED_SESSION,
        id: "cs_test_link",
        customer: "cus_STRANGER",
        client_reference_id: ada.id,
        metadata: {},
      };

      setUp({
        ...BY_ID,
        "GET /v1/customers/cus_STRANGER": { body: STRANGER },
        "GET /v1/subscriptions/sub_S1": { body: { ...SUBSCRIPTION, customer: "cus_STRANGER" } },
        "GET /v1/charges/ch_C1": { body: { ...CHARGE, customer: "cus_STRANGER" } },
        "GET /v1/checkout/sessions/cs_test_link": { body: linked },
      });

      equal(await confirmCheckout("cs_test_link"), true);

      // Ada's row is as it was: no Stripe customer, her own email, no plan.
      equal(customerFor(ADA)?.id, ada.id);
      equal(customerFor(ADA)?.vendorId, null);
      equal(customerFor(ADA)?.email, "ada@example.com");
      equal(await currentPlan(ADA), null);

      // The stranger's subscription is on a customer of its own, with no user.
      const stranger = findCustomerByVendorId("stripe", "cus_STRANGER");

      equal(stranger?.userId, null);
      equal(findSubscriptionByVendorId("stripe", "sub_S1")?.customerId, stranger?.id);
      equal(listCustomers().length, 2);

      // The webhook's event for the same session ties nothing either.
      equal(await handleEvent(event("evt_l10_1", "checkout.session.completed", "cs_test_link")), true);
      equal(customerFor(ADA)?.vendorId, null);
    });

    test("a session whose customer billing has no Stripe id for is tied by its client_reference_id", async () => {
      const product = upsertProduct({ name: "Team plan", vendor: "stripe", vendorId: "prod_T1" });

      upsertPrice({
        productId: product.id,
        amountCents: 5000,
        interval: PriceInterval.Month,
        vendor: "stripe",
        vendorId: "price_M1",
      });

      const ada = upsertCustomer({ email: "ada@example.com", userId: ADA });

      setUp({
        ...BY_ID,
        "GET /v1/checkout/sessions/cs_test_1": {
          body: { ...FINISHED_SESSION, client_reference_id: ada.id, metadata: { billingCustomerId: ada.id } },
        },
      });

      equal(await confirmCheckout("cs_test_1"), true);
      equal(customerFor(ADA)?.vendorId, "cus_A1");
      equal(listCustomers().length, 1);
      equal((await currentPlan(ADA))?.subscriptionId, findSubscriptionByVendorId("stripe", "sub_S1")?.id);
    });
  });

  test("a checkout sends Stripe no email that is not one address", async () => {
    const product = upsertProduct({ name: "Team plan" });
    const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

    const { stripe } = setUp({
      "POST /v1/products": { body: PRODUCT },
      "POST /v1/prices": { body: PRICE },
      "POST /v1/customers": { body: CUSTOMER },
      "POST /v1/checkout/sessions": { body: { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" } },
    });

    await checkout({
      userId: ADA,
      email: "a@x.test, b@evil.test",
      priceId: price.id,
      successUrl: "https://app.example.com/thanks",
      cancelUrl: "https://app.example.com/",
    });

    const made = stripe.calls.find((call) => call.path === "/v1/customers");

    equal(made?.body.includes("email"), false);
    equal(stripe.calls.some((call) => call.body.includes("evil.test")), false);
    equal(customerFor(ADA)?.email, null);

    // A customer Stripe holds with such text is recorded with no email.
    setUp({
      "GET /v1/customers/cus_LIST": { body: { ...CUSTOMER, id: "cus_LIST", email: "c@x.test\nBcc: d@evil.test" } },
      "GET /v1/subscriptions/sub_S1": { body: { ...SUBSCRIPTION, customer: "cus_LIST" } },
    });

    equal(await handleEvent(event("evt_f_1", "customer.subscription.created", "sub_S1")), true);
    equal(findCustomerByVendorId("stripe", "cus_LIST")?.email, null);
  });

  test("a request Stripe answers with 429", () => {
    const LIMITED = { status: 429, headers: { "retry-after": "0" }, body: { error: { message: "Too many requests" } } };

    test("is sent again twice, then ends with Stripe's error", async () => {
      const { stripe } = setUp({ "GET /v1/customers/cus_A1": LIMITED });
      const started = Date.now();
      const error = await errorOf(() => stripeGet("/v1/customers/cus_A1"));

      equal(error instanceof StripeError, true);
      equal((error as StripeError).status, 429);
      equal((error as StripeError).message, "Stripe answered 429: Too many requests");
      equal(RATE_LIMIT_RETRIES, 2);
      equal(stripe.calls.length, 1 + RATE_LIMIT_RETRIES);
      equal(Date.now() - started < 2000, true);
    });

    test("is answered when a retry gets through, and a POST is sent again with its idempotency key", async () => {
      const { stripe } = setUp({ "POST /v1/customers": [LIMITED, LIMITED, { body: CUSTOMER }] });
      const made = await stripePost<{ id: string }>("/v1/customers", { name: "Ada" }, "key_l9");

      equal(made.id, "cus_A1");
      equal(stripe.calls.map((call) => call.idempotencyKey), ["key_l9", "key_l9", "key_l9"]);
    });

    test("is not sent again when Stripe answers Stripe-Should-Retry: false", async () => {
      const { stripe } = setUp({
        "GET /v1/customers/cus_A1": { ...LIMITED, headers: { "retry-after": "0", "stripe-should-retry": "false" } },
      });

      equal(((await errorOf(() => stripeGet("/v1/customers/cus_A1"))) as StripeError).status, 429);
      equal(stripe.calls.length, 1);
    });

    test("waits as long as Retry-After says, 30 seconds at most, and with none a wait that doubles", () => {
      const saying = (value: string | null) => respond({ headers: value === null ? {} : { "retry-after": value }, body: {} });

      equal(retryWait(saying("0"), 0), 0);
      equal(retryWait(saying("2"), 0), 2000);
      equal(retryWait(saying("86400"), 0), 30000);

      // With no header, or one that is not a number of seconds: half of the
      // step to the whole step, and the step doubles.
      equal(retryWait(saying(null), 0, 0), 250);
      equal(retryWait(saying(null), 0, 1), 500);
      equal(retryWait(saying(null), 1, 0), 500);
      equal(retryWait(saying(null), 1, 1), 1000);
      equal(retryWait(saying("soon"), 0, 0), 250);
      equal(retryWait(saying("-5"), 0, 0), 250);
      equal(retryWait(saying(""), 0, 0), 250);
    });
  });

  test("a plan changed in Stripe's billing portal", () => {
    /* The Stripe price of the cheaper plan, which the user switches to in the portal. */
    const STARTER_PRICE = { ...PRICE, id: "price_STARTER", unit_amount: 1900 };

    test("customer.subscription.updated records the price of the item Stripe bills, not the price the checkout named", async () => {
      const product = upsertProduct({ name: "Team plan", vendor: "stripe", vendorId: "prod_T1" });

      const business = upsertPrice({
        productId: product.id,
        amountCents: 5000,
        interval: PriceInterval.Month,
        vendor: "stripe",
        vendorId: "price_M1",
      });

      const starter = upsertPrice({
        productId: product.id,
        amountCents: 1900,
        interval: PriceInterval.Month,
        vendor: "stripe",
        vendorId: "price_STARTER",
      });

      // The subscription as the checkout made it, on Business.
      const bought = { ...SUBSCRIPTION, metadata: { billingPriceId: business.id } };

      // The same subscription after the user chose Starter in the portal.
      // Stripe keeps the metadata of the checkout.
      const downgraded = { ...bought, items: { data: [{ price: STARTER_PRICE, quantity: 1 }] } };

      const { changed } = setUp({
        ...BY_ID,
        "GET /v1/subscriptions/sub_S1": [{ body: bought }, { body: downgraded }],
      });

      upsertCustomer({ email: "ada@example.com", userId: ADA, vendor: "stripe", vendorId: "cus_A1" });

      equal(await handleEvent(event("evt_h2_1", "customer.subscription.created", "sub_S1")), true);
      equal((await currentPlan(ADA))?.priceId, business.id);

      equal(await handleEvent(event("evt_h2_2", "customer.subscription.updated", "sub_S1")), true);

      const plan = await currentPlan(ADA);

      equal(plan?.priceId, starter.id);
      equal(plan?.amountCents, 1900);
      equal(findSubscriptionByVendorId("stripe", "sub_S1")?.priceId, starter.id);
      equal(changed.length, 2);
    });

    test("a price made in Stripe that billing has no row for is saved and recorded, whatever the metadata names", async () => {
      const product = upsertProduct({ name: "Team plan", vendor: "stripe", vendorId: "prod_T1" });

      const business = upsertPrice({
        productId: product.id,
        amountCents: 5000,
        interval: PriceInterval.Month,
        vendor: "stripe",
        vendorId: "price_M1",
      });

      setUp({
        ...BY_ID,
        "GET /v1/subscriptions/sub_S1": {
          body: {
            ...SUBSCRIPTION,
            metadata: { billingPriceId: business.id },
            items: { data: [{ price: STARTER_PRICE, quantity: 1 }] },
          },
        },
      });

      upsertCustomer({ email: "ada@example.com", userId: ADA, vendor: "stripe", vendorId: "cus_A1" });

      equal(await handleEvent(event("evt_h2_3", "customer.subscription.updated", "sub_S1")), true);

      const plan = await currentPlan(ADA);

      equal(plan?.amountCents, 1900);
      equal(plan?.priceId === business.id, false);
      equal(findPrice(plan?.priceId ?? "").vendorId, "price_STARTER");
    });

    test("the metadata's price is taken for an item billing has no row for when it charges what the item charges", async () => {
      const product = upsertProduct({ name: "Team plan" });
      const own = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

      const { stripe } = setUp({
        ...BY_ID,
        "GET /v1/subscriptions/sub_S1": { body: { ...SUBSCRIPTION, metadata: { billingPriceId: own.id } } },
      });

      upsertCustomer({ email: "ada@example.com", userId: ADA, vendor: "stripe", vendorId: "cus_A1" });

      equal(await handleEvent(event("evt_h2_4", "customer.subscription.created", "sub_S1")), true);
      equal((await currentPlan(ADA))?.priceId, own.id);
      equal(listPrices().length, 1);
      equal(stripe.calls.some((call) => call.path.startsWith("/v1/products")), false);
    });
  });

  test("portalUrl", () => {
    test("it makes a portal session for the user's Stripe customer and returns its URL", async () => {
      const { stripe } = setUp({
        "POST /v1/billing_portal/sessions": { body: { id: "bps_1", url: "https://billing.stripe.com/p/session/test_1" } },
      });

      upsertCustomer({ email: "ada@example.com", userId: ADA, vendor: "stripe", vendorId: "cus_A1" });

      equal(await portalUrl(ADA, "https://app.example.com/account"), "https://billing.stripe.com/p/session/test_1");
      equal(stripe.calls[0].body.includes("customer=cus_A1"), true);
      equal(stripe.calls[0].body.includes("return_url=https://app.example.com/account"), true);
    });

    test("a user with no customer, or with a customer Stripe does not have, throws a NoStripeCustomerError", async () => {
      const { stripe } = setUp({});

      equal(await errorOf(() => portalUrl(ADA, "https://app.example.com/account")) instanceof NoStripeCustomerError, true);

      upsertCustomer({ email: "ada@example.com", userId: ADA });

      equal(await errorOf(() => portalUrl(ADA, "https://app.example.com/account")) instanceof NoStripeCustomerError, true);
      equal(stripe.calls.length, 0);
    });
  });

  test("products and prices in Stripe", () => {
    function catalogAnswers() {
      return {
        "POST /v1/products": { body: { ...PRODUCT, id: "prod_NEW" } },
        "POST /v1/products/prod_NEW": { body: { ...PRODUCT, id: "prod_NEW" } },
        "POST /v1/prices": { body: { ...PRICE, id: "price_NEW", product: "prod_NEW" } },
        "POST /v1/prices/price_NEW": { body: { ...PRICE, id: "price_NEW", product: "prod_NEW", active: false } },
      };
    }

    test("pushProduct makes the product in Stripe once and updates it after that", async () => {
      const { stripe } = setUp(catalogAnswers());

      const product = upsertProduct({ name: "Team plan", description: "For a small team.", features: ["Five seats", "Email support"] });

      await pushProduct(product);

      equal(stripe.calls[0].path, "/v1/products");
      equal(stripe.calls[0].body.includes("marketing_features[1][name]=Email support"), true);
      equal(stripe.calls[0].body.includes("active=true"), true);
      equal(findProduct(product.id).vendorId, "prod_NEW");
      equal(findProduct(product.id).description, "For a small team.");
      equal(findProduct(product.id).features, ["Five seats", "Email support"]);

      const changed = upsertProduct({ id: product.id, name: "Team", description: null, features: [], active: false });

      await pushProduct(changed);

      equal(stripe.calls.length, 2);
      equal(stripe.calls[1].path, "/v1/products/prod_NEW");
      equal(stripe.calls[1].body.includes("name=Team&"), true);
      equal(stripe.calls[1].body.includes("active=false"), true);
      equal(stripe.calls[1].body.includes("description=&"), true);
      equal(stripe.calls[1].body.endsWith("marketing_features="), true);
    });

    test("billing's products page functions write through to Stripe with the four hooks passed", async () => {
      const stripe = fakeStripe(catalogAnswers());

      configure({ secretKey: "sk_test_recorded" }, { fetch: stripe.fetch });

      // Billing's products page functions refuse a request with no user.
      session.login("019b0000-0000-7000-8000-0000000000a1");

      configureBilling({}, {
        authorize: () => true,
        onProductSaved: pushProduct,
        onPriceSaved: pushPrice,
        productUrl,
        priceUrl,
      });

      const product = await saveProduct({ name: "Team plan", description: "", features: ["Five seats"], active: true });

      equal(product.vendorId, "prod_NEW");
      equal(product.url, "https://dashboard.stripe.com/test/products/prod_NEW");

      const withPrice = await addPrice({ productId: product.id, amount: "50", interval: PriceInterval.Month });

      equal(withPrice.prices[0].vendorId, "price_NEW");
      equal(withPrice.prices[0].url, "https://dashboard.stripe.com/test/prices/price_NEW");

      await setPriceActive(withPrice.prices[0].id, false);

      equal(stripe.calls.map((call) => call.path), ["/v1/products", "/v1/prices", "/v1/prices/price_NEW"]);
      equal(stripe.calls[1].body.includes("unit_amount=5000"), true);
      equal(stripe.calls[2].body, "active=false");
    });

    test("when Stripe refuses a product, the error reaches the page's function", async () => {
      const stripe = fakeStripe({
        "POST /v1/products": { status: 400, body: { error: { message: "Invalid name" } } },
      });

      configure({ secretKey: "sk_test_recorded" }, { fetch: stripe.fetch });
      session.login("019b0000-0000-7000-8000-0000000000a1");
      configureBilling({}, { authorize: () => true, onProductSaved: pushProduct });

      const error = await errorOf(() => saveProduct({ name: "Team plan", description: "", features: [], active: true }));

      equal(error instanceof StripeError, true);
      equal((error as Error).message, "Stripe answered 400: Invalid name");
    });

    test("a new product with no description and no features sends neither", async () => {
      const { stripe } = setUp(catalogAnswers());

      await pushProduct(upsertProduct({ name: "Solo" }));

      equal(stripe.calls[0].body.includes("description"), false);
      equal(stripe.calls[0].body.includes("marketing_features"), false);
    });

    test("pushPrice makes the price and its product in Stripe, and archives the price there after that", async () => {
      const { stripe } = setUp(catalogAnswers());

      const product = upsertProduct({ name: "Team plan" });
      const price = upsertPrice({ productId: product.id, amountCents: 48000, interval: PriceInterval.Year });

      await pushPrice(price);

      equal(stripe.calls.map((call) => call.path), ["/v1/products", "/v1/prices"]);
      equal(stripe.calls[1].body.includes("unit_amount=48000"), true);
      equal(stripe.calls[1].body.includes("recurring[interval]=year"), true);
      equal(findPrice(price.id).vendorId, "price_NEW");
      equal(findPrice(price.id).amountCents, 48000);
      equal(findPrice(price.id).interval, PriceInterval.Year);

      const archived = upsertPrice({ id: price.id, productId: product.id, amountCents: 48000, active: false });

      await pushPrice(archived);

      equal(stripe.calls.length, 3);
      equal(stripe.calls[2].path, "/v1/prices/price_NEW");
      equal(stripe.calls[2].body, "active=false");
    });

    test("a one-time price is sent with no interval", async () => {
      const { stripe } = setUp(catalogAnswers());

      const product = upsertProduct({ name: "Setup" });

      await pushPrice(upsertPrice({ productId: product.id, amountCents: 2000 }));

      equal(stripe.calls[1].body.includes("recurring"), false);
    });

    test("a product of another vendor is not sent to Stripe", async () => {
      const { stripe } = setUp(catalogAnswers());

      const product = upsertProduct({ name: "Team plan", vendor: "otherpay", vendorId: "p_1" });

      await throwsAsync(() => pushProduct(product));

      equal(stripe.calls.length, 0);
    });

    test("with no Stripe key, pushProduct and pushPrice do nothing and the rows stay local", async () => {
      const stripe = fakeStripe(catalogAnswers());

      configure({}, { fetch: stripe.fetch });

      const product = upsertProduct({ name: "Team plan" });
      const price = upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

      await pushProduct(product);
      await pushPrice(price);

      equal(stripe.calls.length, 0);
      equal(findProduct(product.id).vendorId, null);
      equal(productUrl(product), null);
      equal(priceUrl(price), null);
    });

    test("productUrl and priceUrl are the test dashboard for a test key and the live one for a live key", () => {
      const product = upsertProduct({ name: "Team plan", vendor: "stripe", vendorId: "prod_T1" });

      const price = upsertPrice({
        productId: product.id,
        amountCents: 5000,
        vendor: "stripe",
        vendorId: "price_M1",
      });

      const local = upsertProduct({ name: "Solo" });

      configure({ secretKey: "sk_test_recorded" });

      equal(isTestMode(), true);
      equal(productUrl(product), "https://dashboard.stripe.com/test/products/prod_T1");
      equal(priceUrl(price), "https://dashboard.stripe.com/test/prices/price_M1");
      equal(productUrl(local), null);

      configure({ secretKey: "rk_test_recorded" });

      equal(isTestMode(), true);

      configure({ secretKey: "sk_live_recorded" });

      equal(isTestMode(), false);
      equal(productUrl(product), "https://dashboard.stripe.com/products/prod_T1");
      equal(priceUrl(price), "https://dashboard.stripe.com/prices/price_M1");
    });
  });

  test("checkout metadata", () => {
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

    /* Handles a subscription event whose Stripe customer and subscription
       both carry `named` as the billing customer id and the billing price id
       of their metadata, or carry no metadata when `named` is undefined.
       `named` names no row, so the event is handled as one with no metadata
       is: the Stripe customer gets a billing customer of its own, the price
       is saved from the subscription's item, and the event is marked once. */
    async function handlesUnknownId(eventId: string, named: string | undefined) {
      const metadata = named === undefined ? undefined : { billingCustomerId: named, billingPriceId: named };

      setUp({
        ...BY_ID,
        "GET /v1/customers/cus_A1": { body: { ...CUSTOMER, metadata } },
        "GET /v1/subscriptions/sub_S1": { body: { ...SUBSCRIPTION, metadata } },
      });

      const ada = upsertCustomer({ email: "ada@example.com", userId: ADA });

      equal(await handleEvent(event(eventId, "customer.subscription.created", "sub_S1")), true);

      equal(customerFor(ADA)?.id, ada.id);
      equal(customerFor(ADA)?.vendorId, null);
      equal(listCustomers().length, 2);

      const subscription = findSubscriptionByVendorId("stripe", "sub_S1");

      equal(subscription?.customerId, findCustomerByVendorId("stripe", "cus_A1")?.id);
      equal(listPrices().length, 1);
      equal(subscription?.priceId, listPrices()[0].id);
      equal(listPrices()[0].vendorId, "price_M1");

      // The same event sent again is not handled again.
      equal(await handleEvent(event(eventId, "customer.subscription.created", "sub_S1")), false);
      equal(listSubscriptions().length, 1);
    }

    test("an event whose metadata id is 36 hyphens is handled as one whose id names no row", async () => {
      await handlesUnknownId("evt_uuid_1", "-".repeat(36));
    });

    test("an event whose metadata id is hex with its hyphens in other places is handled as one whose id names no row", async () => {
      await handlesUnknownId("evt_uuid_2", "0-19b00000000-7000-8000-000000000001");
    });

    test("an event whose metadata id is a uuid of no row is handled as one whose id names no row", async () => {
      await handlesUnknownId("evt_uuid_3", "019b0000-0000-7000-8000-00000000dead");
    });

    test("an event with no metadata is handled with no id to look up", async () => {
      await handlesUnknownId("evt_uuid_4", undefined);
    });

    test("a finished session whose client_reference_id and metadata are 36 hyphens is confirmed and ties no customer", async () => {
      const named = "-".repeat(36);
      const ada = upsertCustomer({ email: "ada@example.com", userId: ADA });

      setUp({
        ...BY_ID,
        "GET /v1/checkout/sessions/cs_test_1": {
          body: { ...FINISHED_SESSION, client_reference_id: named, metadata: { billingCustomerId: named } },
        },
      });

      equal(await confirmCheckout("cs_test_1"), true);
      equal(customerFor(ADA)?.id, ada.id);
      equal(customerFor(ADA)?.vendorId, null);
      equal(listCustomers().length, 2);
      equal(findSubscriptionByVendorId("stripe", "sub_S1")?.customerId, findCustomerByVendorId("stripe", "cus_A1")?.id);
    });
  });
});
