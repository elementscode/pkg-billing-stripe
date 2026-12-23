import { Request, Response, db } from "@elements/app";
import { recordEvent } from "@elements/billing";
import { stripeGet } from "./client";
import { stripeOptions } from "./configure";
import { StripeCheckoutSession, StripeEvent, StripePayout } from "./models";
import {
  VENDOR,
  saveChargeWithId,
  saveCheckoutSession,
  saveInvoiceWithId,
  savePayout,
  saveRefundWithId,
  saveRefundsOfCharge,
  saveSubscriptionWithId,
} from "./records";
import { verifySignature } from "./signature";

/* The event names an object by id. The object is read from Stripe again,
   so what is written is its state now, in the API version this package
   reads, whatever version the event was sent in. */

async function onCheckoutSession(id: string): Promise<void> {
  await saveCheckoutSession(await stripeGet<StripeCheckoutSession>(`/v1/checkout/sessions/${id}`));
}

async function apply(event: StripeEvent): Promise<void> {
  const id = event.data.object.id;

  switch (event.type) {
    case "checkout.session.completed":
      await onCheckoutSession(id);
      break;

    case "invoice.paid":
      await saveInvoiceWithId(id);
      break;

    // Stripe sends charge.updated when it has made the balance transaction
    // of a charge that succeeded without one.
    case "charge.succeeded":
    case "charge.updated":
      await saveChargeWithId(id);
      break;

    case "charge.refunded":
      await saveRefundsOfCharge(id);
      break;

    // Stripe sends these when a refund's status changes, such as a pending
    // refund that succeeded. The object of both events is the refund.
    case "refund.updated":
    case "charge.refund.updated":
      await saveRefundWithId(id);
      break;

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      await saveSubscriptionWithId(id);
      break;

    // Stripe sends payout.failed for a payout the bank refused, which can
    // be one it reported as paid some days before.
    case "payout.paid":
    case "payout.failed":
    case "payout.canceled":
      await savePayout(await stripeGet<StripePayout>(`/v1/payouts/${id}`));
      break;
  }
}

/**
 * Handles one Stripe event whose signature was verified, and returns
 * whether it was handled now. An event handled before returns false and
 * changes nothing. The event is marked and its records are written in one
 * transaction, so an event whose handling throws is not marked, and Stripe
 * sends it again. An event about a charge or a refund Stripe has not
 * finished throws a StripeNotReadyError for that reason: Stripe sends an
 * event again for up to three days, and the charge is read from Stripe
 * again each time.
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

/**
 * The route Stripe posts events to. It has no session, so the signature of
 * the body is checked instead, against the body as it was sent, which
 * `req.bytes()` returns. A handler that throws answers 500 and Stripe sends
 * the event again.
 *
 * @server
 */
export async function webhookRoute(req: Request, res: Response) {
  const signature = req.headers["stripe-signature"] as string | undefined;

  if (!(await receiveWebhook(req.bytes(), signature))) {
    res.status(400).send("invalid signature");

    return;
  }

  return "ok";
}
