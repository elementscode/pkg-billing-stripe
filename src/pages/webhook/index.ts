import { Request, Response } from "@elements/app";
import { receiveWebhook } from "../../webhook";

/**
 * The route Stripe posts events to. It has no session, so the signature of
 * the body is checked instead, against the body as it was sent, which
 * `req.bytes()` returns. A handler that throws answers 500 and Stripe sends
 * the event again.
 */
export default async function route(req: Request, res: Response) {
  const signature = req.headers["stripe-signature"] as string | undefined;

  if (!(await receiveWebhook(req.bytes(), signature))) {
    res.status(400).send("invalid signature");

    return;
  }

  return "ok";
}
