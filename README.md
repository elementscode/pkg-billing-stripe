# @elements/billing-stripe

Stripe for `@elements/billing`. The package creates Stripe Checkout Sessions
and billing portal sessions, creates billing's products and prices in Stripe,
receives Stripe's webhook events and imports an account's history. It calls
the Stripe REST API with `fetch` and has no tables: it writes billing's tables
by calling the functions `@elements/billing` exports, with `stripe` as the
`vendor` of every row.

## Integration

### Install

```bash Terminal
elements install @elements/billing-stripe
```

`@elements/billing` is a peer dependency, so the command installs billing
too. Set billing up first, from "Integration" in its README.

### Config Keys

```jsoc config.jsoc
billingStripe: {
  secretKey: env("STRIPE_SECRET_KEY", ""),
  webhookSecret: env("STRIPE_WEBHOOK_SECRET", ""),
},
```

The package needs a Stripe test key to do anything: put one, which starts
with `sk_test_`, in `config/env/development.env` as `STRIPE_SECRET_KEY`.
`webhookSecret` is needed on a machine Stripe can post to, and "Webhooks"
says where its value comes from.

### Setup

```ts setup/packages.ts
import config from "#config";
import * as billingStripe from "@elements/billing-stripe";

billingStripe.configure(config.billingStripe);
```

### Routes

The package has no page. It has one router, for Stripe's webhook, and the
app writes the two routes that sell a price: one starts a checkout, and one
is where Stripe returns the buyer.

```ts index.ts
import { router as billingStripeRouter } from "@elements/billing-stripe/router";
import buy from "#app/pages/buy";
import thanks from "#app/pages/thanks";

app.route("/billing/stripe/*", billingStripeRouter);
app.route("/buy/:priceId", buy);
app.route("/thanks", thanks);
```

`userId` is the signed-in user's id, a UUID. `priceId` is the id of a
billing price, a UUID. `email` is the buyer's address, which the app reads
from its own users table.

```ts app/pages/buy/index.ts
import { Request, Response, getAppUrl, redirect, session } from "@elements/app";
import * as billingStripe from "@elements/billing-stripe";

export default async function route(req: Request, res: Response) {
  const url = await billingStripe.checkout({
    userId: session.userId(),
    email: "ada@example.com",
    priceId: String(req.params.priceId),
    successUrl: `${getAppUrl()}/thanks`,
    cancelUrl: `${getAppUrl()}/`,
  });

  redirect(url);
}
```

Stripe adds `session_id` to `successUrl`. Stripe cannot post a webhook to a
development machine, so the route at `successUrl` calls `confirmCheckout`,
which records the subscription and the payment in billing. `/billing` is
billing's overview page.

```ts app/pages/thanks/index.ts
import { Request, Response, redirect } from "@elements/app";
import * as billingStripe from "@elements/billing-stripe";

export default async function route(req: Request, res: Response) {
  await billingStripe.confirmCheckout(String(req.query.session_id ?? ""));

  redirect("/billing");
}
```

The webhook has no session and checks Stripe's signature. An app whose
middleware sends signed-out requests to sign in lists
`/billing/stripe/webhook` with its public paths.

Stripe bills each renewal, and the webhook records the renewal's payment.
`confirmCheckout` records the first payment only. On a development machine,
which receives no webhook, `importNow` or `importHistory` records what
Stripe did after the checkout: renewals, cancellations and refunds.

### Menu

The package has no page, so it adds no menu entry.

### Hooks

The package connects to `@elements/billing` through four hooks of billing.
Add them to the hooks of the app's `billing.configure` call, and import
`billingStripe` in that file. A product or price saved on billing's
products page is then created or changed in Stripe, and the page links each
row to its page in the Stripe dashboard.

```ts setup/packages.ts
  onProductSaved: billingStripe.pushProduct,
  onPriceSaved: billingStripe.pushPrice,
  productUrl: billingStripe.productUrl,
  priceUrl: billingStripe.priceUrl,
```

Billing's `onPaid`, `onRefunded`, `onPayout`, `onPayoutChanged` and
`onPlanChanged` hooks report each Stripe payment, refund, payout and plan
change to the app, because every row this package writes goes through
billing.

`elements scaffold show saas` describes the saas scaffold, which uses this
package in `setup/packages.ts` and `app/shared/checkout.ts`.

## Exports

Every function has the `@server` build tag. Each returns a promise unless
its row says "Returns a value".

| Function | Result |
|---|---|
| `checkout(input)` | Starts a checkout of a billing price and returns the Stripe Checkout URL. |
| `confirmCheckout(sessionId)` | Reads a Checkout Session from Stripe. When the buyer finished it, records its subscription, and its payment when Stripe has made the charge's balance transaction, and returns true. Returns false and writes no row for a session that is not finished, an id Stripe does not know and text that is not a session id. |
| `portalUrl(userId, returnUrl)` | Creates a session of Stripe's billing portal for the user's Stripe customer and returns its URL, which opens the portal once. `returnUrl` is the full address of the portal's back link. Throws a `NoStripeCustomerError` for a user who never started a checkout. The package has no cancel function: the user cancels in the portal, and the portal settings of the Stripe account decide whether the subscription ends at once or at the end of the paid period. |
| `isConfigured()` | Whether a `secretKey` was passed to `configure`. Returns a value. |
| `isTestMode()` | Whether the `secretKey` starts with `sk_test_` or `rk_test_`. Returns a value. |
| `pushProduct(product)`, `pushPrice(price)` | Billing's `onProductSaved` and `onPriceSaved` hooks. Each calls `productInStripe` or `priceInStripe` when a `secretKey` is set. |
| `productUrl(product)`, `priceUrl(price)` | Billing's `productUrl` and `priceUrl` hooks: the address of the row's page in the Stripe dashboard, in test mode for a test key, or null for a row with no Stripe id. Each returns a value. |
| `productInStripe(product)`, `priceInStripe(price)` | Creates a billing product or price in Stripe and saves the Stripe id on the billing row. For a row that has a Stripe id, updates the Stripe product's name, description, features and `active`, or the Stripe price's `active`. Returns the billing row. |
| `importHistory(options?)` | Reads the account's history from Stripe, from `options.since`, a `Date`, when given, and records it in billing. Returns `ImportCounts`: the number of `customers`, `products`, `prices`, `subscriptions`, `payments`, `refunds` and `payouts` it added, and `notReady`. |
| `importNow()` | The `@rpc` form of `importHistory()`. |
| `ImportStripeHistoryJob` | A job whose `run()` calls `importHistory()`. |
| `handleEvent(event)` | Writes the records of one verified Stripe event to billing. Returns false, and writes no row, for an event id it has seen before. |
| `receiveWebhook(payload, signature)` | Verifies the signature of a webhook body, then calls `handleEvent`. Returns false when the signature is not valid. |
| `verifySignature(payload, header, secret, now?)` | Whether a `Stripe-Signature` header signs the payload with the secret, within five minutes of `now`. Returns a value. |
| `signPayload(payload, secret, at?)` | The `Stripe-Signature` header Stripe would send for a payload, for tests. Returns a value. |
| `subscriptionStatusOf(word)`, `payoutStatusOf(word)`, `priceIntervalOf(word)`, `currencyOf(word)`, `refundProgressOf(word)` | Billing's member for Stripe's word. Each returns a value. |
| `StripeNotConfiguredError`, `NoStripeCustomerError`, `StripeNotReadyError`, `StripeError` | The error classes. `StripeNotReadyError` is thrown for a charge that succeeded and has no balance transaction yet, and for a refund that is `pending` or `requires_action`. `StripeError` is a request Stripe refused. |

| Template | Tag | Attributes |
|---|---|---|
| `@elements/billing-stripe/templates/stripe-import` | `<StripeImport>` | A button that calls `importNow()` and then lists what it added. `label`, `disabled` and `onImported`, a function called with the counts. All three are optional. |

```ts
interface CheckoutInput {
  userId: string;     // the signed-in user's id, a UUID
  email: string;
  name?: string;
  priceId: string;    // the id of a billing price, a UUID
  successUrl: string; // where Stripe sends the buyer after paying
  cancelUrl: string;  // where Stripe sends a buyer who goes back
  quantity?: number;  // 1 when left out
  trialDays?: number; // starts a subscription with a trial of that many days
}
```

`checkout`:

- Finds or adds the billing customer whose `userId` is the user's id. The
  customer's first checkout creates a Stripe customer and saves its id on
  the billing customer.
- A price with an `interval` starts a subscription, and a price without one
  is paid once. A price or product with no Stripe id is created in Stripe by
  its first checkout. A price or product whose `active` is false is refused
  with a `ValidationError`.
- When `successUrl` does not contain `{CHECKOUT_SESSION_ID}`, `checkout`
  adds `session_id={CHECKOUT_SESSION_ID}` to its query string, and Stripe
  replaces the braces with the session's id.
- The request that creates the Stripe customer has the `Idempotency-Key`
  header `billing-customer-<billing customer id>`. The request that creates
  the session has `billing-checkout-` and a SHA-256 hash of the request's
  values and of the count of subscriptions, payments and refunds billing has
  for the customer. Stripe keeps a key for 24 hours, so a second press of
  the checkout button gets the same session, and two checkouts started at
  the same moment create one Stripe customer.

`confirmCheckout` and the webhook write the same rows. An app can call both,
in either order and any number of times: the subscription and the payment
are recorded once and billing's `onPlanChanged` is called once. When the
session's charge has no balance transaction yet, `confirmCheckout` records
the subscription and no payment, and the webhook or the next `importHistory`
records the payment.

A save on billing's products page, with the four hooks passed:

| On the products page | Request to Stripe |
|---|---|
| Add a product | `POST /v1/products` with the name, description, features (`marketing_features`) and `active`. |
| Change a product | `POST /v1/products/<id>` with the same fields. An empty description or feature list clears the Stripe product's. |
| Add a price | `POST /v1/prices` with the amount in cents, the currency and the interval. A product with no Stripe id is created first. |
| Archive or restore a price | `POST /v1/prices/<id>` with `active`. |

The request is sent inside the `db.tx()` that writes the billing row, so
when Stripe refuses the request the billing row is not written. A request
that creates a product or a price has the `Idempotency-Key` header
`billing-product-<billing product id>` or `billing-price-<billing price id>`.
A product or price whose `vendor` is not `stripe` and not null is refused
with an error. A product or price made in the Stripe dashboard reaches
billing through `importHistory`.

`importHistory`:

- Reads customers, products, prices, subscriptions, charges, refunds and
  payouts, in that order, 100 to a request, and records the 100 objects of
  one answer before it sends the next request.
- Reads each charge with its balance transaction, so each payment has
  `grossCents` and `feeCents` before billing calls `onPaid`. Only a charge
  that succeeded becomes a payment, and only a payout whose status is `paid`
  becomes a payout. A payout billing has recorded gets the status Stripe has
  for it now.
- Counts in `notReady`, and does not record, a charge that succeeded with no
  balance transaction yet and a refund that is `pending` or
  `requires_action`. The next import reads them again.
- Records a refund in the currency of its payment. For a buyer who paid in a
  currency other than the account's, both amounts are those of Stripe's
  balance transactions, in the account's currency.
- Refuses, with an error that names the Stripe id, a Stripe price with no
  `unit_amount`, such as a tiered price, and a Stripe subscription that does
  not have exactly one item. The webhook refuses the same two.
- Writes a subscription's `status`, `start_date`, `trial_end`,
  `current_period_end`, `canceled_at`, `ended_at` and the quantity of its
  one item to billing's `status`, `startedAt`, `trialEndsAt`,
  `currentPeriodEndsAt`, `canceledAt`, `endedAt` and `quantity`, as the
  webhook does. A subscription billing has is written again on each import.
- Can run again at any time: a record billing has is not recorded again and
  calls no hook. It sends only `GET` requests, so a restricted key with read
  access to customers, products, prices, subscriptions, charges, balance
  transactions, invoices, refunds and payouts is enough. When Stripe answers
  429, it waits the seconds in the `Retry-After` header and sends the
  request again.

To run the import in a worker each day, add to `index.ts`:

```ts index.ts
import { ImportStripeHistoryJob } from "@elements/billing-stripe";

app.cron("every day at 3am", "stripe import", () => new ImportStripeHistoryJob().schedule());
```

## Hooks

| Hook | Type | What it does |
|---|---|---|
| `fetch` | `(url: string, request: StripeRequest) => Promise<StripeResponse>` | Sends each request to Stripe in place of the global `fetch`. The package's tests pass one that answers with recorded responses. An app passes none. |

## Configuration

`configure(opts?: Partial<StripeOptions>, hooks?: StripeHooks): void`

| Option | Type | Default | What it sets |
|---|---|---|---|
| `secretKey` | `string` | `""` | A Stripe secret key or restricted key, sent in the `Authorization` header of each request. It is never logged and never in an error message. |
| `webhookSecret` | `string` | `""` | The signing secret of the webhook endpoint, which starts with `whsec_`. |

- With no `secretKey`, `isConfigured()` returns false, `pushProduct` and
  `pushPrice` do nothing, and `checkout`, `confirmCheckout`, `portalUrl`,
  `importHistory` and `importNow` throw a `StripeNotConfiguredError`.
- A deployed app reads both values from the deploy machine's environment.
- Every request names Stripe API version `2024-06-20`.

## Webhooks

| Route | What it does |
|---|---|
| `POST /webhook`, under the path the app mounts the router at | Receives a Stripe event. It has no session and checks the `Stripe-Signature` header against `webhookSecret`: the HMAC-SHA256 of the timestamp, a dot and the request body, compared in constant time. A signature older than five minutes, or a body the secret did not sign, is answered with 400 and nothing is written. |

In the Stripe dashboard, add an endpoint at the app's address followed by
the mount path and `/webhook`, such as
`https://app.example.com/billing/stripe/webhook`, with the events below. The
dashboard then shows the endpoint's signing secret, the value of
`STRIPE_WEBHOOK_SECRET`.

| Event | What is written to billing |
|---|---|
| `checkout.session.completed` | The session's subscription, written to the billing customer who started the checkout, and the charge of its invoice or payment intent as a payment. |
| `invoice.paid` | The invoice's subscription, and its charge as a payment with the invoice's tax. |
| `charge.succeeded`, `charge.updated` | The charge as a payment, with its fee from the balance transaction. Stripe sends `charge.updated` when it has made the balance transaction of a charge that succeeded without one. |
| `charge.refunded` | Each refund of the charge. |
| `refund.updated`, `charge.refund.updated` | The refund the event names, when its status is `succeeded`. |
| `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` | The subscription with its status, period end, cancel time, start, trial end, quantity and end. A change a user makes in the billing portal arrives as one of these. A subscription canceled at the end of its period is written with `canceledAt` set and its status unchanged, so billing's `currentPlan` returns the plan until Stripe sends `customer.subscription.deleted`. |
| `payout.paid` | The payout. |
| `payout.failed`, `payout.canceled` | The new status of a payout billing has recorded, through billing's `changePayoutStatus`, which calls the app's `onPayoutChanged` hook. A payout billing has not recorded is not written. |

- The handler reads the object each event names from Stripe again before it
  writes the object.
- An event delivered twice is handled once, and a charge named by several
  events is recorded as one payment.
- The event is marked as handled in the same `db.tx()` as its rows. When the
  handler throws, the route answers 500, no row is written, and Stripe sends
  the event again, for up to three days.
- A charge with no balance transaction yet and a pending refund throw a
  `StripeNotReadyError`, so a later delivery records them. A refund that
  failed or was canceled is marked as handled and not recorded.

## Permissions

The package has no `authorize` hook. `importNow` calls billing's `authorize`
with `BillingAction.Import` first, and imports only when the app's hook
returns `true`.

## Enums

Billing stores no Stripe word. `src/words.ts` has one function for each kind
of object. A word that is not in the table throws an error that names the
word, and the row is not written.

| Function | Stripe's word | Billing's member |
|---|---|---|
| `subscriptionStatusOf` | `incomplete` | `SubscriptionStatus.Incomplete` |
| | `incomplete_expired`, `canceled` | `SubscriptionStatus.Canceled` |
| | `trialing` | `SubscriptionStatus.Trialing` |
| | `active` | `SubscriptionStatus.Active` |
| | `past_due` | `SubscriptionStatus.PastDue` |
| | `unpaid` | `SubscriptionStatus.Unpaid` |
| | `paused` | `SubscriptionStatus.Paused` |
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

`currencyOf` writes Stripe's `usd` as `USD`, the form billing stores.

## Tests

| File | What it checks |
|---|---|
| `src/test.ts` | Every Stripe request is answered from recorded response objects: signature verification, each webhook event, a duplicate event, `importHistory` over two pages of charges with one 429 answer, `checkout`, `confirmCheckout` before and after the webhook, `portalUrl`, each function with no `secretKey`, a product and a price created and updated in Stripe, and every word Stripe documents for each function of `src/words.ts`. |
| `src/retry.test.ts` | Its tests commit. An event about a charge with no balance transaction, or about a pending refund, is not marked as handled, and the same event delivered again records the payment or the refund. |
| `src/rpc.test.ts` | `importNow` asks billing's `authorize` hook with `BillingAction.Import`. |
