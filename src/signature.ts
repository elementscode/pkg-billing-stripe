// The "#crypto" import redirect does not resolve on the server yet (see the
// package system issues note of 2026-12-22, "#zlib"), so crypto is imported
// by its plain name. Every function here has the @server build tag. Change
// this back to "#crypto" when the redirect resolves.
import { createHmac, timingSafeEqual } from "#crypto";

/* Stripe signs an event when it sends it. One older than this is refused,
   so a captured request cannot be sent again later. */
const TOLERANCE_SECONDS = 5 * 60;

/**
 * The `Stripe-Signature` header for a payload, as Stripe makes it:
 * `t=<seconds>,v1=<hex>`, where the hex is the HMAC-SHA256 of
 * `<seconds>.<payload>` with the webhook secret.
 *
 * @server
 */
export function signPayload(payload: Buffer | string, secret: string, at: Date = new Date()): string {
  const seconds = Math.floor(at.getTime() / 1000);
  const digest = createHmac("sha256", secret).update(`${seconds}.`).update(payload).digest("hex");

  return `t=${seconds},v1=${digest}`;
}

/**
 * Whether a `Stripe-Signature` header is a signature of the payload with
 * the webhook secret, made within five minutes of `now`. The payload is the
 * request body as it was sent, from `req.bytes()`.
 *
 * @server
 */
export function verifySignature(
  payload: Buffer | string,
  header: string | undefined,
  secret: string,
  now: Date = new Date(),
): boolean {
  // With no webhook secret, or one of only spaces, nothing is computed or
  // compared: anyone can make the HMAC of an empty key.
  if (!header || typeof secret !== "string" || secret.trim() === "") {
    return false;
  }

  let seconds = "";
  const signatures: string[] = [];

  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();

    if (name === "t") {
      seconds = value;
    }

    if (name === "v1") {
      signatures.push(value);
    }
  }

  const sentAt = Number(seconds);

  if (seconds === "" || !Number.isFinite(sentAt)) {
    return false;
  }

  if (Math.abs(now.getTime() / 1000 - sentAt) > TOLERANCE_SECONDS) {
    return false;
  }

  const expected = createHmac("sha256", secret).update(`${seconds}.`).update(payload).digest();

  // timingSafeEqual takes the same time whatever the bytes are, so the time
  // an answer takes says nothing about how much of a guess was right.
  return signatures.some((signature) => {
    const given = Buffer.from(signature, "hex");

    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
