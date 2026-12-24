import { ForbiddenError, session, test, equal } from "@elements/app";
import * as billing from "@elements/billing";
import { PriceInterval } from "@elements/billing/models";
import { checkout } from "./checkout";
import { configure, isConfigured } from "./configure";
import { StripeRequest, StripeResponse } from "./models";
import { portalUrl } from "./portal";

const ADA = "019b0000-0000-7000-8000-0000000000a1";

/* The paths of the requests sent to Stripe, in order. */
let sent: string[] = [];

/* The form fields of the last request that made a checkout session. */
let sessionBody = "";

/* What Stripe answers a request to each path with. */
const ANSWERS: Record<string, unknown> = {
  "/v1/products": { id: "prod_H1", created: 1700000000, name: "Team", active: true },
  "/v1/prices": {
    id: "price_H1",
    created: 1700000000,
    product: "prod_H1",
    unit_amount: 5000,
    currency: "usd",
    active: true,
    recurring: { interval: "month" },
  },
  "/v1/customers": { id: "cus_H1", created: 1700000000, email: "ada@example.com", name: null },
  "/v1/checkout/sessions": { id: "cs_H1", url: "https://checkout.stripe.example/c/cs_H1" },
  "/v1/billing_portal/sessions": { id: "bps_H1", url: "https://billing.stripe.example/p/bps_H1" },
};

async function fakeStripe(url: string, request: StripeRequest): Promise<StripeResponse> {
  const path = new URL(url).pathname;

  sent.push(path);

  if (path === "/v1/checkout/sessions") {
    sessionBody = decodeURIComponent(request.body ?? "");
  }

  // Each product and price Stripe makes has an id of its own.
  const made = sent.length;
  const answer = ANSWERS[path] as { id: string };
  const unique = path === "/v1/products" || path === "/v1/prices" ? { ...answer, id: `${answer.id}_${made}` } : answer;

  return {
    status: 200,
    headers: { get: () => null },
    json: async () => unique,
  };
}

/*
 * The two hooks of billing that send its customer pages to Stripe, as an
 * app's setup/packages.ts passes them. The four addresses are ones the app
 * builds from getAppUrl() and its own routes. checkout is passed only with
 * a Stripe key, so an app with no key keeps billing's test checkout.
 */
function connect(): void {
  // A test starts with no session, and billing refuses a request without
  // one before it asks a hook.
  session.login(ADA);

  billing.configure({}, {
    authorize: () => true,
    currentUserId: () => ADA,
    currentUserEmail: () => "ada@example.com",
    checkout: !isConfigured() ? undefined : (request) => checkout({
      ...request,
      email: request.email ?? "",
      successUrl: "https://app.example/thanks",
      cancelUrl: "https://app.example/plans",
    }),
    manageUrl: (userId) => portalUrl(userId, "https://app.example/subscription"),
  });
}

test("billing's customer pages with Stripe", () => {
  test("with a Stripe key, starting a checkout answers Stripe's address and billing's test checkout is closed", async () => {
    sent = [];

    configure({ secretKey: "sk_test_x" }, { fetch: fakeStripe });
    connect();

    const product = billing.upsertProduct({ name: "Team" });
    const price = billing.upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

    equal(await billing.startCheckout(price.id), { vendorUrl: "https://checkout.stripe.example/c/cs_H1" });
    equal(sent.includes("/v1/checkout/sessions"), true);
    equal(sessionBody.includes("trial_period_days"), false);
    equal(billing.testCheckoutOpen(), false);

    // A product with a trial gives Stripe the same number of days.
    const trial = billing.upsertProduct({ name: "Company", trialDays: 14 });
    const trialPrice = billing.upsertPrice({ productId: trial.id, amountCents: 9000, interval: PriceInterval.Month });

    await billing.startCheckout(trialPrice.id);

    equal(sessionBody.includes("subscription_data[trial_period_days]=14"), true);

    let refused: unknown = null;

    try {
      await billing.payTestCheckout(price.id);
    } catch (error) {
      refused = (error as Error).constructor;
    }

    equal(refused, ForbiddenError);
    equal(await billing.currentPlan(ADA), null);

    // The checkout made the user's customer in Stripe, so the portal opens for them.
    equal(await billing.manageAtVendor(), "https://billing.stripe.example/p/bps_H1");
  });

  test("with no Stripe key, the checkout hook is not passed and billing's test checkout takes the payment", async () => {
    sent = [];

    configure({}, { fetch: fakeStripe });
    connect();

    const product = billing.upsertProduct({ name: "Team" });
    const price = billing.upsertPrice({ productId: product.id, amountCents: 5000, interval: PriceInterval.Month });

    equal(billing.testCheckoutOpen(), true);
    equal(await billing.startCheckout(price.id), { vendorUrl: null });
    equal((await billing.payTestCheckout(price.id))?.vendor, "test");
    equal(sent, []);
  });
});
