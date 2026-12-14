import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { createClient } from "../src";
import { ConfigDirectorValidationError } from "../src/testing";
import { DefaultConfigDirectorClient } from "../src/DefaultConfigDirectorClient";
import { ServerTelemetryEventCollector } from "../src/telemetry";
import type { ServerTelemetryClient } from "../src/telemetry";
import type { ConfigBundle, Transport, TransportEvents } from "../src/types";
import EventEmitter from "node:events";
import {
  createStubbedLogger,
  sleep,
  SSE_URL,
  POLLING_URL,
  TELEMETRY_URL,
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

const makeFullSseHandler = (configs: Record<string, unknown>) =>
  http.post(SSE_URL, async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          message({
            environmentId: "10000000-0000-0000-0000-000000000000",
            projectId: "20000000-0000-0000-0000-000000000000",
            kind: "full",
            configs,
          }),
        );
      },
    });
    return buildResponse(stream);
  });

const serverConfig = (key: string, type: string, value?: string) => ({
  id: "00000000-0000-0000-0000-000000000001",
  key,
  type,
  variations: [],
  target: {
    environmentId: "10000000-0000-0000-0000-000000000000",
    rules: [],
    defaultValue: value,
  },
});

const server = setupServer();
const logger = createStubbedLogger();

describe("ConfigDirectorClient", () => {
  beforeAll(() => {
    server.listen({ onUnhandledRequest: "error" });
  });
  beforeEach(() => server.resetHandlers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  afterAll(() => server.close());

  test("establishes a valid connection on initialize", async () => {
    let requestJson: any = undefined;
    server.use(
      http.post(SSE_URL, async ({ request }) => {
        requestJson = await request.json();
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
    const client = createClient("sdk-key", { logger });
    await client.initialize();

    expect(requestJson).toMatchObject(expect.objectContaining({ serverSdkKey: "sdk-key" }));
    expect(requestJson?.metaContext).toMatchObject(
      expect.objectContaining({
        sdkName: "js-server-sdk",
        sdkVersion: "__VERSION__",
      }),
    );
  });

  describe("constructor", () => {
    test.each([null, undefined, "", "   "])("throws when the server SDK key is %p", (invalidSdkKey) => {
      expect(() => createClient(invalidSdkKey as any)).toThrow("No server SDK key was provided");
    });

    test.each(["sdk-key", "a", "  sdk-key  "])(
      "does not throw when the server SDK key is %p",
      (validSdkKey) => {
        expect(() => createClient(validSdkKey)).not.toThrow();
      },
    );

    test("throws when the base URL cannot be parsed", () => {
      expect(() => createClient("sdk-key", { logger, connection: { url: "not a url" } })).toThrow(
        "Invalid base URL 'not a url'",
      );
    });

    describe("telemetry options", () => {
      test("throws a validation error when the event queue limit is 99", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { eventQueueLimit: 99 } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry event queue limit '99'. It must be a whole number between 100 and 100000.",
        );
      });

      test("throws a validation error when the event queue limit is 100,001", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { eventQueueLimit: 100_001 } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry event queue limit '100001'. It must be a whole number between 100 and 100000.",
        );
      });

      test("throws a validation error when the event queue limit is 150.5", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { eventQueueLimit: 150.5 } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry event queue limit '150.5'. It must be a whole number between 100 and 100000.",
        );
      });

      test("throws a validation error when the event queue limit is NaN", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { eventQueueLimit: NaN } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry event queue limit 'NaN'. It must be a whole number between 100 and 100000.",
        );
      });

      test("throws a validation error when the event queue limit is the string '5000'", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { eventQueueLimit: "5000" as unknown as number } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry event queue limit '5000'. It must be a whole number between 100 and 100000.",
        );
      });

      test("throws a validation error when an offline client's event queue limit is 99", () => {
        const createConfiguredClient = () =>
          createClient({ logger, connection: { mode: "offline" }, telemetry: { eventQueueLimit: 99 } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry event queue limit '99'. It must be a whole number between 100 and 100000.",
        );
      });

      test("creates the client when the event queue limit is 100", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { eventQueueLimit: 100 } });

        expect(createConfiguredClient).not.toThrow();
      });

      test("creates the client when the event queue limit is 100,000", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { eventQueueLimit: 100_000 } });

        expect(createConfiguredClient).not.toThrow();
      });

      test("throws a validation error when the flush interval is 0", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { flushInterval: 0 } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry flush interval '0'. It must be a positive number of milliseconds.",
        );
      });

      test("throws a validation error when the flush interval is -1", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { flushInterval: -1 } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry flush interval '-1'. It must be a positive number of milliseconds.",
        );
      });

      test("throws a validation error when the flush interval is NaN", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { flushInterval: NaN } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry flush interval 'NaN'. It must be a positive number of milliseconds.",
        );
      });

      test("throws a validation error when the flush interval is Infinity", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { flushInterval: Infinity } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry flush interval 'Infinity'. It must be a positive number of milliseconds.",
        );
      });

      test("throws a validation error when the flush interval is the string '30000'", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { flushInterval: "30000" as unknown as number } });

        expect(createConfiguredClient).toThrow(ConfigDirectorValidationError);
        expect(createConfiguredClient).toThrow(
          "Invalid telemetry flush interval '30000'. It must be a positive number of milliseconds.",
        );
      });

      test("creates the client when the flush interval is 1 millisecond", () => {
        const createConfiguredClient = () =>
          createClient("sdk-key", { logger, telemetry: { flushInterval: 1 } });

        expect(createConfiguredClient).not.toThrow();
      });
    });
  });

  test("returns from initialize if the timeout is reached, but eventually connects", async () => {
    server.use(
      http.post(SSE_URL, async () => {
        await sleep(100);

        const stream = new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "delta",
                  configs: {
                    "example-config": {
                      id: "00000000-0000-0000-0000-0000000003e8",
                      key: "example-config",
                      type: "string",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: "Hello",
                      },
                    },
                  },
                }),
              );
            }, 100);
          },
        });

        return buildResponse(stream);
      }),
    );

    vi.spyOn(logger, "warn");
    const client = createClient("sdk-key", { logger, connection: { timeout: 150 } });

    await client.initialize();

    expect(client.isReady).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Timed out"));
    await sleep(100);
    expect(client.isReady).toBe(true);
  });

  test("publishes 'configsUpdated' each time the server sends updates", async () => {
    server.use(
      http.post(SSE_URL, async () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              message({
                environmentId: "10000000-0000-0000-0000-000000000000",
                projectId: "20000000-0000-0000-0000-000000000000",
                kind: "full",
                configs: {
                  "example-config": {
                    id: "00000000-0000-0000-0000-0000000003e8",
                    key: "example-config",
                    type: "string",
                    variations: [],
                    target: {
                      environmentId: "10000000-0000-0000-0000-000000000000",
                      rules: [],
                      defaultValue: "Hello",
                    },
                  },
                },
              }),
            );

            setTimeout(() => {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "delta",
                  configs: {
                    "example-config": {
                      id: "00000000-0000-0000-0000-0000000003e8",
                      key: "example-config",
                      type: "string",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: "Bye",
                      },
                    },
                  },
                }),
              );
            }, 10);
          },
        });

        return buildResponse(stream);
      }),
    );

    const client = createClient("sdk-key", { logger });
    const subscription = new Promise<number>((resolve) => {
      let counter = 0;
      client.on("configsUpdated", () => {
        counter += 1;
      });
      setTimeout(() => resolve(counter), 100);
    });
    await client.initialize();

    expect(await subscription).toBe(2);
  });

  test("returns the default value when the config was not sent from the server", async () => {
    server.use(
      http.post(SSE_URL, async () => {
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
    const client = createClient("sdk-key", { logger });
    await client.initialize();

    expect(client.getValue("example-config", "Hello")).toBe("Hello");
    expect(client.getValue("example-config", 20)).toBe(20);
    expect(client.getValue("example-config", new URL("http://example.com"))).toEqual(
      new URL("http://example.com"),
    );
  });

  describe("json configs", () => {
    test("returns the parsed object when the server sends a json config and the default is an object", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "json-config": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "json-config",
                      type: "json",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: JSON.stringify({ greeting: "hello", count: 3 }),
                      },
                    },
                  },
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("json-config", { greeting: "default", count: 0 })).toEqual({
        greeting: "hello",
        count: 3,
      });
    });

    test("returns the default object when the json config key is not present in the server response", async () => {
      server.use(
        http.post(SSE_URL, async () => {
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

      const client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("json-config", { greeting: "default" })).toEqual({ greeting: "default" });
    });

    test("returns the raw json string when the default value type is string", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "json-config": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "json-config",
                      type: "json",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: JSON.stringify({ greeting: "hello" }),
                      },
                    },
                  },
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("json-config", "{}")).toBe(JSON.stringify({ greeting: "hello" }));
    });

    test("returns the rule-matched json value when a targeting rule condition is satisfied", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "json-config": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "json-config",
                      type: "json",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [
                          {
                            id: crypto.randomUUID(),
                            order: 0,
                            type: "conditional",
                            target: "value",
                            percentages: null,
                            value: JSON.stringify({ theme: "dark", version: 2 }),
                            conditions: [
                              {
                                id: crypto.randomUUID(),
                                attribute: "name",
                                trait: null,
                                operator: "=",
                                targetType: "text",
                                targetValues: ["Alice"],
                              },
                            ],
                          },
                        ],
                        defaultValue: JSON.stringify({ theme: "light", version: 1 }),
                      },
                    },
                  },
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("json-config", { theme: "default" }, { name: "Alice" })).toEqual({
        theme: "dark",
        version: 2,
      });
      expect(client.getValue("json-config", { theme: "default" }, { name: "Bob" })).toEqual({
        theme: "light",
        version: 1,
      });
    });

    test("watch delivers the rule-matched json value for the registered context", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "json-config": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "json-config",
                      type: "json",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [
                          {
                            id: crypto.randomUUID(),
                            order: 0,
                            type: "conditional",
                            target: "value",
                            percentages: null,
                            value: JSON.stringify({ theme: "dark", version: 2 }),
                            conditions: [
                              {
                                id: crypto.randomUUID(),
                                attribute: "name",
                                trait: null,
                                operator: "=",
                                targetType: "text",
                                targetValues: ["Alice"],
                              },
                            ],
                          },
                        ],
                        defaultValue: JSON.stringify({ theme: "light", version: 1 }),
                      },
                    },
                  },
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      const watchedValue = new Promise<object>((resolve) => {
        client.watch("json-config", { theme: "default" }, (value) => resolve(value), { name: "Alice" });
      });
      await client.initialize();

      await expect(watchedValue).resolves.toEqual({ theme: "dark", version: 2 });
    });
  });

  test("returns the evaluated config value when the server sends the config set", async () => {
    server.use(
      http.post(SSE_URL, async () => {
        const stream = new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "example-config": {
                      id: "00000000-0000-0000-0000-0000000011d0",
                      key: "example-config",
                      type: "float",
                      typeConstraints: {
                        min: {
                          relation: ">=",
                          value: 0,
                        },
                      },
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: "50",
                      },
                    },
                  },
                }),
              );
            }, 200);
          },
        });

        return buildResponse(stream);
      }),
    );

    const client = createClient("sdk-key", { logger, connection: { timeout: 100 } });
    const subscription = new Promise<number>((resolve) => {
      client.watch("example-config", 0, (value) => {
        resolve(value);
      });
    });
    await client.initialize();

    expect(client.getValue("example-config", 1)).toBe(1);
    expect(await subscription).toBe(50);
    expect(client.getValue("example-config", 1)).toBe(50);
  });

  test("evaluates targeting rules based on the provided user context", async () => {
    server.use(
      http.post(SSE_URL, async () => {
        const stream = new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "example-config": {
                      id: "00000000-0000-0000-0000-0000000011d0",
                      key: "example-config",
                      type: "float",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [
                          {
                            id: crypto.randomUUID(),
                            order: 0,
                            type: "conditional",
                            target: "value",
                            percentages: null,
                            value: "4.5",
                            conditions: [
                              {
                                id: crypto.randomUUID(),
                                attribute: "appVersion",
                                trait: null,
                                operator: ">=",
                                targetType: "semver",
                                targetValues: ["1.0.0"],
                              },
                            ],
                          },
                          {
                            id: crypto.randomUUID(),
                            order: 1,
                            type: "conditional",
                            target: "value",
                            percentages: null,
                            value: "10.1",
                            conditions: [
                              {
                                id: crypto.randomUUID(),
                                attribute: "name",
                                trait: null,
                                operator: "=",
                                targetType: "text",
                                targetValues: ["John"],
                              },
                            ],
                          },
                        ],
                        defaultValue: "50",
                      },
                    },
                  },
                }),
              );
            }, 10);
          },
        });

        return buildResponse(stream);
      }),
    );

    const client = createClient("sdk-key", { logger });
    const subscription = new Promise<number>((resolve) => {
      client.watch("example-config", 0, (value) => resolve(value), { name: "John" });
    });
    await client.initialize();

    expect(await subscription).toBe(10.1);
    expect(client.getValue("example-config", 1, { name: "Not John" })).toBe(50);
    expect(client.getValue("example-config", 1, { name: "John" })).toBe(10.1);
  });

  test("evaluates targeting rules based on the provided meta context", async () => {
    server.use(
      http.post(SSE_URL, async () => {
        const stream = new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "example-config": {
                      id: "00000000-0000-0000-0000-0000000011d0",
                      key: "example-config",
                      type: "float",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [
                          {
                            id: crypto.randomUUID(),
                            order: 0,
                            type: "conditional",
                            target: "value",
                            percentages: null,
                            value: "10.1",
                            conditions: [
                              {
                                id: crypto.randomUUID(),
                                attribute: "name",
                                trait: null,
                                operator: "=",
                                targetType: "text",
                                targetValues: ["John"],
                              },
                            ],
                          },
                          {
                            id: crypto.randomUUID(),
                            order: 1,
                            type: "conditional",
                            target: "value",
                            percentages: null,
                            value: "4.5",
                            conditions: [
                              {
                                id: crypto.randomUUID(),
                                attribute: "appVersion",
                                trait: null,
                                operator: ">=",
                                targetType: "semver",
                                targetValues: ["1.0.0"],
                              },
                            ],
                          },
                        ],
                        defaultValue: "50",
                      },
                    },
                  },
                }),
              );
            }, 10);
          },
        });

        return buildResponse(stream);
      }),
    );

    const client = createClient("sdk-key", { logger, metadata: { appVersion: "1.0.1" } });
    const subscription = new Promise<number>((resolve) => {
      client.watch("example-config", 0, (value) => resolve(value));
    });
    await client.initialize();

    expect(await subscription).toBe(4.5);
    expect(client.getValue("example-config", 1, { name: "Not John" })).toBe(4.5);
    expect(client.getValue("example-config", 1, { name: "John" })).toBe(10.1);
  });

  describe("default value validation", () => {
    test("throws when the default value is null", () => {
      const client = createClient("sdk-key", { logger });
      expect(() => client.getValue("key", null as any)).toThrow();
      expect(() => client.watch("key", null as any, () => {})).toThrow();
    });

    test("throws when the default value is undefined", () => {
      const client = createClient("sdk-key", { logger });
      expect(() => client.getValue("key", undefined as any)).toThrow();
      expect(() => client.watch("key", undefined as any, () => {})).toThrow();
    });

    test("throws when the default value is a function", () => {
      const client = createClient("sdk-key", { logger });
      expect(() => client.getValue("key", (() => "value") as any)).toThrow();
      expect(() => client.watch("key", (() => "value") as any, () => {})).toThrow();
    });
  });

  describe("delta bundle handling", () => {
    test("merges delta configs into the existing config set without affecting other keys", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "config-a": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "config-a",
                      type: "string",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: "original-a",
                      },
                    },
                    "config-b": {
                      id: "00000000-0000-0000-0000-000000000002",
                      key: "config-b",
                      type: "string",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: "original-b",
                      },
                    },
                  },
                }),
              );
              setTimeout(() => {
                controller.enqueue(
                  message({
                    environmentId: "10000000-0000-0000-0000-000000000000",
                    projectId: "20000000-0000-0000-0000-000000000000",
                    kind: "delta",
                    configs: {
                      "config-a": {
                        id: "00000000-0000-0000-0000-000000000001",
                        key: "config-a",
                        type: "string",
                        variations: [],
                        target: {
                          environmentId: "10000000-0000-0000-0000-000000000000",
                          rules: [],
                          defaultValue: "updated-a",
                        },
                      },
                    },
                  }),
                );
              }, 10);
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      await client.initialize();
      await sleep(50);

      expect(client.getValue("config-a", "default")).toBe("updated-a");
      expect(client.getValue("config-b", "default")).toBe("original-b");
    });
  });

  describe("configs removed by a full update", () => {
    const configWithValue = (key: string, value: string) => ({
      id: "00000000-0000-0000-0000-000000000001",
      key,
      type: "string",
      variations: [],
      target: { environmentId: "10000000-0000-0000-0000-000000000000", rules: [], defaultValue: value },
    });

    const bundle = (kind: "full" | "delta", configs: Record<string, unknown>) => ({
      environmentId: "10000000-0000-0000-0000-000000000000",
      projectId: "20000000-0000-0000-0000-000000000000",
      kind,
      configs,
    });

    const streamBundles = (firstBundle: unknown, secondBundle: unknown) => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message(firstBundle));
              setTimeout(() => controller.enqueue(message(secondBundle)), 10);
            },
          });
          return buildResponse(stream);
        }),
      );
    };

    test("calls the watchers of a removed key with the in-code default value", async () => {
      streamBundles(
        bundle("full", {
          "config-a": configWithValue("config-a", "a-value"),
          "config-b": configWithValue("config-b", "b-value"),
        }),
        bundle("full", { "config-a": configWithValue("config-a", "a-value") }),
      );
      const receivedValues: string[] = [];

      const client = createClient("sdk-key", { logger });
      client.watch("config-b", "in-code-default", (value: string) => receivedValues.push(value));
      await client.initialize();

      await vi.waitFor(() => expect(receivedValues).toEqual(["b-value", "in-code-default"]));
      expect(client.getValue("config-b", "in-code-default")).toBe("in-code-default");
      client.dispose();
    });

    test("reports a removed key in 'removedKeys' of 'configsUpdated', not in 'keys'", async () => {
      streamBundles(
        bundle("full", {
          "config-a": configWithValue("config-a", "a-value"),
          "config-b": configWithValue("config-b", "b-value"),
        }),
        bundle("full", { "config-a": configWithValue("config-a", "a-value") }),
      );
      const updates: { keys: string[]; removedKeys: string[] }[] = [];

      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(updates[1]).toEqual({ keys: ["config-a"], removedKeys: ["config-b"] });
      client.dispose();
    });

    test("reports a removed key that shares its name with an object property", async () => {
      streamBundles(
        bundle("full", {
          "config-a": configWithValue("config-a", "a-value"),
          constructor: configWithValue("constructor", "constructor-value"),
        }),
        bundle("full", { "config-a": configWithValue("config-a", "a-value") }),
      );
      const updates: { keys: string[]; removedKeys: string[] }[] = [];

      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(updates[1]).toEqual({ keys: ["config-a"], removedKeys: ["constructor"] });
      client.dispose();
    });

    test("a delta update does not remove the keys it omits", async () => {
      streamBundles(
        bundle("full", {
          "config-a": configWithValue("config-a", "a-value"),
          "config-b": configWithValue("config-b", "b-value"),
        }),
        bundle("delta", { "config-a": configWithValue("config-a", "a-updated") }),
      );
      const updates: { keys: string[]; removedKeys: string[] }[] = [];
      const receivedValues: string[] = [];

      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("config-b", "in-code-default", (value: string) => receivedValues.push(value));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(updates[1]).toEqual({ keys: ["config-a"], removedKeys: [] });
      expect(receivedValues).toEqual(["b-value"]);
      expect(client.getValue("config-b", "in-code-default")).toBe("b-value");
      client.dispose();
    });
  });

  describe("watch and unwatch", () => {
    const configWithValue = (key: string, value: string) => ({
      id: "00000000-0000-0000-0000-000000000001",
      key,
      type: "string",
      variations: [],
      target: { environmentId: "10000000-0000-0000-0000-000000000000", rules: [], defaultValue: value },
    });

    const fullBundle = (configs: Record<string, unknown>) => ({
      environmentId: "10000000-0000-0000-0000-000000000000",
      projectId: "20000000-0000-0000-0000-000000000000",
      kind: "full",
      configs,
    });

    test("watch() returns an unsubscribe function that removes the handler", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message(fullBundle({ "example-config": configWithValue("example-config", "Hello") })),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      let callCount = 0;
      const unsubscribe = client.watch("example-config", "default", () => {
        callCount++;
      });
      unsubscribe();
      await client.initialize();

      expect(callCount).toBe(0);
    });

    test("unwatch(key, callback) removes only the specified handler", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message(fullBundle({ "example-config": configWithValue("example-config", "Hello") })),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      let count1 = 0;
      let count2 = 0;
      const cb1 = () => {
        count1++;
      };
      client.watch("example-config", "default", cb1);
      client.watch("example-config", "default", () => {
        count2++;
      });
      client.unwatch("example-config", cb1);
      await client.initialize();

      expect(count1).toBe(0);
      expect(count2).toBe(1);
    });

    test("unwatch(key) without callback removes all handlers for the key", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message(fullBundle({ "example-config": configWithValue("example-config", "Hello") })),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      let count1 = 0;
      let count2 = 0;
      client.watch("example-config", "default", () => {
        count1++;
      });
      client.watch("example-config", "default", () => {
        count2++;
      });
      client.unwatch("example-config");
      await client.initialize();

      expect(count1).toBe(0);
      expect(count2).toBe(0);
    });

    test("unwatchAll() clears all watch handlers across all keys", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message(
                  fullBundle({
                    "config-a": configWithValue("config-a", "Hello"),
                    "config-b": configWithValue("config-b", "World"),
                  }),
                ),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      let countA = 0;
      let countB = 0;
      client.watch("config-a", "default", () => {
        countA++;
      });
      client.watch("config-b", "default", () => {
        countB++;
      });
      client.unwatchAll();
      await client.initialize();

      expect(countA).toBe(0);
      expect(countB).toBe(0);
    });

    test("fires all watchers registered for the same key", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message(fullBundle({ "example-config": configWithValue("example-config", "Hello") })),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      let callCount = 0;
      client.watch("example-config", "default", () => {
        callCount++;
      });
      client.watch("example-config", "default", () => {
        callCount++;
      });
      await client.initialize();

      expect(callCount).toBe(2);
    });
  });

  describe("event management", () => {
    test("off(event, handler) removes only the specified listener", async () => {
      server.use(
        http.post(SSE_URL, async () => {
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

      const client = createClient("sdk-key", { logger });
      let count = 0;
      const handler = () => {
        count++;
      };
      client.on("configsUpdated", handler);
      client.off("configsUpdated", handler);
      await client.initialize();

      expect(count).toBe(0);
    });

    test("off(event) without handler removes all listeners for that event", async () => {
      server.use(
        http.post(SSE_URL, async () => {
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

      const client = createClient("sdk-key", { logger });
      let count = 0;
      client.on("configsUpdated", () => {
        count++;
      });
      client.on("configsUpdated", () => {
        count++;
      });
      client.off("configsUpdated");
      await client.initialize();

      expect(count).toBe(0);
    });

    test("removeAllObservers() clears both event listeners and watch handlers", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "example-config": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "example-config",
                      type: "string",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: "Hello",
                      },
                    },
                  },
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const client = createClient("sdk-key", { logger });
      let eventCount = 0;
      let watchCount = 0;
      client.on("configsUpdated", () => {
        eventCount++;
      });
      client.watch("example-config", "default", () => {
        watchCount++;
      });
      (client as DefaultConfigDirectorClient).removeAllObservers();
      await client.initialize();

      expect(eventCount).toBe(0);
      expect(watchCount).toBe(0);
    });
  });

  describe("connection management", () => {
    test("closeConnection() sets isReady to false", async () => {
      server.use(
        http.post(SSE_URL, async () => {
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

      const client = createClient("sdk-key", { logger });
      await client.initialize();
      expect(client.isReady).toBe(true);

      (client as DefaultConfigDirectorClient).closeConnection();

      expect(client.isReady).toBe(false);
    });

    test("dispose() closes the connection and removes all observers", async () => {
      server.use(
        http.post(SSE_URL, async () => {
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

      const client = createClient("sdk-key", { logger });
      await client.initialize();
      expect(client.isReady).toBe(true);

      client.dispose();

      expect(client.isReady).toBe(false);
    });

    test("emits connectionError when a poll is rejected after an accepted one", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          if (callCount === 1) {
            return HttpResponse.json({
              environmentId: "10000000-0000-0000-0000-000000000000",
              projectId: "20000000-0000-0000-0000-000000000000",
              kind: "full",
              configs: {},
              timestamp: "2024-01-01T00:00:00.000Z",
            });
          }
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
        http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
      );

      vi.useFakeTimers();
      const client = createClient("sdk-key", {
        logger,
        connection: { mode: "polling", pollingInterval: 60 },
      });
      const events: { error: Error }[] = [];
      client.on("connectionError", (e) => events.push(e));
      await client.initialize();
      expect(client.isReady).toBe(true);
      expect(events).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(events).toHaveLength(1);
      expect(events[0].error).toBeInstanceOf(Error);
      expect(events[0].error.message).toMatch(/401/);
      client.dispose();
    });

    describe("a polling client whose first two polls are rejected", () => {
      let polls = 0;
      let client: ReturnType<typeof createClient>;

      beforeEach(async () => {
        vi.spyOn(Math, "random").mockReturnValue(1 - Number.EPSILON);
        polls = 0;
        server.use(
          http.post(POLLING_URL, () => {
            polls++;
            if (polls <= 2) {
              return HttpResponse.text("Not Found", { status: 404 });
            }
            return HttpResponse.json({
              environmentId: "10000000-0000-0000-0000-000000000000",
              projectId: "20000000-0000-0000-0000-000000000000",
              kind: "full",
              configs: { "my-config": serverConfig("my-config", "string", "recovered") },
              timestamp: "2024-01-01T00:00:00.000Z",
            });
          }),
          http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
        );
        vi.useFakeTimers();
        client = createClient("sdk-key", {
          logger,
          connection: { mode: "polling", pollingInterval: 60 },
        });
        await client.initialize();
        await vi.advanceTimersByTimeAsync(60_000);
      });

      afterEach(() => {
        client.dispose();
      });

      test("sends no third poll before the rejection wait, longer than its interval, is over", async () => {
        await vi.advanceTimersByTimeAsync(119_998);

        expect(polls).toBe(2);
      });

      test("sends the third poll when the rejection wait is over", async () => {
        await vi.advanceTimersByTimeAsync(119_999);

        expect(polls).toBe(3);
      });

      test("is ready once the third poll is accepted", async () => {
        await vi.advanceTimersByTimeAsync(119_999);

        expect(client.isReady).toBe(true);
      });

      test("serves the values of the accepted poll", async () => {
        await vi.advanceTimersByTimeAsync(119_999);

        expect(client.getValue("my-config", "default")).toBe("recovered");
      });
    });

    test("polls at once when initialize is called again after a rejected poll", async () => {
      let callCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          callCount++;
          if (callCount === 1) {
            return HttpResponse.text("Not Found", { status: 404 });
          }
          return HttpResponse.json({
            environmentId: "10000000-0000-0000-0000-000000000000",
            projectId: "20000000-0000-0000-0000-000000000000",
            kind: "full",
            configs: { "my-config": serverConfig("my-config", "string", "recovered") },
            timestamp: "2024-01-01T00:00:00.000Z",
          });
        }),
        http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
      );
      const client = createClient("sdk-key", {
        logger,
        connection: { mode: "polling", pollingInterval: 60 },
      });
      await client.initialize();

      await client.initialize();

      expect(callCount).toBe(2);
      expect(client.getValue("my-config", "default")).toBe("recovered");
      client.dispose();
    });

    test("becomes ready on the retry after its server SDK key was rejected", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      let callCount = 0;
      const acceptedConnection = () =>
        buildResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: { "my-config": serverConfig("my-config", "string", "recovered") },
                }),
              );
            },
          }),
        );
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return callCount === 1 ? HttpResponse.text("Unauthorized", { status: 401 }) : acceptedConnection();
        }),
        http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
      );
      let readyEvents = 0;
      const client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      client.on("clientReady", () => readyEvents++);

      vi.useFakeTimers();
      await client.initialize();
      expect(client.isReady).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(client.isReady).toBe(true));
      expect(client.getValue("my-config", "default")).toBe("recovered");
      expect(readyEvents).toBe(1);
      client.dispose();
    });

    test("sends a request at once when initialize is called again after its server SDK key was rejected", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
        http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
      );
      const events: { error: Error }[] = [];
      const client = createClient("sdk-key", {
        logger,
        connection: { timeout: 5_000 },
        hooks: { connectionError: (event) => events.push(event) },
      });

      vi.useFakeTimers();
      await client.initialize();
      await client.initialize();

      expect(callCount).toBe(2);
      expect(events).toHaveLength(2);
      expect(events[1]?.error.message).toMatch(/1 minute/);
      client.dispose();
    });

    test("calls the connectionError hook once while its server SDK key keeps being rejected", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      let callCount = 0;
      server.use(
        http.post(SSE_URL, () => {
          callCount++;
          return HttpResponse.text("Unauthorized", { status: 401 });
        }),
        http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
      );
      const events: { error: Error }[] = [];
      const client = createClient("sdk-key", {
        logger,
        connection: { timeout: 5_000 },
        hooks: { connectionError: (event) => events.push(event) },
      });

      vi.useFakeTimers();
      await client.initialize();
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(2));
      await vi.advanceTimersByTimeAsync(60_000);
      await waitOnTheRealClock(() => expect(callCount).toBe(3));

      expect(events).toHaveLength(1);
      expect(events[0]?.error.message).toMatch(/401/);
      client.dispose();
    });

    test("logs an error naming the status and the next wait when its server SDK key is rejected", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      server.use(
        http.post(SSE_URL, () => HttpResponse.text("Unauthorized", { status: 401 })),
        http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
      );
      const spiedLogger = createStubbedLogger();
      const error = vi.spyOn(spiedLogger, "error");
      const client = createClient("sdk-key", { logger: spiedLogger, connection: { timeout: 5_000 } });

      vi.useFakeTimers();
      await client.initialize();

      const loggedErrors = error.mock.calls.flat().filter((argument) => argument instanceof Error);
      expect(loggedErrors[0]?.message).toMatch(/401/);
      expect(loggedErrors[0]?.message).toMatch(/30 seconds/);
      client.dispose();
    });

    test("dispose() stops the telemetry flush timer", () => {
      vi.useFakeTimers();
      const client = createClient("sdk-key", { logger });

      client.dispose();

      expect(vi.getTimerCount()).toBe(0);
    });

    test("starts no timer when it is only constructed", () => {
      vi.useFakeTimers();
      const client = createClient("sdk-key", { logger });

      expect(vi.getTimerCount()).toBe(0);
      client.dispose();
    });

    test("leaves only the heartbeat and telemetry timers running once initialize has resolved", async () => {
      server.use(
        http.post(SSE_URL, async () => {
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
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.isReady).toBe(true);
      expect(vi.getTimerCount()).toBe(2);
      client.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    test("dispose() ends a pending initialize without marking the client ready", async () => {
      server.use(http.post(SSE_URL, () => buildResponse(new ReadableStream({ start() {} }))));

      vi.useFakeTimers();
      const client = createClient("sdk-key", { logger, connection: { timeout: 60_000 } });
      const readyEvents: unknown[] = [];
      client.on("clientReady", (event) => readyEvents.push(event));
      let settled = false;
      const initialization = client.initialize().then(() => {
        settled = true;
      });
      await vi.waitFor(() =>
        expect((client as DefaultConfigDirectorClient)["transport"].isConnected).toBe(true),
      );

      client.dispose();
      await vi.advanceTimersByTimeAsync(0);

      expect(settled).toBe(true);
      expect(client.isReady).toBe(false);
      expect(readyEvents).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      await initialization;
    });

    test("dispose() flushes pending telemetry events", async () => {
      const telemetryRequests: any[] = [];
      server.use(
        http.post(SSE_URL, async () => {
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
        http.post(TELEMETRY_URL, async ({ request }) => {
          telemetryRequests.push(await request.json());
          return new Response(null, { status: 204 });
        }),
      );

      const client = createClient("sdk-key", { logger });
      await client.initialize();
      client.getValue("example-config", "default");

      client.dispose();

      await vi.waitFor(() => expect(telemetryRequests).toHaveLength(1));
      expect(telemetryRequests[0].aggregatedEvents.evaluatedConfig).toHaveLength(1);
      expect(telemetryRequests[0].aggregatedEvents.evaluatedConfig[0].event).toMatchObject({
        key: "example-config",
        usedDefault: true,
      });
    });
  });

  describe("polling interval", () => {
    let pollCount = 0;

    beforeEach(() => {
      pollCount = 0;
      server.use(
        http.post(POLLING_URL, () => {
          pollCount++;
          return HttpResponse.json({
            environmentId: "10000000-0000-0000-0000-000000000000",
            projectId: "20000000-0000-0000-0000-000000000000",
            kind: "full",
            configs: {},
            timestamp: "2024-01-01T00:00:00.000Z",
          });
        }),
        http.post(TELEMETRY_URL, () => new Response(null, { status: 204 })),
      );
      vi.useFakeTimers();
    });

    test("defaults the polling interval to 300 seconds", async () => {
      const client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize();
      expect(pollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(299_000);
      expect(pollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(pollCount).toBe(2));
      client.dispose();
    });

    test("raises a polling interval below 60 seconds to 60 seconds and warns once per client", async () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const connection = { mode: "polling" as const, pollingInterval: 10 };
      const client = createClient("sdk-key", { logger: warningLogger, connection });
      await client.initialize();

      expect(connection.pollingInterval).toBe(10);
      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
      expect(warningLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("pollingInterval of 10 seconds is below the minimum of 60 seconds"),
      );

      await vi.advanceTimersByTimeAsync(59_000);
      expect(pollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(pollCount).toBe(2));
      client.dispose();
    });

    test("accepts a polling interval of exactly 60 seconds without a warning", async () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "polling", pollingInterval: 60 },
      });
      await client.initialize();

      expect(warningLogger.warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(59_000);
      expect(pollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(pollCount).toBe(2));
      client.dispose();
    });

    test("raises a polling interval of zero to 60 seconds", async () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "polling", pollingInterval: 0 },
      });
      await client.initialize();

      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
      expect(warningLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("pollingInterval of 0 seconds is below the minimum of 60 seconds"),
      );

      await vi.advanceTimersByTimeAsync(59_000);
      expect(pollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(pollCount).toBe(2));
      client.dispose();
    });

    test("raises a negative polling interval to 60 seconds", async () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "polling", pollingInterval: -5 },
      });
      await client.initialize();

      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
      expect(warningLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("pollingInterval of -5 seconds is below the minimum of 60 seconds"),
      );

      await vi.advanceTimersByTimeAsync(59_000);
      expect(pollCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(pollCount).toBe(2));
      client.dispose();
    });

    test("does not warn about a low polling interval in streaming mode", () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "streaming", pollingInterval: 10 },
      });

      expect(warningLogger.warn).not.toHaveBeenCalled();
      client.dispose();
    });
  });

  describe("hooks option", () => {
    const makeSseHandler = () =>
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
      });

    test("registers a single clientReady handler", async () => {
      server.use(makeSseHandler());
      const handler = vi.fn();
      const client = createClient("sdk-key", { logger, hooks: { clientReady: handler } });

      await client.initialize();

      expect(handler).toHaveBeenCalledOnce();
    });

    test("registers multiple clientReady handlers", async () => {
      server.use(makeSseHandler());
      const handler1 = vi.fn();
      const handler2 = vi.fn();
      const client = createClient("sdk-key", { logger, hooks: { clientReady: [handler1, handler2] } });

      await client.initialize();

      expect(handler1).toHaveBeenCalledOnce();
      expect(handler2).toHaveBeenCalledOnce();
    });

    test("registers a single configsUpdated handler", async () => {
      server.use(makeSseHandler());
      const handler = vi.fn();
      const client = createClient("sdk-key", { logger, hooks: { configsUpdated: handler } });

      await client.initialize();

      expect(handler).toHaveBeenCalledOnce();
    });

    test("registers multiple configsUpdated handlers", async () => {
      server.use(makeSseHandler());
      const handler1 = vi.fn();
      const handler2 = vi.fn();
      const client = createClient("sdk-key", { logger, hooks: { configsUpdated: [handler1, handler2] } });

      await client.initialize();

      expect(handler1).toHaveBeenCalledOnce();
      expect(handler2).toHaveBeenCalledOnce();
    });

    test("registers a single configEvaluated handler", async () => {
      server.use(makeSseHandler());
      const handler = vi.fn();
      const client = createClient("sdk-key", { logger, hooks: { configEvaluated: handler } });
      await client.initialize();
      client.getValue("any-config", "default");
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    });

    test("registers multiple configEvaluated handlers", async () => {
      server.use(makeSseHandler());
      const handler1 = vi.fn();
      const handler2 = vi.fn();
      const client = createClient("sdk-key", { logger, hooks: { configEvaluated: [handler1, handler2] } });

      await client.initialize();
      client.getValue("any-config", "default");

      await vi.waitFor(() => {
        expect(handler1).toHaveBeenCalledOnce();
        expect(handler2).toHaveBeenCalledOnce();
      });
    });
  });

  describe("evaluate", () => {
    test("returns the in-code default value with reason 'client-not-ready' before initialization", () => {
      const client = createClient("sdk-key", { logger });

      const evaluation = client.evaluate("missing-config", "default");

      expect(evaluation).toEqual({
        key: "missing-config",
        value: "default",
        isDefaultValue: true,
        reason: "client-not-ready",
      });
    });

    test("returns the in-code default value with reason 'config-state-missing' when the key is absent", async () => {
      server.use(makeFullSseHandler({}));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("missing-config", "default");

      expect(evaluation).toEqual({
        key: "missing-config",
        value: "default",
        isDefaultValue: true,
        reason: "config-state-missing",
      });
      client.dispose();
    });

    test("returns the default targeting rule value with reason 'found-match' and its value ID", async () => {
      server.use(
        makeFullSseHandler({
          greeting: {
            id: "00000000-0000-0000-0000-000000000001",
            key: "greeting",
            type: "string",
            variations: [],
            target: {
              environmentId: "10000000-0000-0000-0000-000000000000",
              defaultValue: "hello",
              defaultValueId: "value-id-hello",
              rules: [],
            },
          },
        }),
      );
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("greeting", "in-code-default", { id: "user-1" });

      expect(evaluation).toEqual({
        key: "greeting",
        value: "hello",
        valueId: "value-id-hello",
        isDefaultValue: false,
        reason: "found-match",
        context: { id: "user-1" },
      });
      client.dispose();
    });

    test("returns a rule value with the rule's value ID", async () => {
      server.use(
        makeFullSseHandler({
          greeting: {
            id: "00000000-0000-0000-0000-000000000001",
            key: "greeting",
            type: "string",
            variations: [],
            target: {
              environmentId: "10000000-0000-0000-0000-000000000000",
              defaultValue: "hello",
              defaultValueId: "value-id-hello",
              rules: [
                {
                  id: "33333333-3333-4333-8333-333333333333",
                  order: 0,
                  type: "conditional",
                  target: "value",
                  value: "bonjour",
                  valueId: "value-id-bonjour",
                  conditions: [
                    {
                      id: "44444444-4444-4444-8444-444444444444",
                      kind: "attribute",
                      attribute: "identifier",
                      trait: null,
                      operator: "=",
                      targetType: "text",
                      targetValues: ["user-1"],
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("greeting", "in-code-default", { id: "user-1" });

      expect(evaluation).toEqual({
        key: "greeting",
        value: "bonjour",
        valueId: "value-id-bonjour",
        isDefaultValue: false,
        reason: "found-match",
        context: { id: "user-1" },
      });
      client.dispose();
    });

    test("returns no value ID when the payload carries none", async () => {
      server.use(makeFullSseHandler({ greeting: serverConfig("greeting", "string", "hello") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("greeting", "in-code-default");

      expect(evaluation).toEqual({
        key: "greeting",
        value: "hello",
        valueId: undefined,
        isDefaultValue: false,
        reason: "found-match",
      });
      client.dispose();
    });

    test("returns the in-code default value with reason 'value-missing' when the config has no value", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", "default");

      expect(evaluation).toEqual({
        key: "my-config",
        value: "default",
        isDefaultValue: true,
        reason: "value-missing",
      });
      client.dispose();
    });

    test("returns the in-code default value with reason 'type-mismatch' when a boolean config is read as a string", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "boolean", "true") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", "default");

      expect(evaluation).toEqual({
        key: "my-config",
        value: "default",
        isDefaultValue: true,
        reason: "type-mismatch",
      });
      client.dispose();
    });

    test("returns the in-code default value with reason 'invalid-json' when a json config has malformed JSON", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "json", "not-valid-json{") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", { greeting: "default" });

      expect(evaluation).toEqual({
        key: "my-config",
        value: { greeting: "default" },
        isDefaultValue: true,
        reason: "invalid-json",
      });
      client.dispose();
    });

    test("returns the in-code default value with reason 'invalid-number' when a string config is read as a number", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string", "not-a-number") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", 42);

      expect(evaluation).toEqual({
        key: "my-config",
        value: 42,
        isDefaultValue: true,
        reason: "invalid-number",
      });
      client.dispose();
    });

    test("returns the in-code default value with reason 'invalid-boolean' when a string config is read as a boolean", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string", "not-a-boolean") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", false);

      expect(evaluation).toEqual({
        key: "my-config",
        value: false,
        isDefaultValue: true,
        reason: "invalid-boolean",
      });
      client.dispose();
    });

    test("fires configEvaluated once with the evaluation it returns and counts it once in telemetry", async () => {
      server.use(makeFullSseHandler({ greeting: serverConfig("greeting", "string", "hello") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: unknown[] = [];
      client.on("configEvaluated", (event) => events.push(event));
      const telemetryEvaluations = vi.spyOn(ServerTelemetryEventCollector.prototype, "evaluatedConfig");

      const evaluation = client.evaluate("greeting", "in-code-default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      await sleep(10);
      expect(events).toEqual([{ evaluation }]);
      expect(telemetryEvaluations).toHaveBeenCalledTimes(1);
      expect(telemetryEvaluations).toHaveBeenCalledWith(
        expect.objectContaining({
          evaluation: expect.objectContaining({ key: "greeting", evaluatedValue: "hello" }),
        }),
      );
      telemetryEvaluations.mockRestore();
      client.dispose();
    });
  });

  describe("configEvaluated", () => {
    test("emits with reason 'client-not-ready' before initialization", async () => {
      const client = createClient("sdk-key", { logger });
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("missing-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "missing-config",
        value: "default",
        isDefaultValue: true,
        reason: "client-not-ready",
      });
    });

    test("emits with reason 'config-state-missing' when the key is absent after initialization", async () => {
      server.use(makeFullSseHandler({}));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("missing-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "missing-config",
        value: "default",
        isDefaultValue: true,
        reason: "config-state-missing",
      });
    });

    test("emits with reason 'found-match' for a matching string config", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string", "server-value") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("my-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: "server-value",
        isDefaultValue: false,
        reason: "found-match",
      });
    });

    test("emits with reason 'value-missing' when the config has an empty string value", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string", "") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("my-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: "default",
        isDefaultValue: true,
        reason: "value-missing",
      });
    });

    test("emits with reason 'value-missing' when the config has no value", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("my-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: "default",
        isDefaultValue: true,
        reason: "value-missing",
      });
    });

    test("emits with reason 'invalid-json' when a json config has malformed JSON", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "json", "not-valid-json{") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("my-config", { greeting: "default" });

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: { greeting: "default" },
        isDefaultValue: true,
        reason: "invalid-json",
      });
    });

    test("emits with reason 'invalid-number' when a string config is requested as a number", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string", "not-a-number") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("my-config", 42);

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: 42,
        isDefaultValue: true,
        reason: "invalid-number",
      });
    });

    test("emits with reason 'invalid-boolean' when a string config is requested as a boolean", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string", "not-a-boolean") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      client.getValue("my-config", false);

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: false,
        isDefaultValue: true,
        reason: "invalid-boolean",
      });
    });

    test("includes context in the event when context is passed to getValue", async () => {
      server.use(makeFullSseHandler({ "my-config": serverConfig("my-config", "string", "server-value") }));
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));

      const context = { id: "user-123", name: "Alice", traits: {} };
      client.getValue("my-config", "default", context);

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: "server-value",
        isDefaultValue: false,
        reason: "found-match",
        context,
      });
    });
  });

  describe("injected transport and telemetry", () => {
    class RecordingTransport implements Transport {
      private emitter = new EventEmitter();
      public connectTimeouts: number[] = [];
      public closeCount = 0;
      public bundleOnConnect: ConfigBundle | undefined;

      async connect(timeout: number): Promise<this> {
        this.connectTimeouts.push(timeout);
        if (this.bundleOnConnect) {
          this.emitter.emit("configBundleReceived", this.bundleOnConnect);
        }
        return this;
      }

      get isConnected() {
        return this.connectTimeouts.length > 0;
      }

      on<TName extends keyof TransportEvents>(
        name: TName,
        handler: (payload: TransportEvents[TName]) => void,
      ) {
        this.emitter.on(name, handler);
      }

      off<TName extends keyof TransportEvents>(
        name: TName,
        handler?: (payload: TransportEvents[TName]) => void,
      ) {
        if (handler) {
          this.emitter.off(name, handler);
        } else {
          this.emitter.removeAllListeners(name);
        }
      }

      close() {
        this.closeCount++;
      }

      dispose() {
        this.close();
      }
    }

    const fullBundle = (): ConfigBundle => ({
      environmentId: "10000000-0000-0000-0000-000000000000",
      projectId: "20000000-0000-0000-0000-000000000000",
      kind: "full",
      configs: {
        "example-config": {
          id: "00000000-0000-0000-0000-0000000003e8",
          key: "example-config",
          type: "string",
          variations: [],
          target: { environmentId: "10000000-0000-0000-0000-000000000000", rules: [], defaultValue: "Hello" },
        } as any,
      },
    });

    const createTelemetryClient = (): ServerTelemetryClient => ({
      start: vi.fn(),
      evaluatedConfig: vi.fn(),
      recordInvalidContextKind: vi.fn(() => "new-kind-sample" as const),
      trackedEvent: vi.fn(),
      close: vi.fn(async () => {}),
    });

    const createInjectedClient = (transport: Transport, telemetry: ServerTelemetryClient) =>
      new DefaultConfigDirectorClient(
        "sdk-key",
        { sdkName: "js-server-sdk", sdkVersion: "0.0.0" },
        { logger, connection: { timeout: 50 } },
        { transport, telemetry },
      );

    test("connects through the injected transport instead of the network", async () => {
      const transport = new RecordingTransport();
      transport.bundleOnConnect = fullBundle();
      const client = createInjectedClient(transport, createTelemetryClient());

      await client.initialize();

      expect(transport.connectTimeouts).toEqual([50]);
      expect(client.isReady).toBe(true);
      expect(client.getValue("example-config", "default")).toBe("Hello");
      client.dispose();
      expect(transport.closeCount).toBe(1);
    });

    test("reports through the injected telemetry client and builds no collector", async () => {
      const collectorEvaluations = vi.spyOn(ServerTelemetryEventCollector.prototype, "evaluatedConfig");
      const transport = new RecordingTransport();
      transport.bundleOnConnect = fullBundle();
      const telemetry = createTelemetryClient();
      const client = createInjectedClient(transport, telemetry);

      await client.initialize();
      client.getValue("example-config", "default", { id: "user-1" });
      client.dispose();

      expect(telemetry.start).toHaveBeenCalledTimes(1);
      expect(telemetry.evaluatedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          context: { id: "user-1" },
          evaluation: expect.objectContaining({ key: "example-config", evaluatedValue: "Hello" }),
        }),
      );
      expect(telemetry.close).toHaveBeenCalledTimes(1);
      expect(collectorEvaluations).not.toHaveBeenCalled();
      collectorEvaluations.mockRestore();
    });
  });

  describe("telemetry", () => {
    test("includes the config type in the telemetry event for a JSON config", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "json-config": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "json-config",
                      type: "json",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: JSON.stringify({ greeting: "hello" }),
                      },
                    },
                  },
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const spy = vi.spyOn(ServerTelemetryEventCollector.prototype, "evaluatedConfig");
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      client.getValue("json-config", { greeting: "default" });

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          evaluation: expect.objectContaining({ type: "json" }),
        }),
      );
    });

    test("includes the config type in the telemetry event for a string config", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                message({
                  environmentId: "10000000-0000-0000-0000-000000000000",
                  projectId: "20000000-0000-0000-0000-000000000000",
                  kind: "full",
                  configs: {
                    "string-config": {
                      id: "00000000-0000-0000-0000-000000000001",
                      key: "string-config",
                      type: "string",
                      variations: [],
                      target: {
                        environmentId: "10000000-0000-0000-0000-000000000000",
                        rules: [],
                        defaultValue: "hello",
                      },
                    },
                  },
                }),
              );
            },
          });
          return buildResponse(stream);
        }),
      );

      const spy = vi.spyOn(ServerTelemetryEventCollector.prototype, "evaluatedConfig");
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      client.getValue("string-config", "default");

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          evaluation: expect.objectContaining({ type: "string" }),
        }),
      );
    });

    test("reports an evaluation event when getValue is called", async () => {
      server.use(
        http.post(SSE_URL, async () => {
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

      const spy = vi.spyOn(ServerTelemetryEventCollector.prototype, "evaluatedConfig");
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      client.getValue("example-config", "default-value");

      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          evaluation: expect.objectContaining({
            key: "example-config",
            evaluatedValue: "default-value",
            usedDefault: true,
          }),
        }),
      );
    });

    describe("telemetry settings", () => {
      type DroppedEventsReport = { droppedEvents: { evaluatedConfig: number; capturedContexts: number } };

      let reports: DroppedEventsReport[];

      beforeEach(() => {
        reports = [];
        server.use(
          makeFullSseHandler({ greeting: serverConfig("greeting", "string", "hello") }),
          http.post(TELEMETRY_URL, async ({ request }) => {
            reports.push((await request.json()) as DroppedEventsReport);
            return new Response(null, { status: 204 });
          }),
        );
      });

      test("drops the oldest evaluation beyond 70 when the event queue limit is 100", async () => {
        const client = createClient("sdk-key", { logger, telemetry: { eventQueueLimit: 100 } });
        await client.initialize();
        for (let evaluation = 1; evaluation <= 71; evaluation++) {
          client.getValue("greeting", "in-code default");
        }

        client.dispose();

        await vi.waitFor(() => expect(reports).toHaveLength(1));
        expect(reports[0].droppedEvents.evaluatedConfig).toBe(1);
      });

      test("drops the oldest context beyond 30 when the event queue limit is 100", async () => {
        const client = createClient("sdk-key", { logger, telemetry: { eventQueueLimit: 100 } });
        await client.initialize();
        for (let user = 1; user <= 31; user++) {
          client.getValue("greeting", "in-code default", { id: `user-${user}` });
        }

        client.dispose();

        await vi.waitFor(() => expect(reports).toHaveLength(1));
        expect(reports[0].droppedEvents.capturedContexts).toBe(1);
      });

      test("drops the oldest evaluation beyond 3,500 when the event queue limit is left out", async () => {
        const client = createClient("sdk-key", { logger });
        await client.initialize();
        for (let evaluation = 1; evaluation <= 3_501; evaluation++) {
          client.getValue("greeting", "in-code default");
        }

        client.dispose();

        await vi.waitFor(() => expect(reports).toHaveLength(1));
        expect(reports[0].droppedEvents.evaluatedConfig).toBe(1);
      });

      test("sends the next report 1,000 milliseconds after the previous one when the flush interval is 1,000", async () => {
        vi.useFakeTimers();
        const client = createClient("sdk-key", { logger, telemetry: { flushInterval: 1_000 } });
        await client.initialize();
        client.getValue("greeting", "in-code default");
        await vi.advanceTimersByTimeAsync(5_000);
        client.getValue("greeting", "in-code default");

        await vi.advanceTimersByTimeAsync(999);

        expect(reports).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);

        expect(reports).toHaveLength(2);
        client.dispose();
      });

      test("sends the next report 30,000 milliseconds after the previous one when the flush interval is left out", async () => {
        vi.useFakeTimers();
        const client = createClient("sdk-key", { logger });
        await client.initialize();
        client.getValue("greeting", "in-code default");
        await vi.advanceTimersByTimeAsync(5_000);
        client.getValue("greeting", "in-code default");

        await vi.advanceTimersByTimeAsync(29_999);

        expect(reports).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);

        expect(reports).toHaveLength(2);
        client.dispose();
      });
    });
  });

  describe("server payload fields the SDK does not read", () => {
    const greeting = (servedValue: string) => ({
      id: "00000000-0000-0000-0000-0000000000aa",
      key: "greeting",
      type: "string",
      variations: [],
      target: {
        environmentId: "10000000-0000-0000-0000-000000000000",
        defaultValue: "hello",
        defaultValueId: "value-id-1",
        rules: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            order: 0,
            type: "conditional",
            target: "value",
            value: servedValue,
            valueId: "value-id-2",
            conditions: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                kind: "attribute",
                attribute: "identifier",
                trait: null,
                operator: "=",
                targetType: "text",
                targetValues: ["10"],
              },
              {
                id: "55555555-5555-4555-8555-555555555555",
                kind: "attribute",
                attribute: "traits",
                trait: "/plan",
                operator: "is one of",
                targetType: "text",
                targetValues: ["pro", "enterprise"],
              },
            ],
          },
        ],
      },
    });

    const set = (kind: "full" | "delta", servedValue: string) => ({
      payloadVersion: 1,
      kind,
      environmentId: "10000000-0000-0000-0000-000000000000",
      projectId: "20000000-0000-0000-0000-000000000000",
      configs: { greeting: greeting(servedValue) },
    });

    test("evaluates a full set and a delta whose conditions carry kind and whose set carries payloadVersion as before", async () => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(message(set("full", "bonjour")));
              setTimeout(() => controller.enqueue(message(set("delta", "salut"))), 10);
            },
          });
          return buildResponse(stream);
        }),
      );
      const receivedValues: string[] = [];

      const client = createClient("sdk-key", { logger });
      client.watch("greeting", "in-code-default", (value: string) => receivedValues.push(value), {
        id: "10",
        traits: { plan: "pro" },
      });
      await client.initialize();

      await vi.waitFor(() => expect(receivedValues).toEqual(["bonjour", "salut"]));
      expect(client.getValue("greeting", "in-code-default", { id: "10", traits: { plan: "free" } })).toBe(
        "hello",
      );
      expect(client.getValue("greeting", "in-code-default", { id: "20", traits: { plan: "pro" } })).toBe(
        "hello",
      );
      client.dispose();
    });
  });

  describe("segments", () => {
    const ACME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const acmeMembers = {
      [ACME]: {
        groups: [
          [
            {
              id: "g0c0",
              kind: "attribute",
              attribute: "traits",
              trait: "/email",
              operator: "ends with any of",
              targetType: "text",
              targetValues: ["@acme.com"],
            },
          ],
        ],
      },
    };
    const greetingForMembers = (servedValue: string) => ({
      id: "00000000-0000-0000-0000-0000000000bb",
      key: "greeting",
      type: "string",
      variations: [],
      target: {
        environmentId: "10000000-0000-0000-0000-000000000000",
        defaultValue: "hello",
        defaultValueId: "value-id-1",
        rules: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            order: 0,
            type: "conditional",
            target: "value",
            value: servedValue,
            valueId: "value-id-2",
            conditions: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                kind: "segment",
                operator: "in",
                segmentId: ACME,
              },
            ],
          },
        ],
      },
    });
    const set = (kind: "full" | "delta", servedValue: string, segments: object | undefined) => ({
      payloadVersion: 1,
      kind,
      environmentId: "10000000-0000-0000-0000-000000000000",
      projectId: "20000000-0000-0000-0000-000000000000",
      configs: { greeting: greetingForMembers(servedValue) },
      ...(segments === undefined ? {} : { segments }),
    });
    const streaming = (...sets: object[]) => {
      server.use(
        http.post(SSE_URL, async () => {
          const stream = new ReadableStream({
            start(controller) {
              sets.forEach((payload, index) =>
                setTimeout(() => controller.enqueue(message(payload)), index * 10),
              );
            },
          });
          return buildResponse(stream);
        }),
      );
    };
    const member = { id: "10", traits: { email: "ann@acme.com" } };
    const outsider = { id: "20", traits: { email: "bob@other.com" } };

    test("evaluates a segment condition against the segments a full set carries", async () => {
      streaming(set("full", "bonjour", acmeMembers));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("greeting", "in-code-default", member)).toBe("bonjour");
      expect(client.getValue("greeting", "in-code-default", outsider)).toBe("hello");
      expect(client.getAllConfigs({ context: member })["greeting"]?.value).toBe("bonjour");
      client.dispose();
    });

    test("keeps the segments it holds across a delta that carries none of them", async () => {
      streaming(set("full", "bonjour", acmeMembers), set("delta", "salut", {}));
      const receivedValues: string[] = [];
      const client = createClient("sdk-key", { logger });
      client.watch("greeting", "in-code-default", (value: string) => receivedValues.push(value), member);
      await client.initialize();

      await vi.waitFor(() => expect(receivedValues).toEqual(["bonjour", "salut"]));
      expect(client.getValue("greeting", "in-code-default", member)).toBe("salut");
      client.dispose();
    });

    test("adds the segments a delta carries to the ones it holds", async () => {
      const BETA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const betaMembers = {
        [BETA]: {
          groups: [
            [
              {
                id: "g0c0",
                kind: "attribute",
                attribute: "traits",
                trait: "/email",
                operator: "ends with any of",
                targetType: "text",
                targetValues: ["@beta.com"],
              },
            ],
          ],
        },
      };
      const betaRule = {
        ...greetingForMembers("ciao"),
        key: "farewell",
        id: "00000000-0000-0000-0000-0000000000cc",
        target: {
          ...greetingForMembers("ciao").target,
          rules: [
            {
              id: "66666666-6666-4666-8666-666666666666",
              order: 0,
              type: "conditional",
              target: "value",
              value: "ciao",
              valueId: "value-id-3",
              conditions: [
                {
                  id: "77777777-7777-4777-8777-777777777777",
                  kind: "segment",
                  operator: "in",
                  segmentId: BETA,
                },
              ],
            },
          ],
        },
      };
      streaming(set("full", "bonjour", acmeMembers), {
        ...set("delta", "bonjour", betaMembers),
        configs: { farewell: betaRule },
      });
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      await vi.waitFor(() =>
        expect(
          client.getValue("farewell", "in-code-default", { id: "30", traits: { email: "cat@beta.com" } }),
        ).toBe("ciao"),
      );
      expect(client.getValue("greeting", "in-code-default", member)).toBe("bonjour");
      client.dispose();
    });

    test("drops the segments a full set no longer carries", async () => {
      streaming(set("full", "bonjour", acmeMembers), set("full", "salut", undefined));
      const receivedValues: string[] = [];
      const client = createClient("sdk-key", { logger });
      client.watch("greeting", "in-code-default", (value: string) => receivedValues.push(value), member);
      await client.initialize();

      await vi.waitFor(() => expect(receivedValues).toEqual(["bonjour", "hello"]));
      expect(client.getValue("greeting", "in-code-default", member)).toBe("hello");
      client.dispose();
    });

    const otherMembers = {
      [ACME]: {
        groups: [
          [
            {
              id: "g0c0",
              kind: "attribute",
              attribute: "traits",
              trait: "/email",
              operator: "ends with any of",
              targetType: "text",
              targetValues: ["@other.com"],
            },
          ],
        ],
      },
    };
    const farewellForEveryone = {
      ...greetingForMembers("ciao"),
      id: "00000000-0000-0000-0000-0000000000cc",
      key: "farewell",
      target: { ...greetingForMembers("ciao").target, defaultValue: "bye", rules: [] },
    };
    const BETA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const welcomeForBetaMembers = {
      ...greetingForMembers("welcome"),
      id: "00000000-0000-0000-0000-0000000000dd",
      key: "welcome",
      target: {
        ...greetingForMembers("welcome").target,
        rules: [
          {
            ...greetingForMembers("welcome").target.rules[0],
            conditions: [
              {
                id: "55555555-5555-4555-8555-555555555555",
                kind: "segment",
                operator: "in",
                segmentId: BETA,
              },
            ],
          },
        ],
      },
    };

    test("calls the watchers of the configs whose rules use a segment that a delta carries without them", async () => {
      streaming(
        {
          ...set("full", "bonjour", { ...acmeMembers, [BETA]: acmeMembers[ACME] }),
          configs: {
            greeting: greetingForMembers("bonjour"),
            farewell: farewellForEveryone,
            welcome: welcomeForBetaMembers,
          },
        },
        { ...set("delta", "bonjour", otherMembers), configs: {} },
      );
      const updates: { keys: string[]; removedKeys: string[] }[] = [];
      const greetings: string[] = [];
      const farewells: string[] = [];
      const welcomes: string[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("greeting", "in-code-default", (value: string) => greetings.push(value), member);
      client.watch("farewell", "in-code-default", (value: string) => farewells.push(value), member);
      client.watch("welcome", "in-code-default", (value: string) => welcomes.push(value), member);
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(updates[1]).toEqual({ keys: ["greeting"], removedKeys: [] });
      expect(greetings).toEqual(["bonjour", "hello"]);
      expect(farewells).toEqual(["bye"]);
      expect(welcomes).toEqual(["welcome"]);
      client.dispose();
    });

    test("lists a config once when a delta carries it together with a segment its rules use", async () => {
      streaming(set("full", "bonjour", acmeMembers), set("delta", "salut", otherMembers));
      const updates: { keys: string[]; removedKeys: string[] }[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(updates[1]).toEqual({ keys: ["greeting"], removedKeys: [] });
      client.dispose();
    });
  });

  describe("context kinds", () => {
    type TelemetryReport = {
      discreteEvents: { capturedContexts: unknown[] };
      aggregatedEvents: {
        evaluatedConfig: unknown[];
        invalidContext: { count: number; event: { reason: string; kindSample?: string } }[];
      };
    };

    const greetingForContext42 = {
      id: "11111111-1111-4111-8111-111111111111",
      key: "greeting",
      type: "string",
      variations: [],
      target: {
        environmentId: "10000000-0000-0000-0000-000000000000",
        defaultValue: "hello everyone",
        rules: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            order: 0,
            type: "conditional",
            target: "value",
            value: "hello 42",
            conditions: [
              {
                id: "44444444-4444-4444-8444-444444444444",
                attribute: "identifier",
                operator: "equals",
                targetType: "text",
                targetValues: ["42"],
              },
            ],
          },
        ],
      },
    };

    const streaming = (configs: Record<string, unknown>, ...deltaConfigs: Record<string, unknown>[]) =>
      server.use(
        http.post(SSE_URL, () =>
          buildResponse(
            new ReadableStream({
              start(controller) {
                const bundle = (kind: string, bundleConfigs: Record<string, unknown>) =>
                  message({
                    environmentId: "10000000-0000-0000-0000-000000000000",
                    projectId: "20000000-0000-0000-0000-000000000000",
                    kind,
                    configs: bundleConfigs,
                  });
                controller.enqueue(bundle("full", configs));
                deltaConfigs.forEach((delta) => controller.enqueue(bundle("delta", delta)));
              },
            }),
          ),
        ),
      );

    let loggedErrors: unknown[][];
    let reports: TelemetryReport[];
    const errorRecordingLogger = () => ({
      ...createStubbedLogger(),
      error: (...args: unknown[]) => {
        loggedErrors.push(args);
      },
    });

    beforeEach(() => {
      loggedErrors = [];
      reports = [];
      server.use(
        http.post(TELEMETRY_URL, async ({ request }) => {
          reports.push((await request.json()) as TelemetryReport);
          return new Response(null, { status: 204 });
        }),
      );
    });

    const reportSentOnDispose = async (client: { dispose(): void }): Promise<TelemetryReport> => {
      client.dispose();
      return vi.waitFor(() => {
        const [report] = reports;
        if (!report) {
          throw new Error("No telemetry report was sent yet");
        }
        return report;
      });
    };

    test("evaluates a context whose kind has an uppercase letter as if no context was supplied", async () => {
      streaming({ greeting: greetingForContext42 });
      const client = createClient("sdk-key", { logger: errorRecordingLogger() });
      await client.initialize();
      const evaluations: unknown[] = [];
      client.on("configEvaluated", ({ evaluation }) => evaluations.push(evaluation));

      const greeting = client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });

      expect(greeting).toBe("hello everyone");
      await vi.waitFor(() => expect(evaluations).toHaveLength(1));
      expect(evaluations[0]).toEqual({
        key: "greeting",
        value: "hello everyone",
        isDefaultValue: false,
        reason: "found-match",
      });
      expect(loggedErrors).toEqual([[expect.stringContaining("'Tenant'")]]);
      client.dispose();
    });

    test("evaluates a context whose kind is empty as if no context was supplied", async () => {
      streaming({ greeting: greetingForContext42 });
      const client = createClient("sdk-key", { logger: errorRecordingLogger() });
      await client.initialize();
      const evaluations: unknown[] = [];
      client.on("configEvaluated", ({ evaluation }) => evaluations.push(evaluation));

      const greeting = client.getValue("greeting", "in-code default", { id: "42", kind: "" });

      expect(greeting).toBe("hello everyone");
      await vi.waitFor(() => expect(evaluations).toHaveLength(1));
      expect(evaluations[0]).toEqual({
        key: "greeting",
        value: "hello everyone",
        isDefaultValue: false,
        reason: "found-match",
      });
      expect(loggedErrors).toEqual([[expect.stringContaining("''")]]);
      client.dispose();
    });

    test("evaluates a context whose kind has 65 characters as if no context was supplied", async () => {
      streaming({ greeting: greetingForContext42 });
      const client = createClient("sdk-key", { logger: errorRecordingLogger() });
      await client.initialize();
      const evaluations: unknown[] = [];
      client.on("configEvaluated", ({ evaluation }) => evaluations.push(evaluation));

      const greeting = client.getValue("greeting", "in-code default", { id: "42", kind: "d".repeat(65) });

      expect(greeting).toBe("hello everyone");
      await vi.waitFor(() => expect(evaluations).toHaveLength(1));
      expect(evaluations[0]).toEqual({
        key: "greeting",
        value: "hello everyone",
        isDefaultValue: false,
        reason: "found-match",
      });
      expect(loggedErrors).toEqual([[expect.stringContaining(`'${"d".repeat(65)}'`)]]);
      client.dispose();
    });

    test("evaluates a context whose kind has surrounding spaces as if no context was supplied", async () => {
      streaming({ greeting: greetingForContext42 });
      const client = createClient("sdk-key", { logger: errorRecordingLogger() });
      await client.initialize();
      const evaluations: unknown[] = [];
      client.on("configEvaluated", ({ evaluation }) => evaluations.push(evaluation));

      const greeting = client.getValue("greeting", "in-code default", { id: "42", kind: " device " });

      expect(greeting).toBe("hello everyone");
      await vi.waitFor(() => expect(evaluations).toHaveLength(1));
      expect(evaluations[0]).toEqual({
        key: "greeting",
        value: "hello everyone",
        isDefaultValue: false,
        reason: "found-match",
      });
      expect(loggedErrors).toEqual([[expect.stringContaining("' device '")]]);
      client.dispose();
    });

    test("evaluates a context with an invalid kind before initialization with the no-context reason", async () => {
      const client = createClient("sdk-key", { logger });
      const evaluations: unknown[] = [];
      client.on("configEvaluated", ({ evaluation }) => evaluations.push(evaluation));

      const greeting = client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });

      expect(greeting).toBe("in-code default");
      await vi.waitFor(() => expect(evaluations).toHaveLength(1));
      expect(evaluations[0]).toEqual({
        key: "greeting",
        value: "in-code default",
        isDefaultValue: true,
        reason: "client-not-ready",
      });
      client.dispose();
    });

    test("re-evaluates a watcher whose context has an invalid kind as if no context was supplied", async () => {
      streaming({ greeting: greetingForContext42 });
      const greetings: string[] = [];
      const client = createClient("sdk-key", { logger });
      client.watch("greeting", "in-code default", (value: string) => greetings.push(value), {
        id: "42",
        kind: "Tenant",
      });

      await client.initialize();

      expect(greetings).toEqual(["hello everyone"]);
      client.dispose();
    });

    test("reads all configs for a context with an invalid kind as if no context was supplied", async () => {
      streaming({ greeting: greetingForContext42 });
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const configs = client.getAllConfigs({ context: { id: "42", kind: "Tenant" } });

      expect(configs["greeting"]?.value).toBe("hello everyone");
      client.dispose();
    });

    describe("kind conditions and percentage buckets", () => {
      const greetingForDevices = {
        ...greetingForContext42,
        target: {
          ...greetingForContext42.target,
          rules: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              order: 0,
              type: "conditional",
              target: "value",
              value: "hello device",
              conditions: [
                {
                  id: "44444444-4444-4444-8444-444444444444",
                  attribute: "kind",
                  operator: "equals",
                  targetType: "text",
                  targetValues: ["device"],
                },
              ],
            },
          ],
        },
      };
      const greetingInTenEqualShares = {
        ...greetingForContext42,
        target: {
          ...greetingForContext42.target,
          rules: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              order: 0,
              type: "percentage",
              target: "percentage",
              percentages: Array.from({ length: 10 }, (_, share) => ({
                id: `55555555-5555-4555-8555-55555555555${share}`,
                value: `${share}`,
                percentage: 10,
              })),
            },
          ],
        },
      };

      test("serves a rule whose kind condition equals device to a device context", async () => {
        streaming({ greeting: greetingForDevices });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        const greeting = client.getValue("greeting", "in-code default", { id: "42", kind: "device" });

        expect(greeting).toBe("hello device");
        client.dispose();
      });

      test("does not serve a rule whose kind condition equals device to a context without a kind", async () => {
        streaming({ greeting: greetingForDevices });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        const greeting = client.getValue("greeting", "in-code default", { id: "42" });

        expect(greeting).toBe("hello everyone");
        client.dispose();
      });

      test("assigns a context without a kind the share its identifier and the config id hash to", async () => {
        streaming({ greeting: { ...greetingInTenEqualShares, id: "00000000-0000-0000-0000-000000000001" } });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        const share = client.getValue("greeting", "in-code default", { id: "abc" });

        expect(share).toBe("6");
        client.dispose();
      });

      test("assigns a device context the share its identifier, the config id and its kind hash to", async () => {
        streaming({ greeting: greetingInTenEqualShares });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        const share = client.getValue("greeting", "in-code default", { id: "user-1", kind: "device" });

        expect(share).toBe("5");
        client.dispose();
      });

      test("serves a device context without an identifier the default targeting rule value instead of a share", async () => {
        streaming({ greeting: greetingInTenEqualShares });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        const greeting = client.getValue("greeting", "in-code default", { kind: "device" });

        expect(greeting).toBe("hello everyone");
        client.dispose();
      });
    });

    describe("invalid kind logging", () => {
      test("logs a repeated invalid kind once per telemetry flush interval", async () => {
        streaming({ greeting: greetingForContext42 });
        vi.useFakeTimers();
        const client = createClient("sdk-key", { logger: errorRecordingLogger() });
        await client.initialize();

        client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });
        client.getValue("greeting", "in-code default", { id: "43", kind: "Tenant" });

        expect(loggedErrors).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(5_000);
        client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });

        expect(loggedErrors).toHaveLength(2);
        client.dispose();
      });

      test("logs a repeated invalid kind once during a telemetry pause", async () => {
        vi.spyOn(Math, "random").mockReturnValue(0);
        server.use(http.post(TELEMETRY_URL, () => new Response(null, { status: 401 })));
        streaming({ greeting: greetingForContext42 });
        vi.useFakeTimers();
        const client = createClient("sdk-key", {
          logger: errorRecordingLogger(),
          telemetry: { flushInterval: 10_000 },
        });
        await client.initialize();
        client.getValue("greeting", "in-code default", { id: "42" });
        await vi.advanceTimersByTimeAsync(5_000);

        client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });
        await vi.advanceTimersByTimeAsync(29_999);
        client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });

        expect(loggedErrors).toEqual([[expect.stringContaining("'Tenant'")]]);
        client.dispose();
      });

      test("logs a repeated invalid kind again once the telemetry pause is over", async () => {
        vi.spyOn(Math, "random").mockReturnValue(0);
        server.use(http.post(TELEMETRY_URL, () => new Response(null, { status: 401 })));
        streaming({ greeting: greetingForContext42 });
        vi.useFakeTimers();
        const client = createClient("sdk-key", { logger: errorRecordingLogger() });
        await client.initialize();
        client.getValue("greeting", "in-code default", { id: "42" });
        await vi.advanceTimersByTimeAsync(5_000);

        client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });
        await vi.advanceTimersByTimeAsync(30_000);
        client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });

        expect(loggedErrors).toEqual([
          [expect.stringContaining("'Tenant'")],
          [expect.stringContaining("'Tenant'")],
        ]);
        client.dispose();
      });

      test("logs one more error without a kind and then stops logging new invalid kinds once 20 were logged in an interval", async () => {
        streaming({ greeting: greetingForContext42 });
        const client = createClient("sdk-key", { logger: errorRecordingLogger() });
        await client.initialize();
        for (let index = 1; index <= 20; index++) {
          client.getValue("greeting", "in-code default", { id: "42", kind: `Kind-${index}` });
        }

        client.getValue("greeting", "in-code default", { id: "42", kind: "Kind-21" });
        client.getValue("greeting", "in-code default", { id: "42", kind: "Kind-22" });

        expect(loggedErrors).toHaveLength(21);
        expect(loggedErrors[20]).toEqual([expect.not.stringContaining("Kind-")]);
        client.dispose();
      });
    });

    describe("telemetry and the connection", () => {
      test("emits no connectionError when a telemetry report is rejected", async () => {
        let telemetryReports = 0;
        server.use(
          http.post(TELEMETRY_URL, () => {
            telemetryReports++;
            return new Response(null, { status: 401 });
          }),
        );
        streaming({ greeting: greetingForContext42 });
        vi.useFakeTimers();
        const client = createClient("sdk-key", { logger });
        const connectionErrors = vi.fn();
        client.on("connectionError", connectionErrors);
        await client.initialize();
        client.getValue("greeting", "in-code default", { id: "42" });

        await vi.advanceTimersByTimeAsync(5_000);

        expect({ telemetryReports, connectionErrors: connectionErrors.mock.calls.length }).toEqual({
          telemetryReports: 1,
          connectionErrors: 0,
        });
        client.dispose();
      });

      test("stays ready when a telemetry report is rejected", async () => {
        server.use(http.post(TELEMETRY_URL, () => new Response(null, { status: 401 })));
        streaming({ greeting: greetingForContext42 });
        vi.useFakeTimers();
        const client = createClient("sdk-key", { logger });
        await client.initialize();
        client.getValue("greeting", "in-code default", { id: "42" });

        await vi.advanceTimersByTimeAsync(5_000);

        expect(client.isReady).toBe(true);
        client.dispose();
      });

      test("reports telemetry after a rejected poll", async () => {
        let telemetryReports = 0;
        server.use(
          http.post(POLLING_URL, () => new Response("Unauthorized", { status: 401 })),
          http.post(TELEMETRY_URL, () => {
            telemetryReports++;
            return new Response(null, { status: 204 });
          }),
        );
        vi.useFakeTimers();
        const client = createClient("sdk-key", {
          logger,
          connection: { mode: "polling", pollingInterval: 60 },
        });
        await client.initialize();
        client.getValue("greeting", "in-code default", { id: "42" });

        await vi.advanceTimersByTimeAsync(5_000);

        expect(telemetryReports).toBe(1);
        client.dispose();
      });
    });

    describe("invalid kind telemetry", () => {
      test("counts one invalid submission per evaluation supplied an invalid context", async () => {
        streaming({ greeting: greetingForContext42 });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        client.getValue("greeting", "in-code default", { id: "42", kind: "Tenant" });
        client.getValue("greeting", "in-code default", { id: "43", kind: "Tenant" });

        const report = await reportSentOnDispose(client);
        expect(report.aggregatedEvents.invalidContext).toEqual([
          expect.objectContaining({
            count: 2,
            event: { reason: "invalid-context-kind", kindSample: "Tenant" },
          }),
        ]);
      });

      test("counts each watcher re-evaluation supplied an invalid context", async () => {
        streaming({ greeting: greetingForContext42 }, { greeting: greetingForContext42 });
        const greetings: string[] = [];
        const client = createClient("sdk-key", { logger });
        client.watch("greeting", "in-code default", (value: string) => greetings.push(value), {
          id: "42",
          kind: "Tenant",
        });
        await client.initialize();
        await vi.waitFor(() => expect(greetings).toHaveLength(2));

        const report = await reportSentOnDispose(client);

        expect(report.aggregatedEvents.invalidContext).toEqual([
          expect.objectContaining({
            count: 2,
            event: { reason: "invalid-context-kind", kindSample: "Tenant" },
          }),
        ]);
      });

      test("counts a read of all configs once per call", async () => {
        streaming({
          greeting: greetingForContext42,
          farewell: { ...greetingForContext42, id: "22222222-2222-4222-8222-222222222222", key: "farewell" },
        });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        client.getAllConfigs({ context: { id: "42", kind: "Tenant" } });

        const report = await reportSentOnDispose(client);
        expect(report.aggregatedEvents.invalidContext).toEqual([
          expect.objectContaining({
            count: 1,
            event: { reason: "invalid-context-kind", kindSample: "Tenant" },
          }),
        ]);
      });

      test("sends a report holding only invalid context submissions", async () => {
        streaming({ greeting: greetingForContext42 });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        client.getAllConfigs({ context: { id: "42", kind: "Tenant" } });

        const report = await reportSentOnDispose(client);
        expect(report.aggregatedEvents.evaluatedConfig).toEqual([]);
        expect(report.aggregatedEvents.invalidContext).toHaveLength(1);
      });

      test("reports the first 128 characters of a longer invalid kind as its sample", async () => {
        streaming({ greeting: greetingForContext42 });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        client.getValue("greeting", "in-code default", { id: "42", kind: "D".repeat(200) });

        const report = await reportSentOnDispose(client);
        expect(report.aggregatedEvents.invalidContext[0]?.event.kindSample).toBe("D".repeat(128));
      });

      test("reports an evaluation supplied an invalid context without the context's identifier, name or traits", async () => {
        streaming({ greeting: greetingForContext42 });
        const client = createClient("sdk-key", { logger });
        await client.initialize();

        client.getValue("greeting", "in-code default", {
          id: "context-identifier-42",
          name: "Ada Lovelace",
          traits: { email: "ada@example.com" },
          kind: "Tenant",
        });

        const report = await reportSentOnDispose(client);
        expect(report.aggregatedEvents.evaluatedConfig).toHaveLength(1);
        expect(report.discreteEvents.capturedContexts).toEqual([]);
        expect(JSON.stringify(report)).not.toContain("context-identifier-42");
        expect(JSON.stringify(report)).not.toContain("Ada Lovelace");
        expect(JSON.stringify(report)).not.toContain("ada@example.com");
      });
    });

    describe("context size limits", () => {
      const greetingForEnterprise = {
        ...greetingForContext42,
        target: {
          ...greetingForContext42.target,
          rules: [
            {
              ...greetingForContext42.target.rules[0],
              value: "hello enterprise",
              conditions: [
                {
                  id: "44444444-4444-4444-8444-444444444444",
                  attribute: "traits",
                  trait: "/plan",
                  operator: "equals",
                  targetType: "text",
                  targetValues: ["enterprise"],
                },
              ],
            },
          ],
        },
      };

      const identifierOf257Characters = "7".repeat(257);
      const greetingForTheLongIdentifier = {
        ...greetingForContext42,
        target: {
          ...greetingForContext42.target,
          rules: [
            {
              ...greetingForContext42.target.rules[0],
              value: "hello long identifier",
              conditions: [
                {
                  id: "44444444-4444-4444-8444-444444444444",
                  attribute: "identifier",
                  operator: "equals",
                  targetType: "text",
                  targetValues: [identifierOf257Characters],
                },
              ],
            },
          ],
        },
      };

      test("evaluates a context with traits of 65,537 bytes of JSON with those traits, reports traits-too-large and does not capture the context", async () => {
        const emptyNoteJsonBytes = JSON.stringify({ plan: "enterprise", note: "" }).length;
        const traits = { plan: "enterprise", note: "x".repeat(65_537 - emptyNoteJsonBytes) };
        streaming({ greeting: greetingForEnterprise });
        const client = createClient("sdk-key", { logger: errorRecordingLogger() });
        await client.initialize();

        const greeting = client.getValue("greeting", "in-code default", { id: "42", traits });

        expect(greeting).toBe("hello enterprise");
        expect(loggedErrors).toEqual([]);
        const report = await reportSentOnDispose(client);
        expect(report.discreteEvents.capturedContexts).toEqual([]);
        expect(report.aggregatedEvents.invalidContext).toEqual([
          expect.objectContaining({ count: 1, event: { reason: "traits-too-large" } }),
        ]);
        expect(report.aggregatedEvents.evaluatedConfig).toEqual([
          expect.objectContaining({
            count: 1,
            event: expect.objectContaining({ contextId: "42", evaluatedValue: { value: "hello enterprise" } }),
          }),
        ]);
      });

      test("evaluates with a context over the identifier limit, logs nothing, and reports the evaluation without capturing the context", async () => {
        streaming({ greeting: greetingForTheLongIdentifier });
        const client = createClient("sdk-key", { logger: errorRecordingLogger() });
        await client.initialize();

        const greeting = client.getValue("greeting", "in-code default", { id: identifierOf257Characters });

        expect(greeting).toBe("hello long identifier");
        expect(loggedErrors).toEqual([]);
        const report = await reportSentOnDispose(client);
        expect(report.discreteEvents.capturedContexts).toEqual([]);
        expect(report.aggregatedEvents.invalidContext).toEqual([
          expect.objectContaining({ count: 1, event: { reason: "identifier-too-long" } }),
        ]);
        expect(report.aggregatedEvents.evaluatedConfig).toEqual([
          expect.objectContaining({
            count: 1,
            event: expect.objectContaining({
              contextId: identifierOf257Characters,
              evaluatedValue: { value: "hello long identifier" },
            }),
          }),
        ]);
      });
    });
  });
});
