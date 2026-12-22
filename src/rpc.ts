import { authorize } from "@elements/billing";
import { importHistory } from "./import";
import { ImportCounts } from "./models";

/**
 * Reads the account's history from Stripe and records what billing does not
 * have yet. It is the `@rpc` form of `importHistory`, for a button on a page.
 * It calls billing's `authorize` first, so the app's one access rule for
 * billing covers it, and it refuses when the app passed none.
 *
 * @rpc
 */
export async function importNow(): Promise<ImportCounts> {
  authorize();

  return await importHistory();
}
