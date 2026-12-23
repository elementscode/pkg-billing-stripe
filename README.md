# @elements/billing-stripe

Stripe for `@elements/billing`. The package creates Stripe Checkout Sessions
and billing portal sessions, creates billing's products and prices in Stripe,
receives Stripe's webhook events and imports an account's history. It calls
the Stripe REST API with `fetch` and has no tables: it writes billing's tables
by calling the functions `@elements/billing` exports, with `stripe` as the
`vendor` of every row.

## Integration

Each block below is copied from the `saas` scaffold, where the build
type checks it.

### Install

```bash Terminal
elements install @elements/billing-stripe
```

`@elements/billing` is a peer dependency, so `elements install` installs
billing too when the app does not have it. Add billing to the app first,
from the "Integration" section of its README.

### Config Keys

```jsoc config.jsoc
billingStripe: {
  secretKey: env("STRIPE_SECRET_KEY", ""),
  webhookSecret: env("STRIPE_WEBHOOK_SECRET", ""),
},
```

The app builds and starts in development with both keys empty. With no
`secretKey`, `isConfigured()` returns false, billing's products page saves
its rows in billing only, and `checkout`, `confirmCheckout`, `portalUrl` and
the import throw a `StripeNotConfiguredError`, which the app catches to show
its own page. To check out in development, put a Stripe test key, which
starts with `sk_test_`, in `config/env/development.env` as
`STRIPE_SECRET_KEY`.

Production needs both values, set in the deploy machine's environment.
`STRIPE_SECRET_KEY` is the secret key or a restricted key from the API keys
page of the Stripe dashboard. `STRIPE_WEBHOOK_SECRET` is the signing secret,
which starts with `whsec_`, that the Stripe dashboard shows for the webhook
endpoint. "Webhooks" below has the endpoint's address and the events to
choose for it. The package has no key for a path or an address: the app
mounts the router in `index.ts`, and passes the addresses Stripe returns a
person to as arguments of `checkout` and `portalUrl`.

### Setup

The call goes in the app's `setup/packages.ts`, which the web server, the job
worker and the tests all run.

```ts setup/packages.ts
import config from "#config";
import * as billingStripe from "@elements/billing-stripe";

billingStripe.configure(config.billingStripe);
```

### Routes

The package has one router, with one route: `POST /webhook`, which Stripe
posts events to. The route is relative to the path the app mounts the router
at in `index.ts`. The path below is the `saas` scaffold's, and the webhook's
address with it is the app's address followed by `/billing/stripe/webhook`.

```ts index.ts
import { router as billingStripeRouter } from "@elements/billing-stripe/router";

app.route("/billing/stripe/*", billingStripeRouter);
```

The webhook has no session and checks Stripe's signature. An app whose
middleware sends every signed-out request to sign in lists the webhook's path
with its public paths, as `app/shared/routes.ts` of the `saas` scaffold does:

```ts app/shared/routes.ts
const PUBLIC = [
  "/billing/stripe/webhook",
];
```

### Menu

The package has no page, so it adds no menu entry.

### Hooks

The package's one hook, `fetch`, replaces the global `fetch` for every
request to Stripe. The package's tests pass it, and an app does not.

The package connects to `@elements/billing` through four hooks of billing.
The app passes a function of this package for each one, so a product or
price saved on billing's products page is created or changed in Stripe, and
the page links each row to its page in the Stripe dashboard.

```ts setup/packages.ts
import * as billing from "@elements/billing";
import * as billingStripe from "@elements/billing-stripe";
import { authorizeBilling } from "#app/shared/guard";

billing.configure(config.billing, {
  authorize: authorizeBilling,
  onProductSaved: billingStripe.pushProduct,
  onPriceSaved: billingStripe.pushPrice,
  productUrl: billingStripe.productUrl,
  priceUrl: billingStripe.priceUrl,
});
```

The package has no `authorize` hook of its own. The import button calls
billing's `authorize` hook with `BillingAction.Import`, and imports only when
the hook returns `true`.

Every record the package writes goes through billing, so billing's `onPaid`,
`onRefunded`, `onPayout`, `onPayoutChanged` and `onPlanChanged` hooks report
each Stripe payment, refund, payout and plan change to the app. The README
of `@elements/billing` has an example of each.

### Templates

The package has one template, a button that imports the Stripe account's history and then lists what it
added. The setup page of the `saas` scaffold shows the button:

```ehtml app/pages/setup/template.ehtml
import { StripeImport } from "@elements/billing-stripe/templates/stripe-import";

<StripeImport disabled={!progress.hasStripeKey || (!hasChart && state.saved === 0)} />
```

`disabled` is optional, and the expression is the app's own: the app turns
the button off until it has a Stripe key and a chart of accounts.

### Checkout

The app writes the pages that sell a plan, and calls three functions of this
package from them.

`checkout` starts a Stripe Checkout session for a billing price and returns
the address to send the buyer to. Stripe sends the buyer to `successUrl`
after paying and to `cancelUrl` when the buyer goes back. Each is a full
address, which the app builds from `getAppUrl()` of `@elements/app` and a
route of its own and passes as an argument. The call below is as
`app/shared/checkout.ts` of an app writes it. `user` is the signed-in user,
and `TRIAL_DAYS` and the two routes are the app's own.

```ts app/shared/checkout.ts
import { getAppUrl } from "@elements/app";
import * as billingStripe from "@elements/billing-stripe";

const url = await billingStripe.checkout({
  userId: user.id,
  email: user.email,
  name: user.name,
  priceId,
  trialDays: TRIAL_DAYS,
  successUrl: `${getAppUrl()}/checkout/thanks`,
  cancelUrl: `${getAppUrl()}/pricing?price=${priceId}`,
});
```

`confirmCheckout` asks Stripe whether the buyer finished a session and has
billing record the session's subscription and payment. A development machine
has no address Stripe can post a webhook to, so the page at `successUrl`
calls `confirmCheckout` with the `session_id` of its address, then reads the
plan from billing. The function and the page are from the `saas` scaffold.

```ts app/shared/checkout.ts
/** @server */
export async function confirmPurchase(sessionId: string): Promise<boolean> {
  if (sessionId === "" || !billingStripe.isConfigured()) {
    return false;
  }

  return await billingStripe.confirmCheckout(sessionId);
}
```

```ts app/pages/checkout/thanks/index.ts
const confirmed = await confirmPurchase(String(req.query.session_id ?? ""));
const plan = await billing.currentPlan(user.id);
```

`portalUrl` returns the address of Stripe's billing portal for a user, where
the user changes their card, changes or cancels their subscription and reads
their invoices. `returnUrl` is the full address the portal's back link
goes to, which the app builds from `getAppUrl()` and a route of its own. The
`@rpc` function below is as `app/pages/account/home/rpc.ts` of an app writes
it. It returns the address, and the page's template sends the browser to it.
A user who never started a checkout has no Stripe customer, and `portalUrl`
throws a `NoStripeCustomerError` for that user.

```ts app/pages/account/home/rpc.ts
import { getAppUrl } from "@elements/app";
import * as billingStripe from "@elements/billing-stripe";
import * as auth from "@elements/auth";

/** Where the portal button sends the browser, or why it cannot. */
export interface PortalAnswer {
  /** The address of Stripe's billing portal for the signed-in customer, or "". */
  url: string;

  /** A sentence for the page when there is no address, or "". */
  problem: string;
}

/** @rpc */
export async function openBillingPortal(): Promise<PortalAnswer> {
  const user = auth.requireUser();

  if (!billingStripe.isConfigured()) {
    return { url: "/checkout/not-connected", problem: "" };
  }

  try {
    return { url: await billingStripe.portalUrl(user.id, `${getAppUrl()}/account`), problem: "" };
  } catch (error) {
    const known = error instanceof billingStripe.NoStripeCustomerError || error instanceof billingStripe.StripeError;

    if (!known) {
      throw error;
    }

    return {
      url: "",
      problem: "This plan was not bought through Stripe Checkout, so Stripe has no billing portal for it.",
    };
  }
}
```

## Tables

The package has no table. Every row it writes is a row of
`@elements/billing`, with `stripe` as the row's `vendor`.

## Enums

Billing has its own enums and stores no Stripe word. `src/words.ts` has one
function for each kind of object. Each function throws an error that names
the word when Stripe sends a word that is not in its table, and the row is
not written.

| Function | Stripe's word | Billing's member |
|---|---|---|
| `subscriptionStatusOf` | `incomplete` | `SubscriptionStatus.Incomplete` |
| | `incomplete_expired` | `SubscriptionStatus.Canceled` |
| | `trialing` | `SubscriptionStatus.Trialing` |
| | `active` | `SubscriptionStatus.Active` |
| | `past_due` | `SubscriptionStatus.PastDue` |
| | `unpaid` | `SubscriptionStatus.Unpaid` |
| | `paused` | `SubscriptionStatus.Paused` |
| | `canceled` | `SubscriptionStatus.Canceled` |
| `payoutStatusOf` | `pending` | `PayoutStatus.Pending` |
| | `in_transit` | `PayoutStatus.InTransit` |
| | `paid` | `PayoutStatus.Paid` |
| | `canceled` | `PayoutStatus.Canceled` |
| | `failed` | `PayoutStatus.Failed` |
| `priceIntervalOf` | `month` | `PriceInterval.Month` |
| | `year` | `PriceInterval.Year` |
| | `day`, `week` | null: billing has no such interval, so the price adds nothing to recurring revenue |
| `refundProgressOf` | `succeeded`, or no status | `RefundProgress.Succeeded`: the refund is recorded |
| | `pending`, `requires_action` | `RefundProgress.Waiting`: a `StripeNotReadyError` |
| | `failed`, `canceled` | `RefundProgress.Failed`: no money was returned, so nothing is recorded |

`incomplete_expired` is a subscription whose first payment did not go through
before Stripe closed the subscription, so billing has it as canceled.
`currencyOf` writes Stripe's `usd` as `USD`, the form billing stores, and
`checkout` sends a billing price's currency to Stripe in lower case.

## Configuration

"Integration" above has the `configure` call as an app writes it. The types
of the call are below.

```ts
function configure(opts?: Partial<StripeOptions>, hooks?: StripeHooks): void;

interface StripeOptions {
  secretKey: string;      // a Stripe secret key or restricted key
  webhookSecret?: string; // the signing secret of the webhook endpoint, "whsec_..."
}

interface StripeHooks {
  fetch?: (url: string, request: StripeRequest) => Promise<StripeResponse>;
}
```

- With no `secretKey`, `isConfigured()` returns false, and `checkout`,
  `confirmCheckout`, `portalUrl`, `importHistory` and
  `importNow` throw a `StripeNotConfiguredError`. The class is exported, so an
  app catches it and shows its own setup message.
- The package sends `secretKey` to Stripe in the `Authorization` header of
  each request. It does not log the key and does not put the key in an error
  message.
- `fetch` replaces the global `fetch` for every request to Stripe. The
  package's tests pass a function that answers with recorded responses.
- Every request names Stripe API version `2024-06-20`, so the responses have
  the same fields whatever the account's default version is.

## Exports

Every function has the `@server` build tag and returns a promise, except
`signPayload` and `verifySignature`.

| Function | Result |
|---|---|
| `checkout(input)` | Starts a checkout of a billing price for a signed-in user and returns the Stripe Checkout URL. "checkout" below has the input. |
| `confirmCheckout(sessionId)` | Reads a Checkout Session from Stripe and, when the buyer finished it, records its subscription, and its payment when Stripe has made the charge's balance transaction. Returns whether the buyer finished it. |
| `portalUrl(userId, returnUrl)` | Creates a session of Stripe's billing portal for the user's Stripe customer and returns its URL. In the portal the user changes their card, cancels or changes their subscription and reads their invoices. Throws a `NoStripeCustomerError` for a user who has never started a checkout. |
| `isConfigured()` | Whether a `secretKey` was passed to `configure`. Returns a value, not a promise. |
| `isTestMode()` | Whether the `secretKey` starts with `sk_test_` or `rk_test_`. Returns a value, not a promise. |
| `pushProduct(product)`, `pushPrice(price)` | Billing's `onProductSaved` and `onPriceSaved` hooks. Each calls `productInStripe` or `priceInStripe` when a `secretKey` is set, and does nothing when none is set. |
| `productUrl(product)`, `priceUrl(price)` | Billing's `productUrl` and `priceUrl` hooks: the address of the row's page in the Stripe dashboard, or null for a row with no Stripe id. For a test key the address starts with `https://dashboard.stripe.com/test`. These two return a value, not a promise. |
| `productInStripe(product)`, `priceInStripe(price)` | Creates a billing product or price in Stripe and saves the Stripe id on the billing row. For a row that has a Stripe id, updates the Stripe product's name, description, features and `active`, or the Stripe price's `active`. Returns the billing row. |
| `importHistory(options?)` | Reads the account's history from Stripe and records it in billing. Returns the number of records it added, by kind. |
| `handleEvent(event)` | Writes the records of one Stripe event whose signature was verified to billing. Returns false, and writes no row, for an event id it has seen before. Throws a `StripeNotReadyError`, and does not mark the event as handled, for a charge or a refund Stripe has not finished. |
| `StripeNotReadyError` | The error for a charge that succeeded and has no balance transaction yet, and for a refund whose status is `pending` or `requires_action`. |
| `receiveWebhook(payload, signature)` | Verifies the signature of a webhook body, then calls `handleEvent` with the event in the body. Returns false when the signature is not valid. |
| `verifySignature(payload, header, secret, now?)` | Whether a `Stripe-Signature` header signs the payload with the secret, within five minutes of `now`. |
| `signPayload(payload, secret, at?)` | The `Stripe-Signature` header Stripe would send for a payload. For tests. |
| `ImportStripeHistoryJob` | A job whose `run()` calls `importHistory()`. |
| `subscriptionStatusOf(word)`, `payoutStatusOf(word)`, `priceIntervalOf(word)`, `currencyOf(word)` | Billing's enum member for Stripe's word. "Enums" above has each mapping. These four return a value, not a promise. |
| `refundProgressOf(word)` | The `RefundProgress` member for the status of a Stripe refund. Returns a value, not a promise. |
| `importNow()` | The `@rpc` form of `importHistory()`, for a button on a page. It calls billing's `authorize` first with `BillingAction.Import`, so the `authorize` hook the app passed to billing decides who may import: it imports only when the hook returns `true`. With no hook it throws a `ForbiddenError`. |

### checkout

```ts
function checkout(input: CheckoutInput): Promise<string>;

interface CheckoutInput {
  userId: string;     // the signed-in user's id
  email: string;
  name?: string;
  priceId: string;    // the id of a billing price
  successUrl: string; // where Stripe sends the buyer after paying
  cancelUrl: string;  // where Stripe sends a buyer who goes back
  quantity?: number;  // 1 when left out
  trialDays?: number; // starts a subscription with a trial of that many days
}
```

`checkout` finds or adds the billing customer whose `userId` is the user's id.
The first time that customer checks out, `checkout` creates a Stripe customer
and saves the Stripe customer id on the billing customer. Each later checkout
of the same user sends the saved Stripe customer id. The request that creates
the Stripe customer has the `Idempotency-Key` header
`billing-customer-<billing customer id>`. Stripe keeps a key for 24 hours and
answers a second request that has the same key and the same values with the
customer the first request made, so two checkouts one user starts at the same
moment create one Stripe customer.

The request that creates the Checkout Session has an `Idempotency-Key` header
too: `billing-checkout-` and a SHA-256 hash of the request's values and of the
count of subscriptions, payments and refunds billing has for the customer. A
second press of the checkout button, and a request sent again after a
failure, have the same key, so Stripe answers both with one session. When the
buyer finishes a session, billing records its subscription or its payment,
the count changes, and the next checkout of the same price creates a new
session.

`portalUrl` sends no `Idempotency-Key`. The URL of a portal session is for
one visit, and Stripe would answer a key it has seen with the session the
first request made.

A price with an `interval` starts a subscription, and a price without one is
paid once. A billing price that has no Stripe id is created in Stripe by its
first checkout, and its product is created first when the product has no
Stripe id. `checkout` saves both Stripe ids on the billing rows as `vendor`
and `vendorId`. A price or product whose `active` is false is refused with a
`ValidationError`.

Stripe replaces `{CHECKOUT_SESSION_ID}` in `successUrl` with the id of the
session. When `successUrl` does not contain `{CHECKOUT_SESSION_ID}`,
`checkout` adds `session_id={CHECKOUT_SESSION_ID}` to its query string.

"Checkout" in "Integration" has a call of
`checkout`, of `confirmCheckout` and of `portalUrl` from the `saas` scaffold.

### confirmCheckout

```ts
function confirmCheckout(sessionId: string): Promise<boolean>;
```

The page at `successUrl` calls `confirmCheckout` with the `session_id` of its
URL, then calls billing's `currentPlan`.

`confirmCheckout` writes the subscription to the billing customer who started
the checkout, the customer that has the user's `userId`. Billing then calls
`onPlanChanged`, and `currentPlan(userId)` returns the plan. A development
machine has no URL Stripe can post a webhook to, so on a development machine
`confirmCheckout` is the only function that records the checkout.

`confirmCheckout` and the webhook write the same rows from what each reads
from Stripe. An app can call both, in either order and any number of times:
the subscription and the payment are recorded once and `onPlanChanged` is
called once.

Stripe makes a charge's balance transaction, which has the fee, a short time
after the buyer pays. When the session's charge has no balance transaction
yet, `confirmCheckout` records the subscription, records no payment and
returns true. The webhook records the payment, or the next `importHistory`
does on a machine Stripe cannot post to.

`confirmCheckout` returns false and writes no row for a session
the buyer has not finished, for an id Stripe does not know, and for text that
is not a session id.

### portalUrl

```ts
function portalUrl(userId: string, returnUrl: string): Promise<string>;
```

The URL opens the portal once. Call `portalUrl` each time the user asks for
the portal. A change the user makes in the portal reaches billing through the
webhook's `customer.subscription.updated` and `customer.subscription.deleted`
events.

### Catalog

A person adds products and prices on billing's `products` page. With the
four hooks in "Integration"
passed to `billing.configure`, each save on that page is also a request to
Stripe:

| On the products page | Request to Stripe |
|---|---|
| Add a product | `POST /v1/products` with the name, description, features (`marketing_features`) and `active`. The Stripe product id is saved on the billing product. |
| Change a product | `POST /v1/products/<id>` with the same fields. An empty description or feature list clears the Stripe product's. |
| Add a price | `POST /v1/prices` with the amount in cents, the currency and the interval. The Stripe price id is saved on the billing price. A product with no Stripe id is created first. |
| Archive or restore a price | `POST /v1/prices/<id>` with `active`. Stripe never changes the amount of a price, so the page has no way to change one. |

The request is sent inside the `db.tx()` that writes the billing row. When
Stripe refuses the request, the billing row is not written. A request that
creates a product or a price has the `Idempotency-Key` header
`billing-product-<billing product id>` or `billing-price-<billing price id>`,
so the same request sent twice for one billing row within 24 hours creates
one object in Stripe.

Each product and price that has a Stripe id shows an "Open in Stripe" link on
the page. The link opens the product or the price in the Stripe dashboard, in
test mode when `secretKey` is a test key.

With no `secretKey`, `pushProduct` and `pushPrice` do nothing, and the page
saves the rows in billing only. After a key is set, `checkout` creates a price
and its product in Stripe the first time the price is sold. A product or price
whose `vendor` is not `stripe` and not null is refused with an error.

A product or price made in the Stripe dashboard reaches billing through
`importHistory`.

### importHistory

```ts
function importHistory(options?: { since?: Date }): Promise<ImportCounts>;

interface ImportCounts {
  customers: number;
  products: number;
  prices: number;
  subscriptions: number;
  payments: number;
  refunds: number;
  payouts: number;
  notReady: number;
}
```

`importHistory` reads customers, products, prices, subscriptions, charges,
refunds and payouts, in that order. It reads each kind 100 to a request, the
newest first as Stripe lists them, and records the 100 objects of one answer
before it sends the next request. It
reads each charge with its balance transaction, so each payment has
`grossCents` and `feeCents` before billing calls `onPaid`. Billing computes
`netCents` as `grossCents - feeCents`, which equals the `net` of Stripe's
balance transaction. Only a
charge that succeeded becomes a payment, and only a payout whose status is
`paid` becomes a payout. A payout billing has recorded gets the status Stripe
has for it now.

A charge that succeeded and has no balance transaction yet, and a refund
whose status is `pending` or `requires_action`, are not recorded and are
counted in `notReady`. The next `importHistory` reads them again.

A refund is recorded in the currency of its payment. When the buyer paid in a
currency other than the account's, the payment's `grossCents` and the
refund's `amountCents` are both the amounts of Stripe's balance transactions,
in the account's currency.

Billing stores one amount for a price and one price and quantity for a
subscription. A Stripe price with no `unit_amount`, such as a tiered price,
and a Stripe subscription that does not have exactly one item are refused
with an error that names the Stripe id, in the import and in the webhook.

The webhook and `importHistory` write a subscription the same way. These
fields of Stripe's subscription go to billing's:

| Stripe | billing | |
|---|---|---|
| `status` | `status` | Mapped by `subscriptionStatusOf`. |
| `start_date` | `startedAt` | Unix seconds become a time. With a trial, Stripe's start is the start of the trial. A subscription with no `start_date` takes `created`. |
| `trial_end` | `trialEndsAt` | Null with no trial. |
| `current_period_end` | `currentPeriodEndsAt` | When the period that is paid for ends. |
| `items.data[0].quantity` | `quantity` | The quantity of the subscription's one item. An item with no quantity leaves billing's value as it is, which is 1 on a new row. |
| `canceled_at` | `canceledAt` | When the cancellation was requested. |
| `ended_at` | `endedAt` | When the subscription ended. Null until then. |

A subscription billing already has is written again on each import with what
Stripe has now.

`importHistory` can run again at any time. A record that billing already has
is not recorded again and calls no hook. It sends only `GET` requests, so a
restricted key with read access to customers, products, prices, subscriptions,
charges, balance transactions, invoices, refunds and payouts is enough. When
Stripe answers 429, the package waits the number of seconds in the
`Retry-After` header and sends the request again.

To run the import in a worker, schedule the job:

```ts
import { ImportStripeHistoryJob } from "@elements/billing-stripe";

app.cron("every day at 3am", "stripe import", () => new ImportStripeHistoryJob().schedule());
```

## Templates

`@elements/billing-stripe/templates/stripe-import` exports `StripeImport`, a
button that calls `importNow()` and then lists what it added. An app puts it
on a setup or settings page, as "Templates" in "Integration" shows.

Its attributes are `label`, `disabled` and `onImported`, a function called
with the counts.

## Webhooks

| Route | What it does |
|---|---|
| `POST /webhook`, under the path the app mounts the router at | Receives a Stripe event. It has no session and checks the `Stripe-Signature` header against `webhookSecret`. |

The route computes the HMAC-SHA256 of the timestamp, a dot and the request
body as it was sent, and compares the result to the header with a
constant-time comparison. A signature older than five minutes, or a body the
secret did not sign, is answered with 400 and nothing is written.

In the Stripe dashboard, add an endpoint at the app's address followed by
the path the app mounted the router at and `/webhook`, such as
`https://app.example.com/billing/stripe/webhook`, with these events:

| Event | What is written to billing |
|---|---|
| `checkout.session.completed` | The session's subscription, written to the billing customer who started the checkout, and the charge of its invoice or payment intent as a payment. |
| `invoice.paid` | The invoice's subscription, and its charge as a payment with the invoice's tax. |
| `charge.succeeded`, `charge.updated` | The charge as a payment, with its fee and net from the balance transaction. Stripe sends `charge.updated` when it has made the balance transaction of a charge that succeeded without one. |
| `charge.refunded` | Each refund of the charge. Billing computes the payment's `refundedCents` and `state` from the refunds. |
| `refund.updated`, `charge.refund.updated` | The refund the event names, when its status is `succeeded`. Stripe sends one of them when a pending refund succeeds or fails. |
| `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` | The subscription with its status, period end, cancel time, start, trial end, quantity and end. |
| `payout.paid` | The payout. |
| `payout.failed`, `payout.canceled` | The new status of a payout billing has recorded, through billing's `changePayoutStatus`. Stripe sends `payout.failed` for a payout the bank sent back, which can be a payout Stripe reported as paid some days before. Billing calls the app's `onPayoutChanged` hook with the payout and the status it had, and the app reverses what it posted for the payout. A payout billing has not recorded is not written. |

The handler reads the object each event names from Stripe again before it
writes the object. An event delivered twice is handled once: the second
delivery sends no request to Stripe and changes no row. A charge named by
several events is recorded as one payment. The event is marked as handled in
the same `db.tx()` as its rows, so when the handler throws, the route answers
500, no row is written, and Stripe sends the event again.

An event that cannot be applied yet is answered the same way. A charge that
succeeded can reach the webhook before Stripe has made its balance
transaction, which has the fee, and a refund can be `pending`. The handler
throws a `StripeNotReadyError`, the event is not marked as handled, and the
route answers 500. Stripe sends an event that was answered with an error
again for up to three days, and each delivery reads the charge or the refund
from Stripe again, so the payment is recorded with its fee by a later
delivery or by the `charge.updated` event. A refund that failed or was
canceled returned no money: its event is marked as handled and no refund is
recorded.

## Tests

`src/test.ts` answers every Stripe request from recorded response objects. It
checks signature verification, each webhook event, a duplicate event,
`importHistory` over two pages of charges with one 429 answer, `checkout`,
`confirmCheckout` before and after the webhook, `portalUrl`, each function with
no `secretKey`, and a product and a price created and updated in Stripe.
It calls `subscriptionStatusOf`, `payoutStatusOf`, `priceIntervalOf` and
`refundProgressOf` with every word Stripe documents and with a word Stripe
does not document.

`src/retry.test.ts` has the `@test tx=false` build tag, so its tests commit.
It checks that an event about a charge with no balance transaction, or about
a pending refund, is not marked as handled, and that the same event delivered
again records the payment or the refund. Each test deletes the rows it
committed.

