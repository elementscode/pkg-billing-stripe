import { authorize, BillingAction } from "@elements/billing";
import { importHistory } from "./import";
import { ImportCounts } from "./models";

/**
 * Reads the account's history from Stripe and records what billing does not
 * have yet. It is the `@rpc` form of `importHistory`, for a button on a page.
 * It calls billing's `authorize` first with `BillingAction.Import`, so the
 * `authorize` hook the app passed to billing decides who may import, and it
 * refuses when the app passed none.
 *
 * @rpc
 */
export async function importNow(): Promise<ImportCounts> {
  authorize(BillingAction.Import);

  return await importHistory();
}
