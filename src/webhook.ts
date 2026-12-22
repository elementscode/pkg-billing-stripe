import { db } from "@elements/app";
import { recordEvent } from "@elements/billing";
import { stripeGet } from "./client";
import { stripeOptions } from "./configure";
import {
  StripeCheckoutSession,
  StripeEvent,
  StripeInvoice,
  StripePaymentIntent,
  StripePayout,
  StripeSubscription,
} from "./models";
import {
  VENDOR,
  saveChargeWithId,
  savePayout,
  saveRefundsOfCharge,
  saveSubscription,
} from "./records";
import { verifySignature } from "./signature";

/* The event names an object by id. The object is read from Stripe again,
   so what is written is its state now, in the API version this package
   reads, whatever version the event was sent in. */

async function onSubscription(id: string): Promise<void> {
  await saveSubscription(await stripeGet<StripeSubscription>(`/v1/subscriptions/${id}`));
}

async function onInvoice(id: string): Promise<void> {
  const invoice = await stripeGet<StripeInvoice>(`/v1/invoices/${id}`);

  if (invoice.subscription) {
    await onSubscription(invoice.subscription);
  }

  if (invoice.charge) {
    await saveChargeWithId(invoice.charge);
  }
}

async function onCheckoutSession(id: string): Promise<void> {
  const session = await stripeGet<StripeCheckoutSession>(`/v1/checkout/sessions/${id}`);

  if (session.subscription) {
    await onSubscription(session.subscription);
  }

  if (session.invoice) {
    await onInvoice(session.invoice);
  }

  if (session.payment_intent) {
    const intent = await stripeGet<StripePaymentIntent>(`/v1/payment_intents/${session.payment_intent}`);

    if (intent.latest_charge) {
      await saveChargeWithId(intent.latest_charge);
    }
  }
}

async function apply(event: StripeEvent): Promise<void> {
  const id = event.data.object.id;

  switch (event.type) {
    case "checkout.session.completed":
      await onCheckoutSession(id);
      break;

    case "invoice.paid":
      await onInvoice(id);
      break;

    case "charge.succeeded":
      await saveChargeWithId(id);
      break;

    case "charge.refunded":
      await saveRefundsOfCharge(id);
      break;

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      await onSubscription(id);
      break;

    case "payout.paid":
      await savePayout(await stripeGet<StripePayout>(`/v1/payouts/${id}`));
      break;
  }
}

/**
 * Handles one Stripe event whose signature was verified, and returns
 * whether it was handled now. An event handled before returns false and
 * changes nothing. The event is marked and its records are written in one
 * transaction, so an event whose handling throws is not marked, and Stripe
 * sends it again.
 *
 * @server
 */
export async function handleEvent(event: StripeEvent): Promise<boolean> {
  return await db.tx(async () => {
    if (!recordEvent(VENDOR, event.id, event.type)) {
      return false;
    }

    await apply(event);

    return true;
  });
}

/**
 * Takes the body of a webhook request as it was sent, with its
 * `Stripe-Signature` header. A body the webhook secret did not sign is
 * refused: nothing is read from it and false is returned. A signed body is
 * handled as an event and true is returned.
 *
 * @server
 */
export async function receiveWebhook(payload: Buffer, signature: string | undefined): Promise<boolean> {
  if (!verifySignature(payload, signature, stripeOptions().webhookSecret)) {
    return false;
  }

  await handleEvent(JSON.parse(payload.toString("utf8")) as StripeEvent);

  return true;
}
