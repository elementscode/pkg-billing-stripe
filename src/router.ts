import { Router } from "@elements/app";
import webhook from "./pages/webhook";

/**
 * The Stripe webhook. The app mounts it at the path it passed to configure,
 * before billing's own router when the path is under billing's, because
 * routes match in the order they are registered:
 *
 *   import { router as billingStripeRouter } from "@elements/billing-stripe/router";
 *
 *   app.route("/billing/stripe/*", billingStripeRouter);
 *   app.route("/billing/*", billingRouter);
 *
 * @server
 */
export const router: Router = new Router();

router.route({
  method: "post",
  path: "/webhook",
  handler: webhook,
});
