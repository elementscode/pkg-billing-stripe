import { Router } from "@elements/app";
import webhook from "./pages/webhook";

/**
 * The Stripe webhook. The app mounts it at the path it passed to configure:
 *
 *   app.route("/billing/stripe/*", billingStripe.router);
 *
 * @server
 */
export const router: Router = new Router();

router.route({
  method: "post",
  path: "/webhook",
  handler: webhook,
});
