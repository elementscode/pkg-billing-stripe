import { ForbiddenError, session, test, equal, throwsAsync } from "@elements/app";
import { BillingAction, BillingHooks, BillingOptions, configure as setBillingHooks } from "@elements/billing";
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

/*
 * Sets billing up as an app does and signs a user in, because billing
 * refuses a request with no user before it asks a hook. A test starts with
 * nobody signed in.
 */
function configureBilling(opts?: BillingOptions, fns?: BillingHooks): void {
  session.login("019b0000-0000-7000-8000-0000000000a1");
  setBillingHooks(opts, fns);
}

test("importNow", () => {
  test("signed out it refuses with a hook that allows everything, the hook is not called and Stripe is not asked", async () => {
    let asked = 0;
    let requests = 0;

    setBillingHooks({}, {
      authorize: () => {
        asked += 1;

        return true;
      },
    });

    configure({ secretKey: "sk_test_x" }, {
      fetch: (url, request) => {
        requests += 1;

        return emptyStripe(url, request);
      },
    });

    let thrown: unknown = null;

    try {
      await importNow();
    } catch (error) {
      thrown = error;
    }

    equal(session.isLoggedIn(), false);
    equal(thrown instanceof ForbiddenError, true);
    equal(asked, 0);
    equal(requests, 0);
  });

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
