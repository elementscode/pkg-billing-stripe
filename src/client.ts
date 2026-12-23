import { requireConfigured, stripeHooks, stripeOptions } from "./configure";
import { StripeList, StripeResponse } from "./models";

const API = "https://api.stripe.com";

/* Every request names this version, so Stripe answers with the shapes in
   models.ts whatever the account's default version is. */
const API_VERSION = "2024-06-20";

/** Query or form values. A list is sent as `name[]`, an object as `name[key]`. */
export type StripeParams = { [name: string]: StripeValue | undefined };

export type StripeValue = string | number | boolean | StripeValue[] | { [name: string]: StripeValue | undefined };

/** Stripe refused a request. The message is Stripe's own and holds no key. */
export class StripeError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(`Stripe answered ${status}: ${message}`);
    this.status = status;
  }
}

/**
 * Stripe has an object but has not finished it: a charge with no balance
 * transaction yet, or a refund that is still pending. The webhook lets the
 * error through, so the event is not marked as handled and Stripe sends it
 * again. The import counts the object and reads it again on its next run.
 */
export class StripeNotReadyError extends Error {
  constructor(what: string) {
    super(`@elements/billing-stripe: ${what}, so it is not recorded yet.`);
    this.name = "StripeNotReadyError";
  }
}

function addPairs(pairs: string[], name: string, value: StripeValue | undefined): void {
  if (value === undefined) {
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((each, index) => addPairs(pairs, `${name}[${index}]`, each));

    return;
  }

  if (typeof value === "object") {
    for (const key of Object.keys(value)) {
      addPairs(pairs, `${name}[${key}]`, value[key]);
    }

    return;
  }

  pairs.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
}

/** Params in the form encoding Stripe reads, for a query or a body. */
export function encodeParams(params: StripeParams): string {
  const pairs: string[] = [];

  for (const name of Object.keys(params)) {
    addPairs(pairs, name, params[name]);
  }

  return pairs.join("&");
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/* How long Stripe asked to wait before the next try, one second when it
   did not say. */
function retryAfter(response: StripeResponse): number {
  const seconds = Number(response.headers.get("retry-after"));

  if (Number.isFinite(seconds) && seconds >= 0 && response.headers.get("retry-after") !== null) {
    return seconds * 1000;
  }

  return 1000;
}

async function send(method: string, path: string, params: StripeParams, idempotencyKey?: string): Promise<unknown> {
  requireConfigured();

  const key = stripeOptions().secretKey;

  const encoded = encodeParams(params);
  const isGet = method === "GET";
  const url = isGet && encoded ? `${API}${path}?${encoded}` : `${API}${path}`;
  const run = stripeHooks().fetch ?? ((to, request) => fetch(to, request));

  const headers: Record<string, string> = {
    "Authorization": `Bearer ${key}`,
    "Stripe-Version": API_VERSION,
  };

  if (!isGet) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }

  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }

  // Stripe answers 429 when requests come too fast. The request is sent
  // again after the wait Stripe names, until it is answered.
  while (true) {
    const response = await run(url, { method, headers, body: isGet ? undefined : encoded });

    if (response.status === 429) {
      await wait(retryAfter(response));

      continue;
    }

    const body = await response.json() as { error?: { message?: string } };

    if (response.status >= 400) {
      throw new StripeError(response.status, body?.error?.message ?? "no message");
    }

    return body;
  }
}

/**
 * Reads one object from Stripe.
 *
 * @server
 */
export async function stripeGet<T>(path: string, params: StripeParams = {}): Promise<T> {
  return await send("GET", path, params) as T;
}

/**
 * Creates or changes an object in Stripe. A request that creates an object
 * passes an idempotency key, which Stripe keeps for 24 hours: a second
 * request with the same key and the same values is answered with the object
 * the first one made, so two requests make one object.
 *
 * @server
 */
export async function stripePost<T>(path: string, params: StripeParams = {}, idempotencyKey?: string): Promise<T> {
  return await send("POST", path, params, idempotencyKey) as T;
}

/**
 * Reads every object of a short list, such as the refunds of one charge,
 * page by page, and returns them oldest first. Stripe lists the newest first, 100 to a page, and the next page
 * starts after the last id of the one before.
 *
 * @server
 */
export async function stripeList<T extends { id: string }>(path: string, params: StripeParams = {}): Promise<T[]> {
  const all: T[] = [];
  let after: string | undefined;

  while (true) {
    const page = await stripeGet<StripeList<T>>(path, { limit: 100, ...params, starting_after: after });

    all.push(...page.data);

    if (!page.has_more || page.data.length === 0) {
      break;
    }

    after = page.data[page.data.length - 1].id;
  }

  return all.reverse();
}

/**
 * Calls `each` with every object of a list, one page at a time, and reads
 * the next page only after the page before is done, so only one page of 100
 * objects is in memory. The objects come in Stripe's order, the newest
 * first.
 *
 * @server
 */
export async function stripeEach<T extends { id: string }>(
  path: string,
  params: StripeParams,
  each: (object: T) => void | Promise<void>,
): Promise<void> {
  let after: string | undefined;

  while (true) {
    const page = await stripeGet<StripeList<T>>(path, { limit: 100, ...params, starting_after: after });

    for (const object of page.data) {
      await each(object);
    }

    if (!page.has_more || page.data.length === 0) {
      break;
    }

    after = page.data[page.data.length - 1].id;
  }
}
