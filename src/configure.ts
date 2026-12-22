import { StripeRequest, StripeResponse } from "./models";

/**
 * Plain values from the app's config.jsoc, passed as `config.billingStripe`.
 */
export interface StripeOptions {
  /** The Stripe secret key, or a restricted key. It is never logged. */
  secretKey: string;

  /** The signing secret of the webhook endpoint, "whsec_...". */
  webhookSecret?: string;

  /** The path the app mounts `router` at. The webhook is `<path>/webhook`. */
  path?: string;

  /** The app's own URL, where a buyer returns after a checkout. */
  appUrl?: string;
}

/**
 * Functions the app passes. A plain verb is a function the app supplies.
 */
export interface StripeHooks {
  /**
   * Sends one request to Stripe, in place of the global `fetch`. A test
   * passes one that answers with recorded responses.
   */
  fetch?: (url: string, request: StripeRequest) => Promise<StripeResponse>;
}

const DEFAULTS: Required<StripeOptions> = {
  secretKey: "",
  webhookSecret: "",
  path: "/billing/stripe",
  appUrl: "",
};

let options: Required<StripeOptions> = DEFAULTS;

let hooks: StripeHooks = {};

/**
 * Sets the Stripe key, the webhook secret and the hooks. Call it in the
 * app's setup/packages.ts, which the web server, the job worker and tests all run.
 *
 * @server
 */
export function configure(opts?: Partial<StripeOptions>, fns?: StripeHooks): void {
  options = { ...DEFAULTS, ...opts };
  hooks = { ...fns };
}

/** @server */
export function stripeOptions(): Required<StripeOptions> {
  return options;
}

/** @server */
export function stripeHooks(): StripeHooks {
  return hooks;
}
