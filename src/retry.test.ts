/**
 * These tests commit for real, because they prove that an event whose
 * handling throws is not marked as handled: inside a test's own
 * transaction, `db.tx()` joins it and a caught throw undoes nothing. Every
 * id here ends in "_RETRY", no other test file uses one, and each test
 * removes the rows it committed.
 *
 * @test tx=false
 */

import { test, equal, db } from "@elements/app";
import {
  PaymentState,
  configure as configureBilling,
  findPaymentByVendorId,
  findRefundByVendorId,
} from "@elements/billing";
import { StripeNotReadyError } from "./client";
import { configure } from "./configure";
import { StripeEvent, StripeRequest, StripeResponse } from "./models";
import { handleEvent } from "./webhook";

/* Recorded Stripe objects, in the shape API version 2024-06-20 returns.
   Every value is invented. */

const CHARGE = {
  id: "ch_RETRY",
  created: 1700000500,
  amount: 2000,
  currency: "usd",
  status: "succeeded",
  description: "Setup",
  customer: null,
  invoice: null,
  balance_transaction: { id: "txn_RETRY", amount: 2000, fee: 88, net: 1912, currency: "usd" },
};

/* The same charge in the first moments after the buyer paid. */
const CHARGE_WITH_NO_FEE_YET = { ...CHARGE, balance_transaction: null };

const REFUND = {
  id: "re_RETRY",
  created: 1700000600,
  amount: 2000,
  currency: "usd",
  charge: "ch_RETRY",
  status: "succeeded",
  balance_transaction: { id: "txn_RETRY_2", amount: -2000, fee: 0, net: -2000, currency: "usd" },
};

const PENDING_REFUND = { ...REFUND, status: "pending", balance_transaction: null };

function event(id: string, type: string, objectId: string): StripeEvent {
  return { id, type, data: { object: { id: objectId } } };
}

/**
 * Sets the package up with a stand-in for Stripe. `answers` maps a path to
 * the bodies Stripe answers with, in order. The last body is given again
 * for every later request.
 */
function setUp(answers: Record<string, unknown[]>): void {
  async function fetch(url: string, request: StripeRequest): Promise<StripeResponse> {
    const path = url.replace("https://api.stripe.com", "").split("?")[0];
    const bodies = answers[path];
    const body = bodies.length > 1 ? bodies.shift() : bodies[0];

    return {
      status: 200,
      headers: { get: () => null },
      json: async () => body,
    };
  }

  configure({ secretKey: "sk_test_recorded" }, { fetch });
  configureBilling();
}

function cleanUp(): void {
  db.query`
    delete from billing.refunds
    where
      vendor = 'stripe'
      and vendorId = 're_RETRY'
  `;

  db.query`
    delete from billing.payments
    where
      vendor = 'stripe'
      and vendorId = 'ch_RETRY'
  `;

  db.query`
    delete from billing.events
    where
      vendor = 'stripe'
      and vendorId in ('evt_1_RETRY', 'evt_2_RETRY')
  `;
}

/** What the call throws, or undefined when it throws nothing. */
async function errorOf(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }

  return undefined;
}

/* The tests are nested in one block so they run one after another: they
   share what configure() sets and the rows they commit. */
test("an event that cannot be applied yet", () => {
  test("a charge with no balance transaction yet fails its event, and the same event sent again records the payment", async () => {
    cleanUp();
    setUp({ "/v1/charges/ch_RETRY": [CHARGE_WITH_NO_FEE_YET, CHARGE] });

    const error = await errorOf(() => handleEvent(event("evt_1_RETRY", "charge.succeeded", "ch_RETRY")));

    equal(error instanceof StripeNotReadyError, true);
    equal(findPaymentByVendorId("stripe", "ch_RETRY"), undefined);

    // The event was not marked as handled, so Stripe's next delivery of it is handled.
    equal(await handleEvent(event("evt_1_RETRY", "charge.succeeded", "ch_RETRY")), true);
    equal(findPaymentByVendorId("stripe", "ch_RETRY")?.feeCents, 88);

    // A third delivery finds the event marked and changes nothing.
    equal(await handleEvent(event("evt_1_RETRY", "charge.succeeded", "ch_RETRY")), false);

    cleanUp();
  });

  test("a refund that is still pending fails its event, and the same event sent again records the refund", async () => {
    cleanUp();

    setUp({
      "/v1/charges/ch_RETRY": [CHARGE],
      "/v1/refunds": [{ data: [PENDING_REFUND], has_more: false }, { data: [REFUND], has_more: false }],
    });

    equal(await handleEvent(event("evt_1_RETRY", "charge.succeeded", "ch_RETRY")), true);

    const error = await errorOf(() => handleEvent(event("evt_2_RETRY", "charge.refunded", "ch_RETRY")));

    equal(error instanceof StripeNotReadyError, true);
    equal(findRefundByVendorId("stripe", "re_RETRY"), undefined);
    equal(findPaymentByVendorId("stripe", "ch_RETRY")?.state, PaymentState.Succeeded);

    equal(await handleEvent(event("evt_2_RETRY", "charge.refunded", "ch_RETRY")), true);
    equal(findRefundByVendorId("stripe", "re_RETRY")?.amountCents, 2000);
    equal(findPaymentByVendorId("stripe", "ch_RETRY")?.state, PaymentState.Refunded);

    cleanUp();
  });
});
