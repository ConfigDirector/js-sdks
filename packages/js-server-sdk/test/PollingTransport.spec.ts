import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { PollingTransport } from "../src/PollingTransport";
import type { ConfigDirectorLogger, Transport } from "../src/types";
import { POLLING_URL, BASE_URL, createStubbedLogger, waitOnTheRealClock } from "./helpers";

const fullBundle = {
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "full" as const,
  configs: {},
  timestamp: "2024-01-01T00:00:00.000Z",
};

const deltaBundle = {
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "delta" as const,
  configs: {},
  timestamp: "2024-01-01T00:01:00.000Z",
};

const RANDOM_FRACTION_OF_THE_SHORTEST_WAIT = 0;

const createTransport = (pollingInterval = 60, logger: ConfigDirectorLogger = createStubbedLogger()) =>
  new PollingTransport({
    serverSdkKey: "sdk-key",
    baseUrl: new URL(BASE_URL),
    metaContext: { sdkName: "js-server-sdk", sdkVersion: "__VERSION__" },
    logger,
    pollingInterval,
  });

const answersInOrder = (answers: (() => Response | Promise<Response>)[]) => {
  const requests = { count: 0 };
  server.use(
    http.post(POLLING_URL, () => {
      const answer = answers[Math.min(requests.count, answers.length - 1)];
      requests.count++;
      return answer();
    }),
  );
  return requests;
};

const rejectedAnswer = () => HttpResponse.text("Unauthorized", { status: 401 });
const acceptedAnswer = () => HttpResponse.json(fullBundle);
const unavailableAnswer = () => HttpResponse.text("Service Unavailable", { status: 503 });

const heldAnswer = () => {
  let release: (answer: Response) => void = () => {};
  const answer = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { answer, release };
};

const server = setupServer();

describe("PollingTransport", () => {
  let transport: Transport;

  beforeAll(() => {
    server.listen({ onUnhandledRequest: "error" });
  });
  beforeEach(() => {
    server.resetHandlers();
    transport = createTransport();
  });
  afterAll(() => server.close());
  afterEach(() => {
    transport?.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("connect", () => {
    test("resolves after the initial fetch succeeds", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.json(fullBundle)));

      await expect(transport.connect(5000)).resolves.toBe(transport);
    });

    test("sends the correct request body including serverSdkKey and metaContext", async () => {
      let requestJson: any = undefined;
      server.use(
        http.post(POLLING_URL, async ({ request }) => {
          requestJson = await request.json();
          return HttpResponse.json(fullBundle);
        }),
      );

      await transport.connect(5000);

      expect(requestJson).toMatchObject(
        expect.objectContaining({
          serverSdkKey: "sdk-key",
          metaContext: expect.objectContaining({ sdkName: "js-server-sdk", sdkVersion: "__VERSION__" }),
        }),
      );
    });

    test("sends a UUID sessionId in the request body", async () => {
      let requestJson: any = undefined;
      server.use(
        http.post(POLLING_URL, async ({ request }) => {
          requestJson = await request.json();
          return HttpResponse.json(fullBundle);
        }),
      );

      await transport.connect(5000);

      expect(requestJson.sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });

    test("sends the same sessionId on every poll", async () => {
      const capturedSessionIds: string[] = [];
      server.use(
        http.post(POLLING_URL, async ({ request }) => {
          const requestJson: any = await request.json();
          capturedSessionIds.push(requestJson.sessionId);
          return HttpResponse.json(fullBundle);
        }),
      );

      vi.useFakeTimers();
      transport = createTransport(1);
      await transport.connect(5000);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(capturedSessionIds).toHaveLength(2);
      expect(capturedSessionIds[0]).toBeDefined();
      expect(capturedSessionIds[1]).toBe(capturedSessionIds[0]);
    });

    test("sends null lastUpdateTimestamp on the first request", async () => {
      let requestJson: any = undefined;
      server.use(
        http.post(POLLING_URL, async ({ request }) => {
          requestJson = await request.json();
          return HttpResponse.json(fullBundle);
        }),
      );

      await transport.connect(5000);

      expect(requestJson.lastUpdateTimestamp).toBeUndefined();
    });

    test("sends the timestamp from the previous response on subsequent requests", async () => {
      const requestBodies: any[] = [];
      server.use(
        http.post(POLLING_URL, async ({ request }) => {
          requestBodies.push(await request.json());
          if (requestBodies.length === 1) {
            return HttpResponse.json(fullBundle);
          }
          return HttpResponse.json(deltaBundle);
        }),
      );

      vi.useFakeTimers();
      transport = createTransport(1);
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(requestBodies).toHaveLength(2);
      expect(requestBodies[1].lastUpdateTimestamp).toBe(fullBundle.timestamp);
    });

    test("emits configBundleReceived with the full bundle on the initial fetch", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.json(fullBundle)));

      const received = new Promise<any>((resolve) => {
        transport.on("configBundleReceived", resolve);
      });

      await transport.connect(5000);
      expect(await received).toMatchObject(fullBundle);
    });

    test("emits configBundleReceived on each polling interval", async () => {
      const bundles = [fullBundle, deltaBundle];
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => HttpResponse.json(bundles[Math.min(callCount++, 1)])),
      );

      const received: any[] = [];
      transport.on("configBundleReceived", (b) => received.push(b));

      vi.useFakeTimers();
      transport = createTransport(1);
      transport.on("configBundleReceived", (b) => received.push(b));
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(received.length).toBeGreaterThanOrEqual(2);
    });

    test("does not emit configBundleReceived on a 204 (no change) response", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          if (callCount === 1) return HttpResponse.json(fullBundle);
          return new HttpResponse(null, { status: 204 });
        }),
      );

      const received: any[] = [];
      vi.useFakeTimers();
      transport = createTransport(1);
      transport.on("configBundleReceived", (b) => received.push(b));
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(received).toHaveLength(1);
    });

    test("rejects with a ConfigDirectorConnectionError on a 401 response", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.text("Unauthorized", { status: 401 })));

      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
    });

    test("rejects with a ConfigDirectorConnectionError on a 403 response", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.text("Forbidden", { status: 403 })));

      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 403");
    });

    test("keeps polling after a transient failure on connect", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          if (callCount === 1) return HttpResponse.text("Server error", { status: 500 });
          return HttpResponse.json(fullBundle);
        }),
      );

      const received: any[] = [];
      vi.useFakeTimers();
      transport = createTransport(1);
      transport.on("configBundleReceived", (b) => received.push(b));
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 500");

      await vi.advanceTimersByTimeAsync(1_000);

      expect(callCount).toBe(2);
      expect(received).toHaveLength(1);
    });

    test("keeps polling after a 429 response on connect", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          if (callCount === 1) return HttpResponse.text("Too Many Requests", { status: 429 });
          return HttpResponse.json(fullBundle);
        }),
      );

      const received: any[] = [];
      vi.useFakeTimers();
      transport = createTransport(1);
      transport.on("configBundleReceived", (b) => received.push(b));
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 429");

      await vi.advanceTimersByTimeAsync(1_000);

      expect(callCount).toBe(2);
      expect(received).toHaveLength(1);
      expect(transport.isConnected).toBe(true);
    });

    test("keeps polling after a network error on connect", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          if (callCount === 1) return HttpResponse.error();
          return HttpResponse.json(fullBundle);
        }),
      );

      const received: any[] = [];
      vi.useFakeTimers();
      transport = createTransport(1);
      transport.on("configBundleReceived", (b) => received.push(b));
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with error");

      await vi.advanceTimersByTimeAsync(1_000);

      expect(callCount).toBe(2);
      expect(received).toHaveLength(1);
    });

    test("keeps polling after a network error during a poll", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          if (callCount === 2) return HttpResponse.error();
          return HttpResponse.json(fullBundle);
        }),
      );

      const received: any[] = [];
      vi.useFakeTimers();
      transport = createTransport(1);
      transport.on("configBundleReceived", (b) => received.push(b));
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(callCount).toBe(3);
      expect(received).toHaveLength(2);
    });

    test("resets the polling interval when connect is called again", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.json(fullBundle)));

      const received: any[] = [];
      transport.on("configBundleReceived", (b) => received.push(b));

      await transport.connect(5000);
      await transport.connect(5000);

      expect(received).toHaveLength(2);
    });
  });

  describe("after a rejected poll", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
    });

    test("names the status, the server's answer and the next wait for a rejected connect", async () => {
      answersInOrder([rejectedAnswer]);
      transport = createTransport(1);

      await expect(transport.connect(5000)).rejects.toThrow(
        "Connection failed with status: 401 (Unauthorized). The client will try again in 30 seconds.",
      );
    });

    test("carries the status on the error of a rejected connect", async () => {
      answersInOrder([rejectedAnswer]);
      transport = createTransport(1);

      await expect(transport.connect(5000)).rejects.toMatchObject({ status: 401 });
    });

    test("sends no poll while the rejection wait lasts", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});

      await vi.advanceTimersByTimeAsync(29_999);

      expect(requests.count).toBe(1);
    });

    test("polls again when the rejection wait is over", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});

      await vi.advanceTimersByTimeAsync(30_000);

      expect(requests.count).toBe(2);
    });

    test("delivers the config bundle of the poll accepted after a rejection", async () => {
      answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      const receivedBundles: unknown[] = [];
      transport.on("configBundleReceived", (bundle) => receivedBundles.push(bundle));
      await transport.connect(5000).catch(() => {});

      await vi.advanceTimersByTimeAsync(30_000);

      expect(receivedBundles).toEqual([fullBundle]);
    });

    test("polls on its interval again once a poll is accepted", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});
      await vi.advanceTimersByTimeAsync(30_000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(requests.count).toBe(3);
    });

    test("waits its polling interval when that is longer than the rejection wait", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(60);
      await transport.connect(5000).catch(() => {});

      await vi.advanceTimersByTimeAsync(59_999);
      const requestsBeforeTheIntervalEnded = requests.count;
      await vi.advanceTimersByTimeAsync(1);

      expect(requestsBeforeTheIntervalEnded).toBe(1);
      expect(requests.count).toBe(2);
    });

    test("waits the second step of the rejection schedule after two rejections in a row", async () => {
      const requests = answersInOrder([rejectedAnswer, rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});
      await vi.advanceTimersByTimeAsync(30_000);

      await vi.advanceTimersByTimeAsync(59_999);
      const requestsBeforeTheSecondWaitEnded = requests.count;
      await vi.advanceTimersByTimeAsync(1);

      expect(requestsBeforeTheSecondWaitEnded).toBe(2);
      expect(requests.count).toBe(3);
    });

    test("starts the rejection schedule over after an accepted poll", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer, rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.advanceTimersByTimeAsync(29_999);
      const requestsBeforeTheFirstStepEnded = requests.count;
      await vi.advanceTimersByTimeAsync(1);

      expect(requestsBeforeTheFirstStepEnded).toBe(3);
      expect(requests.count).toBe(4);
    });

    test("keeps the count of rejections in a row across a failure that is not a rejection", async () => {
      const requests = answersInOrder([rejectedAnswer, unavailableAnswer, rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.advanceTimersByTimeAsync(59_999);
      const requestsBeforeTheSecondStepEnded = requests.count;
      await vi.advanceTimersByTimeAsync(1);

      expect(requestsBeforeTheSecondStepEnded).toBe(3);
      expect(requests.count).toBe(4);
    });

    test("polls on its interval after a failure that is not a rejection", async () => {
      const requests = answersInOrder([rejectedAnswer, unavailableAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});
      await vi.advanceTimersByTimeAsync(30_000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(requests.count).toBe(3);
    });

    test("sends no poll after it is closed during the rejection wait", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});

      transport.close();
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(requests.count).toBe(1);
    });

    test("sends no poll after it is closed while its rejected connect is in flight", async () => {
      const connectAnswer = heldAnswer();
      const requests = answersInOrder([() => connectAnswer.answer, acceptedAnswer]);
      transport = createTransport(1);
      const connecting = transport.connect(5000).catch(() => {});
      await waitOnTheRealClock(() => expect(requests.count).toBe(1));

      transport.close();
      connectAnswer.release(rejectedAnswer());
      await connecting;
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(requests.count).toBe(1);
    });

    test("emits no connectionError when a poll that a newer connect replaced is rejected", async () => {
      const replacedPollAnswer = heldAnswer();
      const requests = answersInOrder([acceptedAnswer, () => replacedPollAnswer.answer, acceptedAnswer]);
      const logger = createStubbedLogger();
      const loggedErrors = vi.spyOn(logger, "error");
      transport = createTransport(1, logger);
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));
      await transport.connect(5000);
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() => expect(requests.count).toBe(2));
      await transport.connect(5000);

      replacedPollAnswer.release(rejectedAnswer());
      await waitOnTheRealClock(() => expect(loggedErrors).toHaveBeenCalledTimes(1));

      expect(errors).toEqual([]);
    });

    test("logs an error when a poll is rejected after an accepted connect", async () => {
      answersInOrder([acceptedAnswer, rejectedAnswer]);
      const logger = createStubbedLogger();
      const loggedErrors = vi.spyOn(logger, "error");
      transport = createTransport(1, logger);
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(loggedErrors.mock.calls.map(([line, error]) => [line, (error as Error).message])).toEqual([
        [
          "[PollingTransport] Error during polling:",
          "Connection failed with status: 401 (Unauthorized). The client will try again in 30 seconds.",
        ],
      ]);
    });

    test("treats a fetch that is not allowed as a rejected connect", async () => {
      const fetchNotAllowed = new Error("Permission denied");
      fetchNotAllowed.name = "NotAllowedError";
      vi.spyOn(globalThis, "fetch").mockRejectedValue(fetchNotAllowed);
      transport = createTransport(1);

      await expect(transport.connect(5000)).rejects.toThrow(
        "Connection failed with error: NotAllowedError: Permission denied. The client will try again in 30 seconds.",
      );
    });

    test("emits connectionError for a rejected connect", async () => {
      answersInOrder([rejectedAnswer]);
      transport = createTransport(1);
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));

      await transport.connect(5000).catch(() => {});

      expect(errors.map((error) => error.message)).toEqual([
        "Connection failed with status: 401 (Unauthorized). The client will try again in 30 seconds.",
      ]);
    });

    test("emits connectionError when a poll is rejected after an accepted connect", async () => {
      answersInOrder([acceptedAnswer, rejectedAnswer]);
      transport = createTransport(1);
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(errors.map((error) => error.message)).toEqual([
        "Connection failed with status: 401 (Unauthorized). The client will try again in 30 seconds.",
      ]);
    });

    test("emits no connectionError for a later rejection of the run", async () => {
      answersInOrder([rejectedAnswer, rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));
      await transport.connect(5000).catch(() => {});

      await vi.advanceTimersByTimeAsync(30_000);

      expect(errors).toHaveLength(1);
    });

    test("logs one warning naming the next wait for a later rejection of the run", async () => {
      answersInOrder([rejectedAnswer, rejectedAnswer, acceptedAnswer]);
      const logger = createStubbedLogger();
      const warn = vi.spyOn(logger, "warn");
      transport = createTransport(1, logger);
      await transport.connect(5000).catch(() => {});

      await vi.advanceTimersByTimeAsync(30_000);

      expect(warn.mock.calls).toEqual([
        [
          "[PollingTransport] Connection failed with status: 401 (Unauthorized) again. The client will try again in 1 minute.",
        ],
      ]);
    });

    test("logs no error for a later rejection of the run", async () => {
      answersInOrder([rejectedAnswer, rejectedAnswer, acceptedAnswer]);
      const logger = createStubbedLogger();
      const error = vi.spyOn(logger, "error");
      transport = createTransport(1, logger);
      await transport.connect(5000).catch(() => {});

      await vi.advanceTimersByTimeAsync(30_000);

      expect(error).not.toHaveBeenCalled();
    });

    test("emits connectionError again for a rejection after an accepted poll", async () => {
      answersInOrder([rejectedAnswer, acceptedAnswer, rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));
      await transport.connect(5000).catch(() => {});
      await vi.advanceTimersByTimeAsync(30_000);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(errors).toHaveLength(2);
    });

    test("polls at once when connect is called during the rejection wait", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      await transport.connect(5000).catch(() => {});

      await transport.connect(5000);

      expect(requests.count).toBe(2);
    });

    test("reports a connect rejected during the rejection wait in full", async () => {
      answersInOrder([rejectedAnswer, rejectedAnswer, acceptedAnswer]);
      transport = createTransport(1);
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));
      await transport.connect(5000).catch(() => {});

      await expect(transport.connect(5000)).rejects.toThrow(
        "Connection failed with status: 401 (Unauthorized). The client will try again in 1 minute.",
      );
      expect(errors).toHaveLength(2);
    });

    test("leaves one scheduled poll after connect is called during the rejection wait", async () => {
      const requests = answersInOrder([rejectedAnswer, acceptedAnswer]);
      transport = createTransport(60);
      await transport.connect(5000).catch(() => {});
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(requests.count).toBe(3);
    });
  });

  describe("isConnected", () => {
    test("returns false before connect is called", () => {
      expect(transport.isConnected).toBe(false);
    });

    test("returns true after a successful connect", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.json(fullBundle)));

      await transport.connect(5000);

      expect(transport.isConnected).toBe(true);
    });

    test("returns false after close is called", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.json(fullBundle)));

      await transport.connect(5000);
      transport.close();

      expect(transport.isConnected).toBe(false);
    });
  });

  describe("on / off", () => {
    test("does not call a handler after off is called with that handler", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.json(fullBundle)));

      const calls: number[] = [];
      const handler = () => calls.push(1);

      transport.on("configBundleReceived", handler);
      transport.off("configBundleReceived", handler);
      await transport.connect(5000);

      expect(calls).toHaveLength(0);
    });

    test("removes all listeners for an event when off is called without a handler", async () => {
      server.use(http.post(POLLING_URL, () => HttpResponse.json(fullBundle)));

      const calls: number[] = [];
      transport.on("configBundleReceived", () => calls.push(1));
      transport.on("configBundleReceived", () => calls.push(2));
      transport.off("configBundleReceived");
      await transport.connect(5000);

      expect(calls).toHaveLength(0);
    });
  });

  describe("dispose", () => {
    test("stops polling and clears all listeners on dispose", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          return HttpResponse.json(fullBundle);
        }),
      );

      const calls: number[] = [];
      vi.useFakeTimers();
      transport = createTransport(1);
      transport.on("configBundleReceived", () => calls.push(1));
      await transport.connect(5000);

      transport.dispose();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(callCount).toBe(1);
      expect(calls).toHaveLength(1);
    });
  });

  describe("close", () => {
    test("stops the polling interval", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          return HttpResponse.json(fullBundle);
        }),
      );

      vi.useFakeTimers();
      transport = createTransport(1);
      await transport.connect(5000);

      transport.close();
      await vi.advanceTimersByTimeAsync(3_000);

      expect(callCount).toBe(1);
    });
  });
});
