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

        return true;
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

        return true;
      },
    });
    configure({ secretKey: "sk_test_x" }, { fetch: emptyStripe });

    const counts = await importNow();

    equal(counts.payments, 0);
  });

  test("it imports when billing's authorize function returns true", async () => {
    configureBilling({}, { authorize: () => true });
    configure({ secretKey: "sk_test_x" }, { fetch: emptyStripe });

    const counts = await importNow();

    equal(counts.payments, 0);
  });

  test("it refuses, and Stripe is never called, when billing's authorize function refuses after a wait", async () => {
    let requests = 0;

    // A hook that reads the user's roles from the database answers late.
    configureBilling({}, {
      authorize: async () => {
        await Promise.resolve();

        throw new Error("refused after a wait");
      },
    });

    configure({ secretKey: "sk_test_x" }, {
      fetch: (url, request) => {
        requests += 1;

        return emptyStripe(url, request);
      },
    });

    let message = "";

    try {
      await importNow();
    } catch (error) {
      message = (error as Error).message;
    }

    equal(message, "refused after a wait");
    equal(requests, 0);
  });
});
