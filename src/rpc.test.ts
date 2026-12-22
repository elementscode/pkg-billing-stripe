import { test, equal, throwsAsync } from "@elements/app";
import { BillingAction, configure as configureBilling } from "@elements/billing";
import { configure } from "./configure";
import { StripeRequest, StripeResponse } from "./models";
import { importNow } from "./rpc";

/* Stripe answers every list with no records. */
async function emptyStripe(url: string, request: StripeRequest): Promise<StripeResponse> {
  return {
    status: 200,
    headers: { get: () => null },
    json: async () => ({ object: "list", data: [], has_more: false }),
  };
}

test("importNow", () => {
  test("it refuses when the app passed billing no authorize function", async () => {
    configureBilling();
    configure({ secretKey: "sk_test_x" }, { fetch: emptyStripe });

    await throwsAsync(() => importNow());
  });

  test("it refuses when billing's authorize function refuses BillingAction.Import", async () => {
    configureBilling({}, {
      authorize: (action) => {
        if (action === BillingAction.Import) {
          throw new Error("not allowed");
        }
      },
    });
    configure({ secretKey: "sk_test_x" }, { fetch: emptyStripe });

    await throwsAsync(() => importNow());
  });

  test("it imports when billing's authorize function refuses only BillingAction.Read", async () => {
    configureBilling({}, {
      authorize: (action) => {
        if (action === BillingAction.Read) {
          throw new Error("not allowed");
        }
      },
    });
    configure({ secretKey: "sk_test_x" }, { fetch: emptyStripe });

    const counts = await importNow();

    equal(counts.payments, 0);
  });

  test("it imports when billing's authorize function allows it", async () => {
    configureBilling({}, { authorize: () => {} });
    configure({ secretKey: "sk_test_x" }, { fetch: emptyStripe });

    const counts = await importNow();

    equal(counts.payments, 0);
  });
});
