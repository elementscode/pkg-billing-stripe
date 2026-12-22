import { Router } from "@elements/app";
import webhook from "./pages/webhook";

/**
 * The Stripe webhook, which is the package's only route. The package has no
 * HTML page. The app mounts the router at the path it passed to configure:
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
  handler: webhook,
});
