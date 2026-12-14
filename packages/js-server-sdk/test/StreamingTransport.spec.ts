import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { StreamingTransport } from "../src/StreamingTransport";
import type { Transport } from "../src/types";
import {
  sleep,
  SSE_URL,
  BASE_URL,
  HEARTBEAT_URL,
  createStubbedLogger,
  waitOnTheRealClock,
} from "./helpers";

const buildResponse = (stream: ReadableStream) => {
  return new Response(stream, {
    headers: {
      connection: "keep-alive",
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
  });
};

const message = (data: any) => {
  return new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
};

const createTransport = (logger = createStubbedLogger()) =>
  new StreamingTransport({
    serverSdkKey: "sdk-key",
    baseUrl: new URL(BASE_URL),
    metaContext: { sdkName: "js-server-sdk", sdkVersion: "__VERSION__" },
    logger,
  });

const fullBundle = {
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "full",
  configs: {},
};

const openStream = () =>
  buildResponse(
    new ReadableStream({
      start(controller) {
        controller.enqueue(message(fullBundle));
      },
    }),
  );

const streamThatCloses = () =>
  buildResponse(
    new ReadableStream({
      start(controller) {
        controller.enqueue(message(fullBundle));
        controller.close();
      },
    }),
  );

const RANDOM_FRACTION_OF_THE_SHORTEST_WAIT = 0;
const RANDOM_FRACTION_OF_THE_LONGEST_WAIT = 1 - Number.EPSILON;

const server = setupServer();

describe("StreamingTransport", () => {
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
    test("resolves when the connection is established", async () => {
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
            },
          });
          return buildResponse(stream);
        }),
      );

      await expect(transport.connect(5000)).resolves.toBe(transport);
    });

    test("sends the correct request body including serverSdkKey and metaContext", async () => {
      let requestJson: any = undefined;
      server.use(
        http.post(SSE_URL, async ({ request }) => {
          requestJson = await request.json();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
            },
          });
          return buildResponse(stream);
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
        http.post(SSE_URL, async ({ request }) => {
          requestJson = await request.json();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
            },
          });
          return buildResponse(stream);
        }),
      );

      await transport.connect(5000);

      expect(requestJson.sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });

    test("generates a new sessionId on each reconnect", async () => {
      const capturedSessionIds: string[] = [];
      server.use(
        http.post(SSE_URL, async ({ request }) => {
          const requestJson: any = await request.json();
          capturedSessionIds.push(requestJson.sessionId);
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {},
                }),
              );
              if (capturedSessionIds.length === 1) {
                controller.close();
              }
            },
          });
          return buildResponse(stream);
        }),
      );

      vi.useFakeTimers();
      await transport.connect(5000);
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(capturedSessionIds).toHaveLength(2));
      expect(capturedSessionIds[0]).not.toBe(capturedSessionIds[1]);
    });

    test("rejects with a ConfigDirectorConnectionError on a 401 response", async () => {
      server.use(http.post(SSE_URL, () => HttpResponse.text("Unauthorized", { status: 401 })));

      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
    });

    test("rejects with a ConfigDirectorConnectionError on a 403 response", async () => {
      server.use(http.post(SSE_URL, () => HttpResponse.text("Forbidden", { status: 403 })));

      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 403");
    });

    test("reconnects after a 429 response instead of failing", async () => {
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          if (callCount === 1) {
            return HttpResponse.text("Too Many Requests", { status: 429 });
          }
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {},
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));

      const connectPromise = transport.connect(5000);
      await vi.waitFor(() => expect(callCount).toBe(1));
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();

      await expect(connectPromise).resolves.toBe(transport);
      await vi.waitFor(() => expect(transport.isConnected).toBe(true));
      expect(callCount).toBe(2);
      expect(errors).toHaveLength(0);
    });

    test("includes the server response status in the error message", async () => {
      server.use(http.post(SSE_URL, () => HttpResponse.text("Invalid SDK key provided", { status: 401 })));

      await expect(transport.connect(5000)).rejects.toThrow(/Connection failed with status: 401/i);
    });

    test("resolves after timeout when connection is slow", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          await sleep(200);
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
            },
          });
          return buildResponse(stream);
        }),
      );

      const result = await transport.connect(50);
      expect(result).toBe(transport);
      expect(transport.isConnected).toBe(false);
    });

    test("emits connectionError when a reconnect attempt is rejected", async () => {
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          if (callCount === 1) {
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(
                  message({
                    environmentId: "10000000-0000-0000-0000-000000000000",
                    projectId: "20000000-0000-0000-0000-000000000000",
                    kind: "full",
                    configs: {},
                  }),
                );
                controller.close();
              },
            });
            return buildResponse(stream);
          }
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );

      const errors: Error[] = [];
      vi.useFakeTimers();
      transport.on("connectionError", (error: Error) => errors.push(error));
      await transport.connect(5000);

      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(errors[0].message).toMatch(/401/);
      expect(callCount).toBe(2);
    });

    test("clears the connect timeout once the connection is established", async () => {
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {},
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      vi.useFakeTimers();
      await transport.connect(5000);

      expect(vi.getTimerCount()).toBe(1);
      transport.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    test("keeps only the heartbeat and the next attempt scheduled when the connection is rejected", async () => {
      server.use(http.post(SSE_URL, () => HttpResponse.text("Unauthorized", { status: 401 })));

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow(/401/);

      expect(vi.getTimerCount()).toBe(2);
    });

    test("closes an existing connection before reconnecting", async () => {
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
            },
          });
          return buildResponse(stream);
        }),
      );

      await transport.connect(5000);
      const closeSpy = vi.spyOn(transport, "close");

      await transport.connect(5000);

      expect(closeSpy).toHaveBeenCalledOnce();
    });
  });

  describe("after a rejected connection", () => {
    test("connects on the retry once the rejection wait has passed", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return callCount === 1 ? HttpResponse.text("Unauthorized", { status: 401 }) : openStream();
        }),
      );
      const bundles: unknown[] = [];
      transport.on("configBundleReceived", (bundle) => bundles.push(bundle));

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();

      await waitOnTheRealClock(() => expect(bundles).toEqual([fullBundle]));
      expect(transport.isConnected).toBe(true);
      expect(callCount).toBe(2);
    });

    test("does not retry before the shortest wait of the first step", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(29_999);

      expect(callCount).toBe(1);
    });

    test("does not retry before the longest wait of the first step when the spread lands there", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_LONGEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(59_998);
      expect(callCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
    });

    test("waits the second step after a second rejection in a row", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));

      await vi.advanceTimersByTimeAsync(59_999);
      expect(callCount).toBe(2);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(() => expect(callCount).toBe(3));
    });

    test("names the status and the next wait in the error", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      server.use(http.post(SSE_URL, () => HttpResponse.text("Not found", { status: 404 })));

      const connection = transport.connect(5000);

      await expect(connection).rejects.toThrow(/404/);
      await expect(connection).rejects.toThrow(/30 seconds/);
    });

    test("emits connectionError once for a run of rejections", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
      await vi.advanceTimersByTimeAsync(60_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(3));
      await vi.advanceTimersByTimeAsync(1_000);

      expect(errors).toHaveLength(1);
    });

    test("logs one warning naming the status and the next wait for a later rejection of the run", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );
      const logger = createStubbedLogger();
      const warn = vi.spyOn(logger, "warn");
      transport = createTransport(logger);

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));

      await waitOnTheRealClock(() => expect(warn).toHaveBeenCalledTimes(1));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("401"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("1 minute"));
    });

    test("emits connectionError again for a rejection that follows a connection", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return callCount === 2 ? streamThatCloses() : HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(3));

      await waitOnTheRealClock(() => expect(errors).toHaveLength(2));
    });

    test("starts at the first step again for a rejection that follows a connection", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return callCount === 2 ? streamThatCloses() : HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(3));

      await vi.advanceTimersByTimeAsync(29_999);
      expect(callCount).toBe(3);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(() => expect(callCount).toBe(4));
    });

    test("sends a request at once when connect is called during the wait", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return callCount === 1 ? HttpResponse.text("Unauthorized", { status: 401 }) : openStream();
        }),
      );

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await transport.connect(5000);

      expect(callCount).toBe(2);
      expect(transport.isConnected).toBe(true);
    });

    test("reports in full a rejected connect that was called during the wait", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      server.use(http.post(SSE_URL, () => HttpResponse.text("Unauthorized", { status: 401 })));
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");

      expect(errors).toHaveLength(2);
    });

    test("counts a rejected connect called during the wait as the next rejection of the run", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(59_999);
      expect(callCount).toBe(2);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(() => expect(callCount).toBe(3));
    });

    test("sends no further request when it is closed from a connectionError handler", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );
      transport.on("connectionError", () => transport.close());

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await vi.advanceTimersByTimeAsync(60_000);

      expect(callCount).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    test("leaves no retry of the rejected connection behind when a connectionError handler connects again", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return callCount === 1 ? HttpResponse.text("Unauthorized", { status: 401 }) : openStream();
        }),
      );
      let connectionFromTheHandler: Promise<unknown> | undefined;
      transport.on("connectionError", () => {
        connectionFromTheHandler = transport.connect(5000);
      });

      vi.useFakeTimers();
      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await connectionFromTheHandler;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(callCount).toBe(2);
    });

    test("reports in full a rejected connect whose answer arrives after the connect timeout", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, async () => {
          callCount++;
          if (callCount === 2) {
            await sleep(200);
          }
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
      );
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));

      await expect(transport.connect(5000)).rejects.toThrow("Connection failed with status: 401");
      await transport.connect(50);
      expect(errors).toHaveLength(1);

      await vi.waitFor(() => expect(errors).toHaveLength(2));
      expect(errors[1]?.message).toMatch(/1 minute/);
    });
  });

  describe("after a failure that is not a rejection", () => {
    test("does not reconnect before the shortest wait of the first step", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unavailable", { status: 503 });
        }),
      );

      vi.useFakeTimers();
      void transport.connect(5000);
      await waitOnTheRealClock(() => expect(callCount).toBe(1));
      await vi.advanceTimersByTimeAsync(999);
      expect(callCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
    });

    test("does not reconnect before the longest wait of the first step when the spread lands there", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_LONGEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unavailable", { status: 503 });
        }),
      );

      vi.useFakeTimers();
      void transport.connect(5000);
      await waitOnTheRealClock(() => expect(callCount).toBe(1));
      await vi.advanceTimersByTimeAsync(1_998);
      expect(callCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
    });

    test("waits the second step after a second failure in a row", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unavailable", { status: 503 });
        }),
      );

      vi.useFakeTimers();
      void transport.connect(5000);
      await waitOnTheRealClock(() => expect(callCount).toBe(1));
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
      await vi.advanceTimersByTimeAsync(1_999);
      expect(callCount).toBe(2);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(() => expect(callCount).toBe(3));
    });

    test("emits no connectionError after a 503", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unavailable", { status: 503 });
        }),
      );
      const errors: Error[] = [];
      transport.on("connectionError", (error: Error) => errors.push(error));

      vi.useFakeTimers();
      void transport.connect(5000);
      await waitOnTheRealClock(() => expect(callCount).toBe(1));
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));

      expect(errors).toHaveLength(0);
    });
  });

  describe("heartbeat", () => {
    const useHeartbeatHandlers = (heartbeats: any[], sse: { json?: any }) => {
      server.use(
        http.post(SSE_URL, async ({ request }) => {
          sse.json = await request.json();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {},
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
        http.post(HEARTBEAT_URL, async ({ request }) => {
          heartbeats.push(await request.json());
          return new HttpResponse(null, { status: 204 });
        }),
      );
    };

    test("sends a heartbeat with the current sessionId every 90 seconds", async () => {
      const heartbeats: any[] = [];
      const sse: { json?: any } = {};
      useHeartbeatHandlers(heartbeats, sse);

      vi.useFakeTimers();
      await transport.connect(5000);
      await vi.advanceTimersByTimeAsync(90_000);
      await vi.advanceTimersByTimeAsync(90_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(heartbeats).toHaveLength(2));
      expect(heartbeats[0]).toMatchObject({ serverSdkKey: "sdk-key", sessionId: sse.json.sessionId });
      expect(heartbeats[1].sessionId).toBe(sse.json.sessionId);
    });

    test("does not send a heartbeat before 90 seconds have passed", async () => {
      const heartbeats: any[] = [];
      useHeartbeatHandlers(heartbeats, {});

      vi.useFakeTimers();
      await transport.connect(5000);
      await vi.advanceTimersByTimeAsync(89_000);
      vi.useRealTimers();

      await sleep(50);
      expect(heartbeats).toHaveLength(0);
    });

    test("stops sending heartbeats when disposed", async () => {
      const heartbeats: any[] = [];
      useHeartbeatHandlers(heartbeats, {});

      vi.useFakeTimers();
      await transport.connect(5000);
      transport.dispose();
      await vi.advanceTimersByTimeAsync(300_000);
      vi.useRealTimers();

      await sleep(50);
      expect(heartbeats).toHaveLength(0);
    });
  });

  describe("on / off", () => {
    test("emits configBundleReceived when a message is received", async () => {
      const bundle = { environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full" as const, configs: {} };
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message(bundle));
            },
          });
          return buildResponse(stream);
        }),
      );

      const received = new Promise<any>((resolve) => {
        transport.on("configBundleReceived", resolve);
      });

      await transport.connect(5000);
      expect(await received).toMatchObject(bundle);
    });

    test("emits multiple messages as they arrive", async () => {
      const bundle1 = { environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full" as const, configs: {} };
      const bundle2 = { environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "delta" as const, configs: {} };
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message(bundle1));
              setTimeout(() => controller.enqueue(message(bundle2)), 20);
            },
          });
          return buildResponse(stream);
        }),
      );

      const messages: any[] = [];
      transport.on("configBundleReceived", (b) => messages.push(b));

      await transport.connect(5000);
      await sleep(60);

      expect(messages).toHaveLength(2);
      expect(messages[0]).toMatchObject(bundle1);
      expect(messages[1]).toMatchObject(bundle2);
    });

    test("does not call a handler after off is called with that handler", async () => {
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
              setTimeout(
                () =>
                  controller.enqueue(
                    message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "delta", configs: {} }),
                  ),
                30,
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const calls: number[] = [];
      const handler = () => calls.push(1);

      transport.on("configBundleReceived", handler);
      await transport.connect(5000);
      await sleep(10); // Wait for initial event

      transport.off("configBundleReceived", handler);
      await sleep(60);

      expect(calls).toHaveLength(1);
    });

    test("removes all listeners for an event when off is called without a handler", async () => {
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
              setTimeout(
                () =>
                  controller.enqueue(
                    message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "delta", configs: {} }),
                  ),
                30,
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const calls: number[] = [];

      transport.on("configBundleReceived", () => calls.push(1));
      transport.on("configBundleReceived", () => calls.push(2));
      await transport.connect(5000);
      await sleep(10); // Wait for initial event
      transport.off("configBundleReceived");

      await sleep(60);

      expect(calls).toHaveLength(2);
    });
  });

  describe("dispose", () => {
    test("closes the connection and clears all listeners on dispose", async () => {
      server.use(
        http.post(SSE_URL, () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "full", configs: {} }));
              setTimeout(
                () =>
                  controller.enqueue(
                    message({ environmentId: "10000000-0000-0000-0000-000000000000", projectId: "20000000-0000-0000-0000-000000000000", kind: "delta", configs: {} }),
                  ),
                30,
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const transport = createTransport();
      const calls: number[] = [];
      transport.on("configBundleReceived", () => calls.push(1));

      await transport.connect(5000);
      await sleep(10); // Wait for initial event
      transport.dispose();

      await sleep(60);

      expect(calls).toHaveLength(1);
    });
  });
});
