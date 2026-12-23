import { PayoutStatus, PriceInterval, SubscriptionStatus } from "@elements/billing";
import { RefundProgress } from "./models";

/**
 * Billing has its own enums. Each function here takes the word Stripe uses
 * for one kind of object and returns billing's member for it. A word Stripe
 * does not document throws, so a status this package does not know is never
 * stored as some other status.
 */

/**
 * Billing's status for the status of a Stripe subscription. Stripe documents
 * eight words. incomplete_expired is a subscription whose first payment never
 * went through and which Stripe closed, so it is canceled.
 */
export function subscriptionStatusOf(word: string): SubscriptionStatus {
  switch (word) {
    case "incomplete":
      return SubscriptionStatus.Incomplete;

    case "incomplete_expired":
      return SubscriptionStatus.Canceled;

    case "trialing":
      return SubscriptionStatus.Trialing;

    case "active":
      return SubscriptionStatus.Active;

    case "past_due":
      return SubscriptionStatus.PastDue;

    case "unpaid":
      return SubscriptionStatus.Unpaid;

    case "paused":
      return SubscriptionStatus.Paused;

    case "canceled":
      return SubscriptionStatus.Canceled;

    default:
      throw new Error(`@elements/billing-stripe: Stripe gave a subscription the status "${word}", which this package does not know.`);
  }
}

/** Billing's status for the status of a Stripe payout. Stripe documents five words. */
export function payoutStatusOf(word: string): PayoutStatus {
  switch (word) {
    case "pending":
      return PayoutStatus.Pending;

    case "in_transit":
      return PayoutStatus.InTransit;

    case "paid":
      return PayoutStatus.Paid;

    case "canceled":
      return PayoutStatus.Canceled;

    case "failed":
      return PayoutStatus.Failed;

    default:
      throw new Error(`@elements/billing-stripe: Stripe gave a payout the status "${word}", which this package does not know.`);
  }
}

/**
 * How far a refund has got, from the status of a Stripe refund. Stripe
 * documents five words. A refund in a list has no status on some older
 * objects, and Stripe lists such a refund only after it succeeded.
 */
export function refundProgressOf(word: string | null): RefundProgress {
  switch (word) {
    case null:
    case "succeeded":
      return RefundProgress.Succeeded;

    case "pending":
    case "requires_action":
      return RefundProgress.Waiting;

    case "failed":
    case "canceled":
      return RefundProgress.Failed;

    default:
      throw new Error(`@elements/billing-stripe: Stripe gave a refund the status "${word}", which this package does not know.`);
  }
}

/**
 * Billing's interval for the interval of a Stripe price. Stripe documents
 * four words. Billing has month and year. A price charged by the day or the
 * week has no interval in billing, so it adds nothing to recurring revenue.
 */
export function priceIntervalOf(word: string): PriceInterval | null {
  switch (word) {
    case "month":
      return PriceInterval.Month;

    case "year":
      return PriceInterval.Year;

    case "day":
    case "week":
      return null;

    default:
      throw new Error(`@elements/billing-stripe: Stripe gave a price the interval "${word}", which this package does not know.`);
  }
}

/** Billing writes a currency as its ISO 4217 code in capitals. Stripe writes "usd". */
export function currencyOf(word: string): string {
  return word.toUpperCase();
}
