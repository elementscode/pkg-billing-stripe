# @elements/billing-stripe

Stripe for `@elements/billing`. The package creates Stripe Checkout Sessions
and billing portal sessions, creates billing's products and prices in Stripe,
receives Stripe's webhook events and imports an account's history. It stores
every row through the functions `@elements/billing` exports, with `stripe` as
the `vendor` of each.

Install [Elements](https://elements.dev), then add this package to your app:

```bash Terminal
elements install @elements/billing-stripe
```

Or tell your agent to add `@elements/billing-stripe` to your app.

Install this when you have Stripe keys. Until then, billing's test checkout
takes the payment.

## Integration

### Install

```bash Terminal
elements install @elements/billing-stripe
```

The command also installs `@elements/billing`, a peer dependency. Set
billing up first, from Integration in its README.

### Config Keys

```jsoc config.jsoc
billingStripe: {
  secretKey: env("STRIPE_SECRET_KEY", ""),
  webhookSecret: env("STRIPE_WEBHOOK_SECRET", ""),
},
```

The package needs a Stripe test key, which starts with `sk_test_`, in
`config/env/development.env` as `STRIPE_SECRET_KEY`. `webhookSecret` is
needed on a machine Stripe can post to: see Webhooks.

### Setup

```ts setup/packages.ts
import config from "#config";
import * as billingStripe from "@elements/billing-stripe";

billingStripe.configure(config.billingStripe);
```

### Routes

The package has one router, for Stripe's webhook, and the app writes the two
routes that sell a price.

```ts index.ts
import { router as billingStripeRouter } from "@elements/billing-stripe/router";
import buy from "#app/pages/buy";
import thanks from "#app/pages/thanks";

app.route("/billing/stripe/*", billingStripeRouter);
app.route("/buy/:priceId", buy);
app.route("/thanks", thanks);
```

`priceId` is the id of a billing price. `email` is the buyer's address,
which the app reads from its own users table.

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
which records the subscription and the first payment in billing.

```ts app/pages/thanks/index.ts
import { Request, Response, redirect } from "@elements/app";
import * as billingStripe from "@elements/billing-stripe";

export default async function route(req: Request, res: Response) {
  await billingStripe.confirmCheckout(String(req.query.session_id ?? ""));

  redirect("/billing");
}
```

The webhook has no session. An app whose middleware sends signed-out
requests to sign in lists `/billing/stripe/webhook` with its public paths.

Stripe bills each renewal, and the webhook records the renewal's payment.
On a development machine, which receives no webhook, `importNow` or
`importHistory` records what Stripe did after the checkout: renewals,
cancellations and refunds.

### Menu

The menu entries are the pages of `@elements/billing`.

### Hooks

The package connects through four hooks of
`billing.configure`, so that a product or price saved on billing's products
page is created or changed in Stripe:

```ts setup/packages.ts
  onProductSaved: billingStripe.pushProduct,
  onPriceSaved: billingStripe.pushPrice,
  productUrl: billingStripe.productUrl,
  priceUrl: billingStripe.priceUrl,
```

Two more hooks of `billing.configure` send billing's customer pages to
Stripe. `checkout` sends the subscribe page to Stripe Checkout, and
`manageUrl` gives the subscription page the billing portal. `checkout` is
passed only with a Stripe key, so an app with no key keeps billing's test
checkout. `getAppUrl` is imported from `@elements/app`, and the three
addresses are routes of the app.

```ts setup/packages.ts
  checkout: !billingStripe.isConfigured() ? undefined : (request) => billingStripe.checkout({
    ...request,
    email: request.email ?? "",
    successUrl: `${getAppUrl()}/thanks`,
    cancelUrl: `${getAppUrl()}/plans`,
  }),
  manageUrl: (userId) => billingStripe.portalUrl(userId, `${getAppUrl()}/subscription`),
```

Every row the package writes goes through billing, so billing's `onPaid`,
`onRefunded`, `onPayout`, `onPayoutChanged` and `onPlanChanged` hooks report
each Stripe payment, refund, payout and plan change to the app.
`elements scaffold show saas` describes an app with
`@elements/billing-stripe`.

## Exports

Every function has the `@server` build tag. Each returns a promise unless
its row says "Returns a value".

| Function | Result |
|---|---|
| `checkout(input)` | Starts a checkout of a billing price and returns the Stripe Checkout URL. |
| `confirmCheckout(sessionId)` | Reads a Checkout Session from Stripe. When the buyer finished it, records its subscription and its payment, and returns true. Returns false and writes no row for a session that is not finished or an id Stripe does not know. |
| `portalUrl(userId, returnUrl)` | Creates a session of Stripe's billing portal for the user's Stripe customer and returns its URL, which opens the portal once. `returnUrl` is the full address of the portal's back link. Throws a `NoStripeCustomerError` for a user who never started a checkout. The package has no cancel function: the user cancels in the portal, and the portal settings of the Stripe account decide whether the subscription ends at once or at the end of the paid period. |
| `isConfigured()` | Whether a `secretKey` was passed to `configure`. Returns a value. |
| `isTestMode()` | Whether the `secretKey` starts with `sk_test_` or `rk_test_`. Returns a value. |
| `pushProduct(product)`, `pushPrice(price)` | Billing's `onProductSaved` and `onPriceSaved` hooks. Each calls `productInStripe` or `priceInStripe` when a `secretKey` is set. |
| `productUrl(product)`, `priceUrl(price)` | Billing's `productUrl` and `priceUrl` hooks: the address of the row's page in the Stripe dashboard, or null for a row with no Stripe id. Each returns a value. |
| `productInStripe(product)`, `priceInStripe(price)` | Creates a billing product or price in Stripe and saves the Stripe id on the billing row. For a row that has a Stripe id, updates the Stripe product's name, description, features and `active`, or the Stripe price's `active`. Returns the billing row. |
| `importHistory(options?)` | Reads the account's history from Stripe, from `options.since`, a `Date`, when given, and records it in billing. Returns `ImportCounts`: the number of `customers`, `products`, `prices`, `subscriptions`, `payments`, `refunds` and `payouts` it added, and `notReady`. |
| `importNow()` | The `@rpc` form of `importHistory()`. |
| `ImportStripeHistoryJob` | A job whose `run()` calls `importHistory()`. |
| `handleEvent(event)` | Writes the records of one verified Stripe event to billing. Returns false, and writes no row, for an event id it has seen before. |
| `receiveWebhook(payload, signature)` | Verifies the signature of a webhook body, then calls `handleEvent`. Returns false when the signature is not valid. |
| `verifySignature(payload, header, secret, now?)` | Whether a `Stripe-Signature` header signs the payload with the secret, within five minutes of `now`. Returns a value. |
| `signPayload(payload, secret, at?)` | The `Stripe-Signature` header Stripe would send for a payload, for tests. Returns a value. |
| `subscriptionStatusOf(word)`, `payoutStatusOf(word)`, `priceIntervalOf(word)`, `currencyOf(word)`, `refundProgressOf(word)` | Billing's member for Stripe's word. Each returns a value. |
| `StripeNotConfiguredError`, `NoStripeCustomerError`, `StripeNotReadyError`, `StripeError` | The error classes. `StripeNotReadyError` is thrown for a charge that succeeded and has no balance transaction yet, and for a refund that is `pending` or `requires_action`. `StripeError` is a request Stripe refused, with Stripe's `status` and message. A request Stripe answers with 429 is sent again 2 times at most, each after the seconds of the answer's `Retry-After` header, 30 at most, or with none after 250 to 500 milliseconds and then 500 to 1000. A 429 after that, or one with `Stripe-Should-Retry: false`, is a `StripeError` with `status` 429. |

`@elements/billing-stripe/templates/stripe-import` exports `<StripeImport>`,
a button that calls `importNow()` and then lists what it added. Its optional
attributes are `label`, `disabled` and `onImported`, a function called with
the counts.

`checkout` takes `{ userId, email, priceId, successUrl, cancelUrl, name?,
quantity?, trialDays? }`. `quantity` is 1 when left out, and `trialDays`
starts a subscription with a trial. The request of billing's `checkout`
hook has the `trialDays` of the billing product, so the hook above gives
Stripe the trial billing's pages show, and an app passes no number of its
own.

- It finds or adds the billing customer with that `userId`. The customer's
  first checkout creates a Stripe customer.
- A price with an `interval` starts a subscription, and a price without one
  is paid once. A price or product with no Stripe id is created in Stripe by
  its first checkout. A price or product whose `active` is false is refused
  with a `ValidationError`.
- When `successUrl` does not contain `{CHECKOUT_SESSION_ID}`, `checkout`
  adds `session_id={CHECKOUT_SESSION_ID}` to its query string.
- A second press of the checkout button gets the same session, and two
  checkouts started at the same moment create one Stripe customer.

`confirmCheckout` and the webhook write the same rows. An app can call both,
in either order and any number of times: the subscription and the payment
are recorded once and billing's `onPlanChanged` is called once. When the
session's charge has no balance transaction yet, `confirmCheckout` records
the subscription and no payment, and the webhook or the next `importHistory`
records the payment.

A save on billing's products page sends its request to Stripe inside the
`db.tx()` that writes the billing row, so when Stripe refuses the request
the billing row is not written. A product or price whose `vendor` is not
`stripe` and not null is refused with an error. A product or price made in
the Stripe dashboard reaches billing through `importHistory`.

`importHistory`:

- Records only a charge that succeeded and a payout whose status is `paid`.
  A payout billing has recorded gets the status Stripe has for it now, and a
  subscription billing has is written again.
- Counts in `notReady`, and does not record, a charge with no balance
  transaction yet and a refund that is `pending` or `requires_action`. The
  next import reads them again.
- Refuses, with an error that names the Stripe id, a Stripe price with no
  `unit_amount`, such as a tiered price, and a Stripe subscription that does
  not have exactly one item. The webhook refuses the same two.
- Can run again at any time: a record billing has is not recorded again and
  calls no hook. It sends only `GET` requests, so a restricted key with read
  access to customers, products, prices, subscriptions, charges, balance
  transactions, invoices, refunds and payouts is enough.

To run the import in a worker each day:

```ts index.ts
import { ImportStripeHistoryJob } from "@elements/billing-stripe";

app.cron("every day at 3am", "stripe import", () => new ImportStripeHistoryJob().schedule());
```

## Hooks

`configure` takes one hook, `fetch`, which the package's tests pass to
answer each Stripe request with a recorded response. An app passes none.

## Configuration

`configure(opts?: Partial<StripeOptions>, hooks?: StripeHooks): void`

| Option | Type | Default | What it sets |
|---|---|---|---|
| `secretKey` | `string` | `""` | A Stripe secret key or restricted key. It is never logged and never in an error message. |
| `webhookSecret` | `string` | `""` | The signing secret of the webhook endpoint, which starts with `whsec_`. |

With no `secretKey`, `isConfigured()` returns false, `pushProduct` and
`pushPrice` do nothing, and `checkout`, `confirmCheckout`, `portalUrl`,
`importHistory` and `importNow` throw a `StripeNotConfiguredError`. Every
request names Stripe API version `2024-06-20`.

## Webhooks

The router answers `POST /webhook` under the path the app mounts it at. It
checks the `Stripe-Signature` header against `webhookSecret`, and answers
400 and writes nothing for a signature older than five minutes or a body the
secret did not sign.

In the Stripe dashboard, add an endpoint at the app's address followed by
the mount path and `/webhook`, such as
`https://app.example.com/billing/stripe/webhook`, with the events below. The
dashboard then shows the endpoint's signing secret, the value of
`STRIPE_WEBHOOK_SECRET`.

| Event | What is written to billing |
|---|---|
| `checkout.session.completed` | The session's subscription, written to the billing customer who started the checkout, and its charge as a payment. |
| `invoice.paid` | The invoice's subscription, and its charge as a payment with the invoice's tax. |
| `charge.succeeded`, `charge.updated` | The charge as a payment, with its fee from the balance transaction. |
| `charge.refunded` | Each refund of the charge. |
| `refund.updated`, `charge.refund.updated` | The refund the event names, when its status is `succeeded`. |
| `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` | The subscription with its status, period end, cancel time, start, trial end, quantity and end. A change a user makes in the billing portal arrives as one of these. A subscription canceled at the end of its period is written with `canceledAt` set and its status unchanged, so billing's `currentPlan` returns the plan until Stripe sends `customer.subscription.deleted`. |
| `payout.paid` | The payout. |
| `payout.failed`, `payout.canceled` | The new status of a payout billing has recorded, through billing's `changePayoutStatus`, which calls the app's `onPayoutChanged` hook. |

- An event delivered twice is recorded once, and a charge named by several
  events is recorded as one payment.
- When the route throws, it answers 500, no row is written, and Stripe
  sends the event again, for up to three days. A charge with no balance
  transaction yet and a pending refund throw a `StripeNotReadyError`, so a
  later delivery records them. A refund that failed or was canceled is not
  recorded.

## Permissions

The package has no `authorize` hook. `importNow` calls billing's `authorize`
with `BillingAction.Import` first.

## Enums

Billing stores no Stripe word. A word that is not in the table throws an
error that names the word, and the row is not written.

| Function | Stripe's word and billing's member |
|---|---|
| `subscriptionStatusOf` | The `SubscriptionStatus` of the same name, with `past_due` as `PastDue`. `incomplete_expired` is `Canceled`. |
| `payoutStatusOf` | The `PayoutStatus` of the same name, with `in_transit` as `InTransit`. |
| `priceIntervalOf` | `month` and `year` are `PriceInterval.Month` and `Year`. `day` and `week` are null: billing has no such interval, so the price adds nothing to recurring revenue. |
| `refundProgressOf` | `succeeded`, or no status, is `RefundProgress.Succeeded`. `pending` and `requires_action` are `Waiting`. `failed` and `canceled` are `Failed`. |
| `currencyOf` | `usd` is `USD`, the form billing stores. |

## Tests

`elements test` runs `src/test.ts`, `src/retry.test.ts`, `src/rpc.test.ts`
and `src/hooks.test.ts`. Every Stripe request in them is answered from recorded
response objects, so the tests send nothing to Stripe.
