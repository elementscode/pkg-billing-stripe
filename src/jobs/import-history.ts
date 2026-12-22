import { Job } from "@elements/app";
import { importHistory } from "../import";

/**
 * Runs importHistory in a worker. An app schedules it once to load the
 * account's history, or from a cron to pick up anything a webhook missed:
 *
 *   app.cron("every day at 3am", "stripe import", () => new ImportStripeHistoryJob().schedule());
 */
export class ImportStripeHistoryJob extends Job {
  static maxAttempts = 3;
  static timeoutMs = 30 * 60 * 1000;

  async run() {
    await importHistory();
  }
}
