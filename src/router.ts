import { Router } from "@elements/app";
import { webhookRoute } from "./webhook";

/**
 * The Stripe webhook, which is the package's only route. The package has no
 * HTML page. The app mounts the router at a path of its own:
 *
 *   import { router as billingStripeRouter } from "@elements/billing-stripe/router";
 *
 *   app.route("/billing/stripe/*", billingStripeRouter);
 *
 * @server
 */
export const router: Router = new Router();

router.route({
  method: "post",
  path: "/webhook",
  handler: webhookRoute,
});
