import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { commands } from "vitest/browser";
import type {
  ConfigDirectorClient,
  ConfigDirectorClientOptions,
  ConfigDirectorContext,
  ConfigSet,
  InstanceIdStorage,
  InternalClientOptions,
  Transport,
} from "../src";
import { DefaultConfigDirectorClient } from "../src";
import { type TelemetryClient } from "../src";
import {
  SSE_URL,
  POLL_URL,
  RecordingTransport,
  sleep,
  captureUnhandledRejections,
  createCapturingLogger,
  createStubbedLogger,
  deferred,
  waitOnTheRealClock,
  sleepOnTheRealClock,
  type Deferred,
} from "./helpers";

const logger = createStubbedLogger();
const telemetryClient: TelemetryClient = {
  updateContext: vi.fn(async () => {}),
  evaluatedConfig: vi.fn(),
  recordInvalidContextKind: vi.fn(),
  recordContextOverSizeLimit: vi.fn(),
  trackedEvent: vi.fn(),
  close: vi.fn(async () => {}),
};

const createClient = (
  clientSdkKey: string,
  clientOptions?: ConfigDirectorClientOptions | undefined,
  internalClientOptions?: InternalClientOptions,
) => {
  return new DefaultConfigDirectorClient(
    () => telemetryClient,
    clientSdkKey,
    { sdkName: "test-sdk", sdkVersion: "1.2.0" },
    clientOptions,
    internalClientOptions,
  );
};

const INSTANCE_ID_STORAGE_KEY = "configdirector-sdk:instance-id";
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const buildPayload = (kind: "full" | "delta", configs: object = {}, lastUpdateTimestamp?: string) => ({
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind,
  configs,
  ...(lastUpdateTimestamp != null
    ? { timestamp: lastUpdateTimestamp }
    : { timestamp: new Date().toISOString() }),
});

const full = (configs: object = {}, lastUpdateTimestamp?: string) =>
  buildPayload("full", configs, lastUpdateTimestamp);

const delta = (configs: object, lastUpdateTimestamp?: string) =>
  buildPayload("delta", configs, lastUpdateTimestamp);

describe("ConfigDirectorClient", () => {
  let client: ConfigDirectorClient;

  beforeAll(async () => {
    await commands.mswSetup();
  });

  afterEach(() => {
    client?.dispose();
  });

  afterAll(async () => {
    await commands.mswTeardown();
  });

  test("establishes a valid connection on initialize", async () => {
    await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
    client = createClient("sdk-key", { logger });
    await client.initialize();

    const payloads = await commands.mswGetPayloads();
    const requestJson = payloads[0] as any;
    expect(requestJson).toMatchObject(expect.objectContaining({ clientSdkKey: "sdk-key" }));
    expect(requestJson?.givenContext).toEqual({});
    expect(requestJson?.metaContext).toMatchObject(
      expect.objectContaining({
        sdkName: "test-sdk",
        sdkVersion: "1.2.0",
        userAgent: expect.stringContaining("Mozilla"),
        host: location.host,
      }),
    );
  });

  test("reuses the instance id persisted in localStorage across client instances", async () => {
    localStorage.removeItem("configdirector-sdk:instance-id");
    await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);

    const firstClient = createClient("sdk-key", { logger });
    await firstClient.initialize();
    const secondClient = createClient("sdk-key", { logger });
    await secondClient.initialize();

    const payloads = (await commands.mswGetPayloads()) as any[];
    expect(payloads[0]?.instanceId).toEqual(expect.any(String));
    expect(payloads[0]).not.toHaveProperty("ephemeral");
    expect(payloads[1]?.instanceId).toBe(payloads[0]?.instanceId);
    expect(payloads[1]).not.toHaveProperty("ephemeral");
    expect(JSON.parse(localStorage.getItem("configdirector-sdk:instance-id") as string)).toMatchObject({
      id: payloads[0]?.instanceId,
    });

    firstClient.dispose();
    secondClient.dispose();
    localStorage.removeItem("configdirector-sdk:instance-id");
  });

  describe("client session", () => {
    const pendingForever = <T>() => new Promise<T>(() => {});

    beforeEach(() => {
      localStorage.removeItem(INSTANCE_ID_STORAGE_KEY);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      localStorage.removeItem(INSTANCE_ID_STORAGE_KEY);
    });

    test("defers the connection and telemetry until an asynchronous storage answers, then connects with the stored instance id", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);
      const firstClient = createClient("sdk-key", { logger });
      await firstClient.initialize();
      const storedRecord = localStorage.getItem(INSTANCE_ID_STORAGE_KEY) as string;
      const read = deferred<string | null>();
      const storage: InstanceIdStorage = { getItem: () => read.promise, setItem: vi.fn(async () => {}) };
      const telemetryContextUpdates = vi.mocked(telemetryClient.updateContext).mock.calls.length;

      const secondClient = createClient("sdk-key", { logger }, { instanceIdStorage: storage });
      const initialization = secondClient.initialize();
      await sleep(100);

      expect(await commands.mswGetPayloads()).toHaveLength(1);
      expect(vi.mocked(telemetryClient.updateContext).mock.calls).toHaveLength(telemetryContextUpdates);

      read.resolve(storedRecord);
      await initialization;

      const payloads = (await commands.mswGetPayloads()) as any[];
      expect(payloads).toHaveLength(2);
      expect(payloads[1]?.instanceId).toBe(payloads[0]?.instanceId);
      expect(payloads[1]).not.toHaveProperty("ephemeral");
      expect(vi.mocked(telemetryClient.updateContext).mock.calls).toHaveLength(telemetryContextUpdates + 1);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(secondClient.isReady).toBe(true);

      firstClient.dispose();
      secondClient.dispose();
    });

    test("connects with an ephemeral instance id when the storage has not answered after one second, and keeps it", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);
      const storage: InstanceIdStorage = { getItem: () => pendingForever(), setItem: vi.fn(async () => {}) };

      client = createClient("sdk-key", { logger }, { instanceIdStorage: storage });
      await client.initialize();
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      const payloads = (await commands.mswGetPayloads()) as any[];
      expect(payloads).toHaveLength(2);
      expect(payloads[0]).toMatchObject({
        instanceId: expect.stringMatching(UUID_V4_PATTERN),
        ephemeral: true,
      });
      expect(payloads[1]).toMatchObject({ instanceId: payloads[0]?.instanceId, ephemeral: true });
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(client.isReady).toBe(true);
    });

    test("connects with an ephemeral instance id when the storage read fails", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      const storage: InstanceIdStorage = {
        getItem: async () => {
          throw new Error("storage unavailable");
        },
        setItem: vi.fn(async () => {}),
      };

      client = createClient("sdk-key", { logger }, { instanceIdStorage: storage });
      await client.initialize();

      const payloads = (await commands.mswGetPayloads()) as any[];
      expect(payloads[0]).toMatchObject({
        instanceId: expect.stringMatching(UUID_V4_PATTERN),
        ephemeral: true,
      });
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(client.isReady).toBe(true);
    });

    test("connects with an ephemeral instance id when the storage write fails", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      const storage: InstanceIdStorage = {
        getItem: async () => null,
        setItem: async () => {
          throw new Error("disk full");
        },
      };

      client = createClient("sdk-key", { logger }, { instanceIdStorage: storage });
      await client.initialize();

      const payloads = (await commands.mswGetPayloads()) as any[];
      expect(payloads[0]).toMatchObject({
        instanceId: expect.stringMatching(UUID_V4_PATTERN),
        ephemeral: true,
      });
      expect(client.isReady).toBe(true);
    });

    test("connects with an ephemeral instance id when localStorage is unavailable", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      vi.stubGlobal("localStorage", undefined);

      client = createClient("sdk-key", { logger });
      await client.initialize();

      const payloads = (await commands.mswGetPayloads()) as any[];
      expect(payloads[0]).toMatchObject({
        instanceId: expect.stringMatching(UUID_V4_PATTERN),
        ephemeral: true,
      });
      expect(client.isReady).toBe(true);
    });

    test("sends the ephemeral flag on polling requests when the instance id is not storage-backed", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });
      const storage: InstanceIdStorage = { getItem: () => pendingForever(), setItem: vi.fn(async () => {}) };

      client = createClient(
        "sdk-key",
        { logger, connection: { mode: "polling" } },
        { instanceIdStorage: storage },
      );
      await client.initialize();

      const payloads = (await commands.mswGetPayloads()) as any[];
      expect(payloads[0]).toMatchObject({
        instanceId: expect.stringMatching(UUID_V4_PATTERN),
        ephemeral: true,
      });
      expect(client.isReady).toBe(true);
    });

    test("does not open a streaming connection when the client is disposed before its session resolves", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      const read = deferred<string | null>();
      const storage: InstanceIdStorage = { getItem: () => read.promise, setItem: vi.fn(async () => {}) };

      client = createClient("sdk-key", { logger }, { instanceIdStorage: storage });
      const initialization = client.initialize();
      client.dispose();
      read.resolve(null);
      await initialization;
      await sleep(100);

      expect(await commands.mswWasRequestReceived()).toBe(false);
    });

    test("does not start polling when the client is disposed before its session resolves", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });
        const read = deferred<string | null>();
        const storage: InstanceIdStorage = { getItem: () => read.promise, setItem: vi.fn(async () => {}) };

        client = createClient(
          "sdk-key",
          { logger, connection: { mode: "polling", pollingInterval: 60 } },
          { instanceIdStorage: storage },
        );
        const initialization = client.initialize();
        client.dispose();
        read.resolve(null);
        await initialization;
        await vi.advanceTimersByTimeAsync(120_000);
        await sleep(100);

        expect(await commands.mswWasRequestReceived()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    test("omits the ephemeral flag on polling requests when the instance id is storage-backed", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize();

      const payloads = (await commands.mswGetPayloads()) as any[];
      expect(payloads[0]?.instanceId).toMatch(UUID_V4_PATTERN);
      expect(payloads[0]).not.toHaveProperty("ephemeral");
      expect(JSON.parse(localStorage.getItem(INSTANCE_ID_STORAGE_KEY) as string)).toMatchObject({
        id: payloads[0]?.instanceId,
      });
    });
  });

  test("returns the default value when the config was not sent from the server", async () => {
    await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
    client = createClient("sdk-key", { logger });
    await client.initialize();

    expect(client.getValue("example-config", "Hello")).toBe("Hello");
    expect(client.getValue("example-config", 20)).toBe(20);
    expect(client.getValue("example-config", new URL("http://example.com"))).toEqual(
      new URL("http://example.com"),
    );
  });

  test("returns the evaluated config value when the server sends the config set", async () => {
    await commands.mswUseSseHandler(SSE_URL, [
      [
        {
          delay: 200,
          data: full({
            "example-config": {
              id: "00000000-0000-0000-0000-0000000003e8",
              key: "example-config",
              type: "string",
              value: "Bye",
            },
          }),
        },
      ],
    ]);

    client = createClient("sdk-key", { logger, connection: { timeout: 100 } });
    const subscription = new Promise<string>((resolve) => {
      client.watch("example-config", "DummyDefault", (value: any) => {
        resolve(value);
      });
    });
    await client.initialize();

    expect(client.getValue("example-config", "Hello")).toBe("Hello");
    expect(await subscription).toBe("Bye");
    expect(client.getValue("example-config", "Default")).toBe("Bye");
  });

  test("publishes 'configsUpdated' each time the server sends updates", async () => {
    await commands.mswUseSseHandler(SSE_URL, [
      [
        {
          data: full({
            "example-config": {
              id: "00000000-0000-0000-0000-0000000003e8",
              key: "example-config",
              type: "string",
              value: "Hello",
            },
          }),
        },
        {
          delay: 10,
          data: delta({
            "example-config": {
              id: "00000000-0000-0000-0000-0000000003e8",
              key: "example-config",
              type: "string",
              value: "Bye",
            },
          }),
        },
      ],
    ]);

    client = createClient("sdk-key", { logger });
    let counter = 0;
    client.on("configsUpdated", () => {
      counter += 1;
    });
    await client.initialize();
    await vi.waitFor(() => expect(counter).toBe(2), { timeout: 2_000 });
  });

  test("re-establishes a connection on updateContext", async () => {
    await commands.mswUseSseHandler(SSE_URL, [
      [{ data: full() }],
      [
        {
          data: full({
            "example-config": {
              id: "00000000-0000-0000-0000-0000000003e8",
              key: "example-config",
              type: "string",
              value: "Bye",
            },
          }),
        },
      ],
    ]);

    client = createClient("sdk-key", { logger });

    await client.initialize();
    expect(client.getValue("example-config", "Hello")).toBe("Hello");

    await client.updateContext({ id: "123456", name: "Bob", traits: { email: "bob@example.com" } });
    expect(client.getValue("example-config", "Hello")).toBe("Bye");

    const payloads = await commands.mswGetPayloads();
    expect(payloads).toHaveLength(2);
    expect((payloads as any[]).map((j) => j.clientSdkKey)).toEqual(["sdk-key", "sdk-key"]);
    expect((payloads[0] as any)?.givenContext).toEqual({});
    expect((payloads[1] as any)?.givenContext).toEqual({
      id: "123456",
      name: "Bob",
      traits: { email: "bob@example.com" },
    });
  });

  describe("the context sent to ConfigDirector", () => {
    const customer = {
      id: "customer-1",
      kind: "customer",
      name: "Ada",
      traits: { plan: "pro" },
      anonymous: false,
      email: "ada@example.com",
    };

    test("connects with only the id, kind, name, traits and anonymous of a context that carries other properties", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });

      await client.initialize(customer);

      const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([
        { id: "customer-1", kind: "customer", name: "Ada", traits: { plan: "pro" }, anonymous: false },
      ]);
    });

    test("polls with only the id, kind, name, traits and anonymous of a context that carries other properties", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });
      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });

      await client.initialize(customer);

      const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([
        { id: "customer-1", kind: "customer", name: "Ada", traits: { plan: "pro" }, anonymous: false },
      ]);
    });

    test("connects with a context given with only an id without adding a kind, name, traits or anonymous", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });

      await client.initialize({ id: "customer-1" });

      const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([{ id: "customer-1" }]);
    });

    test("returns the object it was given as its context after initializing, other properties included", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });

      await client.initialize(customer);

      expect(client.context).toBe(customer);
    });
  });

  describe("isInitializing", () => {
    test("is false again after the connection is rejected", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 100 } });

      await client.initialize();

      expect(client.isReady).toBe(false);
      expect(client.isInitializing).toBe(false);
    });

    test("stays true while the client keeps retrying for its first payload after a timeout", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[]]);
      client = createClient("sdk-key", { logger, connection: { timeout: 100 } });

      await client.initialize();

      expect(client.isReady).toBe(false);
      expect(client.isInitializing).toBe(true);
    });

    test("is not set by a second initialize once a payload has been received", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      expect(client.isInitializing).toBe(false);

      const second = client.initialize();

      expect(client.isInitializing).toBe(false);
      await second;
      expect(client.isReady).toBe(true);
    });

    test("is not set by updateContext", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();

      const updating = client.updateContext({ id: "user-1" });

      expect(client.isInitializing).toBe(false);
      await updating;
    });

    test("is not set by resumeNetwork", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      client.pauseNetwork();

      const resuming = client.resumeNetwork();

      expect(client.isInitializing).toBe(false);
      await resuming;
    });
  });

  describe("injected transport", () => {
    test("connects through the transport given in the internal options instead of building one", async () => {
      await commands.mswUseHandlers({ url: SSE_URL });
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger }, { transport });

      const initialization = client.initialize();
      transport.deliver(full() as ConfigSet);
      await initialization;

      expect(transport.connectCalls).toHaveLength(1);
      expect(client.isReady).toBe(true);
      expect(await commands.mswWasRequestReceived()).toBe(false);
    });

    test("tells the transport the reason for each connection attempt", async () => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger, connection: { timeout: 50 } }, { transport });

      await client.initialize({ id: "user-a" });
      await client.updateContext({ id: "user-b" });
      client.pauseNetwork();
      await client.resumeNetwork();

      expect(transport.connectCalls.map((call) => call.reason)).toEqual([
        "initialization",
        "context update",
        "network resume",
      ]);
      expect(transport.connectCalls.map((call) => call.context)).toEqual([
        { id: "user-a" },
        { id: "user-b" },
        { id: "user-b" },
      ]);
      expect(transport.connectCalls.map((call) => call.timeout)).toEqual([50, 50, 50]);
    });

    test("closes the injected transport on dispose", async () => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger }, { transport });

      client.dispose();

      expect(transport.closeCount).toBe(1);
    });
  });

  describe("constructor", () => {
    test("throws on an invalid connection URL", () => {
      expect(() => createClient("sdk-key", { connection: { url: "not-a-url" } })).toThrow("Invalid base URL");
    });

    test.each([null, undefined, "", "   "])(
      "throws when the client SDK key is %p",
      (invalidSdkKey) => {
        expect(() => createClient(invalidSdkKey as any)).toThrow("No client SDK key was provided");
      },
    );

    test.each(["sdk-key", "a", "  sdk-key  "])(
      "does not throw when the client SDK key is %p",
      (validSdkKey) => {
        expect(() => createClient(validSdkKey)).not.toThrow();
      },
    );
  });

  describe("getValue", () => {
    test("returns the default value before initialization", () => {
      client = createClient("sdk-key", { logger });
      expect(client.getValue("any-config", "fallback")).toBe("fallback");
    });

    test("throws when the default value is null", () => {
      client = createClient("sdk-key", { logger });
      expect(() => client.getValue("any-config", null as any)).toThrow("Invalid default value");
    });

    test("throws when the default value is a function", () => {
      client = createClient("sdk-key", { logger });
      expect(() => client.getValue("any-config", (() => "fn") as any)).toThrow("Invalid default value");
    });
  });

  describe("telemetry", () => {
    beforeEach(() => {
      vi.mocked(telemetryClient.evaluatedConfig).mockClear();
    });

    test("includes the config type in the telemetry event for a JSON config", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "json-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "json-config",
                type: "json",
                value: JSON.stringify({ greeting: "hello" }),
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      await client.initialize();
      client.getValue("json-config", { greeting: "default" });

      expect(telemetryClient.evaluatedConfig).toHaveBeenCalledWith(expect.objectContaining({ type: "json" }));
    });

    test("includes the config type in the telemetry event for a string config", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "string-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "string-config",
                type: "string",
                value: "hello",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      await client.initialize();
      client.getValue("string-config", "default");

      expect(telemetryClient.evaluatedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ type: "string" }),
      );
    });

    test("reports the rule, share and variation a payload entry carries", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Try it free",
                valueId: "value-id-treatment",
                variation: { id: "88888888-8888-4888-8888-888888888888", name: "treatment" },
                ruleId: "22222222-2222-4222-8222-222222222222",
                shareId: "66666666-6666-4666-8666-666666666666",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      client.getValue("checkout-cta-copy", "in-code default");

      expect(telemetryClient.evaluatedConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          key: "checkout-cta-copy",
          evaluationReason: "found-match",
          ruleId: "22222222-2222-4222-8222-222222222222",
          shareId: "66666666-6666-4666-8666-666666666666",
          variationId: "88888888-8888-4888-8888-888888888888",
        }),
      );
    });

    test("reports the variation and no rule or share for a payload entry that carries only a variation", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Get started",
                valueId: "value-id-get-started",
                variation: { id: "99999999-9999-4999-8999-999999999999", name: null },
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      client.getValue("checkout-cta-copy", "in-code default");

      const [event] = vi.mocked(telemetryClient.evaluatedConfig).mock.lastCall ?? [];
      expect(event?.variationId).toBe("99999999-9999-4999-8999-999999999999");
      expect(event?.ruleId).toBeUndefined();
      expect(event?.shareId).toBeUndefined();
    });

    test("reports no rule, share or variation when the in-code default value is returned", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Try it free",
                valueId: "value-id-treatment",
                variation: { id: "88888888-8888-4888-8888-888888888888", name: "treatment" },
                ruleId: "22222222-2222-4222-8222-222222222222",
                shareId: "66666666-6666-4666-8666-666666666666",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      client.getValue("checkout-cta-copy", 7);

      const [event] = vi.mocked(telemetryClient.evaluatedConfig).mock.lastCall ?? [];
      expect(event?.evaluationReason).toBe("invalid-number");
      expect(event?.ruleId).toBeUndefined();
      expect(event?.shareId).toBeUndefined();
      expect(event?.variationId).toBeUndefined();
    });

    describe("when the telemetry client rejects", () => {
      const rejectingTelemetryClient: TelemetryClient = {
        updateContext: () => Promise.reject(new Error("telemetry is unavailable")),
        evaluatedConfig: () => {},
        recordInvalidContextKind: () => {},
        recordContextOverSizeLimit: () => {},
        trackedEvent: () => {},
        close: () => Promise.reject(new Error("telemetry is unavailable")),
      };

      const createClientWithRejectingTelemetry = (transport: Transport, clientLogger = logger) =>
        new DefaultConfigDirectorClient(
          () => rejectingTelemetryClient,
          "sdk-key",
          { sdkName: "test-sdk", sdkVersion: "1.2.0" },
          { logger: clientLogger },
          { transport },
        );

      test("initialize makes the client ready without leaving the rejection unhandled", async () => {
        const unhandledRejections = captureUnhandledRejections();
        const transport = new RecordingTransport();
        const rejectingClient = createClientWithRejectingTelemetry(transport);
        client = rejectingClient;
        const contextUpdates: unknown[] = [];
        rejectingClient.on("contextUpdated", (event) => contextUpdates.push(event));

        const initialization = rejectingClient.initialize({ id: "user-1" });
        transport.deliver(full() as ConfigSet);
        await initialization;
        await sleep(50);
        unhandledRejections.stop();

        expect(rejectingClient.isReady).toBe(true);
        expect(contextUpdates).toEqual([{ context: { id: "user-1" } }]);
        expect(unhandledRejections.reasons).toEqual([]);
      });

      test("logs the rejection as a warning", async () => {
        const capturingLogger = createCapturingLogger();
        const transport = new RecordingTransport();
        const rejectingClient = createClientWithRejectingTelemetry(transport, capturingLogger);
        client = rejectingClient;

        const initialization = rejectingClient.initialize();
        transport.deliver(full() as ConfigSet);
        await initialization;

        await vi.waitFor(() =>
          expect(capturingLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining("Telemetry could not update the context"),
            expect.objectContaining({ message: "telemetry is unavailable" }),
          ),
        );
      });

      test("close does not leave the rejection unhandled", async () => {
        const unhandledRejections = captureUnhandledRejections();
        const rejectingClient = createClientWithRejectingTelemetry(new RecordingTransport());
        client = rejectingClient;

        await rejectingClient.close();
        await sleep(50);
        unhandledRejections.stop();

        expect(unhandledRejections.reasons).toEqual([]);
      });
    });
  });

  describe("json configs", () => {
    test("returns the parsed object when the server sends a json config and the default is an object", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "json-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "json-config",
                type: "json",
                value: JSON.stringify({ greeting: "hello", count: 3 }),
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("json-config", { greeting: "default", count: 0 })).toEqual({
        greeting: "hello",
        count: 3,
      });
    });

    test("returns the default object when the json config key is not present in the server response", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

      client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("json-config", { greeting: "default" })).toEqual({ greeting: "default" });
    });

    test("returns the raw json string when the default value type is string", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "json-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "json-config",
                type: "json",
                value: JSON.stringify({ greeting: "hello" }),
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      await client.initialize();

      expect(client.getValue("json-config", "{}")).toBe(JSON.stringify({ greeting: "hello" }));
    });
  });

  describe("watch", () => {
    test("throws when the default value is null", () => {
      client = createClient("sdk-key", { logger });
      expect(() => client.watch("any-config", null as any, () => {})).toThrow("Invalid default value");
    });

    test("calls all registered handlers for the same key when a config update arrives", async () => {
      const watcher1Values: string[] = [];
      const watcher2Values: string[] = [];
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "hello",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      client.watch("my-config", "default", (v: string) => watcher1Values.push(v));
      client.watch("my-config", "default", (v: string) => watcher2Values.push(v));
      await client.initialize();

      expect(watcher1Values).toEqual(["hello"]);
      expect(watcher2Values).toEqual(["hello"]);
    });

    test("the function returned by watch stops that handler from receiving future updates", async () => {
      const receivedValues: string[] = [];
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "v1",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "v2",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      const unwatch = client.watch("my-config", "default", (v: string) => receivedValues.push(v));
      await client.initialize();
      expect(receivedValues).toEqual(["v1"]);

      unwatch();
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      expect(receivedValues).toEqual(["v1"]); // v2 not received after unwatch
    });
  });

  describe("unwatch", () => {
    test("with a callback removes only that handler, leaving others in place", async () => {
      const watcher1Values: string[] = [];
      const watcher2Values: string[] = [];
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "v1",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "v2",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      const h1 = (v: string) => watcher1Values.push(v);
      const h2 = (v: string) => watcher2Values.push(v);
      client.watch("my-config", "default", h1);
      client.watch("my-config", "default", h2);
      await client.initialize();
      expect(watcher1Values).toEqual(["v1"]);
      expect(watcher2Values).toEqual(["v1"]);

      client.unwatch("my-config", h1);
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      expect(watcher1Values).toEqual(["v1"]);
      expect(watcher2Values).toEqual(["v1", "v2"]);
    });

    test("without a callback removes all handlers for that key", async () => {
      const watcher1Values: string[] = [];
      const watcher2Values: string[] = [];
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "v1",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "v2",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      client.watch("my-config", "default", (v: string) => watcher1Values.push(v));
      client.watch("my-config", "default", (v: string) => watcher2Values.push(v));
      await client.initialize();
      expect(watcher1Values).toEqual(["v1"]);
      expect(watcher2Values).toEqual(["v1"]);

      client.unwatch("my-config");
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      expect(watcher1Values).toEqual(["v1"]);
      expect(watcher2Values).toEqual(["v1"]);
    });

    test("unwatchAll removes handlers for all keys", async () => {
      const aWatcherValues: string[] = [];
      const bWatcherValues: string[] = [];
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "config-a": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "config-a",
                type: "string",
                value: "v1",
              },
              "config-b": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "config-b",
                type: "string",
                value: "v1",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "config-a": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "config-a",
                type: "string",
                value: "v2",
              },
              "config-b": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "config-b",
                type: "string",
                value: "v2",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      client.watch("config-a", "default", (v: string) => aWatcherValues.push(v));
      client.watch("config-b", "default", (v: string) => bWatcherValues.push(v));
      await client.initialize();
      expect(aWatcherValues).toEqual(["v1"]);
      expect(bWatcherValues).toEqual(["v1"]);

      client.unwatchAll();
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      expect(aWatcherValues).toEqual(["v1"]);
      expect(bWatcherValues).toEqual(["v1"]);
    });
  });

  describe("evaluate", () => {
    test("returns the in-code default value with reason 'client-not-ready' before initialization", () => {
      client = createClient("sdk-key", { logger });

      const evaluation = client.evaluate("missing-config", "default");

      expect(evaluation).toEqual({
        key: "missing-config",
        value: "default",
        isDefaultValue: true,
        reason: "client-not-ready",
      });
    });

    test("returns the in-code default value with reason 'config-state-missing' when the key is absent", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("missing-config", "default");

      expect(evaluation).toEqual({
        key: "missing-config",
        value: "default",
        isDefaultValue: true,
        reason: "config-state-missing",
      });
    });

    test("returns the served value with reason 'found-match', its value ID and the context", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "server-value",
                valueId: "val-abc-123",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      const evaluation = client.evaluate("my-config", "default");

      expect(evaluation).toEqual({
        key: "my-config",
        value: "server-value",
        valueId: "val-abc-123",
        isDefaultValue: false,
        reason: "found-match",
        context: { id: "user-1" },
      });
    });

    test("returns the variation of a payload entry that has one", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Try it free",
                valueId: "value-id-treatment",
                variation: { id: "88888888-8888-4888-8888-888888888888", name: "treatment" },
                ruleId: "22222222-2222-4222-8222-222222222222",
                shareId: "66666666-6666-4666-8666-666666666666",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      const evaluation = client.evaluate("checkout-cta-copy", "in-code default");

      expect(evaluation).toEqual({
        key: "checkout-cta-copy",
        value: "Try it free",
        valueId: "value-id-treatment",
        variation: { id: "88888888-8888-4888-8888-888888888888", name: "treatment" },
        isDefaultValue: false,
        reason: "found-match",
        context: { id: "user-1" },
      });
    });

    test("returns an unnamed variation with its id and no name", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Get started",
                valueId: "value-id-get-started",
                variation: { id: "99999999-9999-4999-8999-999999999999", name: null },
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      const evaluation = client.evaluate("checkout-cta-copy", "in-code default");

      expect(evaluation.value).toBe("Get started");
      expect(evaluation.variation).toStrictEqual({ id: "99999999-9999-4999-8999-999999999999" });
    });

    test("returns a variation whose name is empty with its id and no name", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Get started",
                valueId: "value-id-get-started",
                variation: { id: "99999999-9999-4999-8999-999999999999", name: "" },
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      const evaluation = client.evaluate("checkout-cta-copy", "in-code default");

      expect(evaluation.value).toBe("Get started");
      expect(evaluation.variation).toStrictEqual({ id: "99999999-9999-4999-8999-999999999999" });
    });

    test("returns no variation for a flag, whose payload entry has none", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "new-checkout": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "new-checkout",
                type: "boolean",
                value: "true",
                valueId: "value-id-true",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      const evaluation = client.evaluate("new-checkout", false);

      expect(evaluation.value).toBe(true);
      expect(evaluation.variation).toBeUndefined();
    });

    test("returns no variation with the in-code default value when the value cannot be read as the requested type", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Try it free",
                valueId: "value-id-treatment",
                variation: { id: "88888888-8888-4888-8888-888888888888", name: "treatment" },
                ruleId: "22222222-2222-4222-8222-222222222222",
                shareId: "66666666-6666-4666-8666-666666666666",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize({ id: "user-1" });

      const evaluation = client.evaluate("checkout-cta-copy", 7);

      expect(evaluation.reason).toBe("invalid-number");
      expect(evaluation.value).toBe(7);
      expect(evaluation.variation).toBeUndefined();
    });

    test("returns the in-code default value with reason 'value-missing' when the config state has no value", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: null,
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", "default");

      expect(evaluation).toEqual({
        key: "my-config",
        value: "default",
        isDefaultValue: true,
        reason: "value-missing",
      });
    });

    test("returns the in-code default value with reason 'type-mismatch' when a boolean config is read as a string", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "boolean",
                value: "true",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", "default");

      expect(evaluation).toEqual({
        key: "my-config",
        value: "default",
        isDefaultValue: true,
        reason: "type-mismatch",
      });
    });

    test("returns the in-code default value with reason 'invalid-json' when a json config has malformed JSON", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "json",
                value: "not-valid-json{",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", { greeting: "default" });

      expect(evaluation).toEqual({
        key: "my-config",
        value: { greeting: "default" },
        isDefaultValue: true,
        reason: "invalid-json",
      });
    });

    test("returns the in-code default value with reason 'invalid-number' when a string config is read as a number", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "not-a-number",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", 42);

      expect(evaluation).toEqual({
        key: "my-config",
        value: 42,
        isDefaultValue: true,
        reason: "invalid-number",
      });
    });

    test("returns the in-code default value with reason 'invalid-boolean' when a string config is read as a boolean", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "not-a-boolean",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("my-config", false);

      expect(evaluation).toEqual({
        key: "my-config",
        value: false,
        isDefaultValue: true,
        reason: "invalid-boolean",
      });
    });

    test("fires configEvaluated once with the evaluation it returns and counts it once in telemetry", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "server-value",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events: unknown[] = [];
      client.on("configEvaluated", (event) => events.push(event));
      vi.mocked(telemetryClient.evaluatedConfig).mockClear();

      const evaluation = client.evaluate("my-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      await sleep(10);
      expect(events).toEqual([{ evaluation }]);
      expect(telemetryClient.evaluatedConfig).toHaveBeenCalledTimes(1);
      expect(telemetryClient.evaluatedConfig).toHaveBeenCalledWith(
        expect.objectContaining({ key: "my-config", evaluatedValue: "server-value" }),
      );
    });
  });

  describe("configEvaluated", () => {
    const collectEvents = () => {
      const events: any[] = [];
      client.on("configEvaluated", (e) => events.push(e));
      return events;
    };

    test("emits with reason 'client-not-ready' before initialization", async () => {
      client = createClient("sdk-key", { logger });
      const events = collectEvents();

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
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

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
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "server-value",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

      client.getValue("my-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: "server-value",
        isDefaultValue: false,
        reason: "found-match",
      });
    });

    test("includes valueId in the event when the config state has a valueId", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "server-value",
                valueId: "val-abc-123",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

      client.getValue("my-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: "server-value",
        valueId: "val-abc-123",
        isDefaultValue: false,
        reason: "found-match",
      });
    });

    test("includes the variation in the event when the config state has one", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "checkout-cta-copy": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "checkout-cta-copy",
                type: "string",
                value: "Try it free",
                valueId: "value-id-treatment",
                variation: { id: "88888888-8888-4888-8888-888888888888", name: "treatment" },
                ruleId: "22222222-2222-4222-8222-222222222222",
                shareId: "66666666-6666-4666-8666-666666666666",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

      client.getValue("checkout-cta-copy", "in-code default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "checkout-cta-copy",
        value: "Try it free",
        valueId: "value-id-treatment",
        variation: { id: "88888888-8888-4888-8888-888888888888", name: "treatment" },
        isDefaultValue: false,
        reason: "found-match",
      });
    });

    test("emits with reason 'value-missing' when the config state has an empty string value", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

      client.getValue("my-config", "default");

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].evaluation).toEqual({
        key: "my-config",
        value: "default",
        isDefaultValue: true,
        reason: "value-missing",
      });
    });

    test("emits with reason 'value-missing' when the config state has no value", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: null,
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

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
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "json",
                value: "not-valid-json{",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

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
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "not-a-number",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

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
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "not-a-boolean",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      const events = collectEvents();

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
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "server-value",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      const context = { id: "user-123", name: "Alice", traits: {} };
      await client.initialize(context);
      const events = collectEvents();

      client.getValue("my-config", "default");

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

  describe("events", () => {
    test("isReady is true after a successful initialization", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      expect(client.isReady).toBe(true);
    });

    test("emits 'clientReady' with the action after initialization", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      const readyPayload = await new Promise<any>((resolve) => {
        client.on("clientReady", resolve);
        client.initialize();
      });
      expect(readyPayload).toEqual({ action: "initialization" });
    });

    test("emits 'contextUpdated' only for the context update that replaced initialize", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      const contextEvents: unknown[] = [];
      client.on("contextUpdated", (event) => contextEvents.push(event));

      const initializing = client.initialize({ id: "user-1", name: "Alice", traits: {} });
      await client.updateContext({ id: "user-2", name: "Bob", traits: {} });
      await initializing;

      expect(client.context).toEqual({ id: "user-2", name: "Bob", traits: {} });
      expect(contextEvents).toEqual([{ context: { id: "user-2", name: "Bob", traits: {} } }]);
    });

    test("off removes a specific event handler", async () => {
      let count = 0;
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      const handler = () => count++;
      client.on("configsUpdated", handler);
      await client.initialize();
      expect(count).toBe(1);

      client.off("configsUpdated", handler);
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      expect(count).toBe(1); // handler not called after off()
    });

    test("clear removes all event handlers and watch handlers", async () => {
      let eventCount = 0;
      const watchValues: string[] = [];
      await commands.mswUseSseHandler(SSE_URL, [
        [{ data: full() }],
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "updated",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      client.on("configsUpdated", () => eventCount++);
      client.watch("my-config", "default", (v: string) => watchValues.push(v));
      await client.initialize();
      expect(eventCount).toBe(1);

      client.clear();
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      expect(eventCount).toBe(1); // event handler cleared
      expect(watchValues).toHaveLength(0); // watch handler cleared
    });
  });

  describe("lifecycle", () => {
    test("dispose sets isReady to false", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      expect(client.isReady).toBe(true);

      client.dispose();
      expect(client.isReady).toBe(false);
    });

    test("dispose closes the connection and clears all handlers", async () => {
      let eventCount = 0;
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      client.on("configsUpdated", () => eventCount++);
      await client.initialize();
      expect(client.isReady).toBe(true);

      client.dispose();
      expect(client.isReady).toBe(false);
      expect(eventCount).toBe(1); // confirm handler fired once before dispose; verify below it won't again
    });

    test("emits connectionError when a reconnect attempt is rejected", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], { status: 401 }]);
      const failingClient = new DefaultConfigDirectorClient(
        () => telemetryClient,
        "sdk-key",
        { sdkName: "test-sdk", sdkVersion: "1.2.0" },
        { logger },
        { connectionRetryDelay: () => 10 },
      );
      client = failingClient;
      const events: { error: Error }[] = [];
      failingClient.on("connectionError", (e) => events.push(e));
      await failingClient.initialize();
      expect(failingClient.isReady).toBe(true);

      await vi.waitFor(() => expect(events).toHaveLength(1));
      expect(events[0].error).toBeInstanceOf(Error);
      expect(events[0].error.message).toMatch(/401/);
    });

    test("reconnects when the stream dies with a 429 status after connecting", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [{ data: full() }],
        { status: 429 },
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "recovered",
              },
            }),
          },
        ],
      ]);
      const retryingClient = new DefaultConfigDirectorClient(
        () => telemetryClient,
        "sdk-key",
        { sdkName: "test-sdk", sdkVersion: "1.2.0" },
        { logger },
        { connectionRetryDelay: () => 10 },
      );
      client = retryingClient;
      const events: { error: Error }[] = [];
      retryingClient.on("connectionError", (e) => events.push(e));
      await retryingClient.initialize();

      await vi.waitFor(() => expect(retryingClient.getValue("my-config", "default")).toBe("recovered"));
      expect(events).toHaveLength(0);
      expect(retryingClient.isReady).toBe(true);

      retryingClient.dispose();
    });

    test("close before the first payload leaves the client not ready and does not emit clientReady", async () => {
      const readyEvents: unknown[] = [];
      await commands.mswUseSseHandler(SSE_URL, [[]]);
      const closingClient = createClient("sdk-key", { logger, connection: { timeout: 100 } });
      client = closingClient;
      closingClient.on("clientReady", (e) => readyEvents.push(e));
      await closingClient.initialize();
      expect(closingClient.isReady).toBe(false);

      await closingClient.close();
      await sleep(10);

      expect(closingClient.isReady).toBe(false);
      expect(closingClient.isInitializing).toBe(false);
      expect(readyEvents).toHaveLength(0);
    });

    test("close after ready sets isReady to false and does not emit another clientReady", async () => {
      const readyEvents: unknown[] = [];
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      const closingClient = createClient("sdk-key", { logger });
      client = closingClient;
      closingClient.on("clientReady", (e) => readyEvents.push(e));
      await closingClient.initialize();
      expect(closingClient.isReady).toBe(true);
      expect(readyEvents).toHaveLength(1);

      await closingClient.close();
      await sleep(10);

      expect(closingClient.isReady).toBe(false);
      expect(readyEvents).toHaveLength(1);
    });

    test("pauseNetwork closes the transport and sets isReady to false without clearing event handlers", async () => {
      let eventCount = 0;
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      client.on("configsUpdated", () => eventCount++);
      await client.initialize();
      expect(client.isReady).toBe(true);
      expect(eventCount).toBe(1);

      client.pauseNetwork();
      expect(client.isReady).toBe(false);
      expect(eventCount).toBe(1); // handlers not cleared
    });

    test("resumeNetwork reconnects and event handlers continue to fire", async () => {
      let eventCount = 0;
      await commands.mswUseSseHandler(SSE_URL, [
        [{ data: full() }],
        [
          {
            data: full({
              "my-config": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "my-config",
                type: "string",
                value: "after-resume",
              },
            }),
          },
        ],
      ]);
      client = createClient("sdk-key", { logger });
      client.on("configsUpdated", () => eventCount++);
      await client.initialize();
      expect(client.isReady).toBe(true);
      expect(eventCount).toBe(1);

      client.pauseNetwork();
      await client.resumeNetwork();

      expect(client.isReady).toBe(true);
      expect(eventCount).toBe(2); // handler still registered, fires on reconnect
      expect(client.getValue("my-config", "default")).toBe("after-resume");
    });

    test("resumeNetwork uses the last context set via updateContext", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }], [{ data: full() }]]);
      client = createClient("sdk-key", { logger });
      await client.initialize();
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      client.pauseNetwork();
      await client.resumeNetwork();

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(3);
      // All three requests should carry the last context
      expect((payloads[2] as any)?.givenContext).toEqual({ id: "user-1", name: "Alice", traits: {} });
    });
  });

  describe("a rejected streaming connection", () => {
    const configSetAfterRecovery = full({
      "my-config": {
        id: "00000000-0000-0000-0000-000000000001",
        key: "my-config",
        type: "string",
        value: "recovered",
      },
    });
    const requestCount = async () => (await commands.mswGetPayloads()).length;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(Math, "random").mockReturnValue(0);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    test("becomes ready on the retry after its client SDK key was rejected", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }, [{ data: configSetAfterRecovery }]]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      const readyEvents: unknown[] = [];
      client.on("clientReady", (event) => readyEvents.push(event));

      await client.initialize();
      expect(client.isReady).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);

      await waitOnTheRealClock(() => expect(client.isReady).toBe(true));
      expect(client.getValue("my-config", "default")).toBe("recovered");
      expect(readyEvents).toHaveLength(1);
    });

    test("does not retry before the shortest wait of the first step", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize();
      await vi.advanceTimersByTimeAsync(29_999);
      await sleepOnTheRealClock();
      expect(await requestCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(async () => expect(await requestCount()).toBe(2));
    });

    test("does not retry before the longest wait of the first step when the spread lands there", async () => {
      vi.spyOn(Math, "random").mockReturnValue(1 - Number.EPSILON);
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize();
      await vi.advanceTimersByTimeAsync(59_998);
      await sleepOnTheRealClock();
      expect(await requestCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(async () => expect(await requestCount()).toBe(2));
    });

    test("waits the second step after a second rejection in a row", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: { timeout: 5_000 } });

      await client.initialize();
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(59_999);
      await sleepOnTheRealClock();
      expect(await requestCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(async () => expect(await requestCount()).toBe(3));
    });

    test("emits connectionError once for a run of rejections", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: { timeout: 5_000 } });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));

      await client.initialize();
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(60_000);
      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(2));

      expect(events).toHaveLength(1);
      expect(events[0]?.error.message).toMatch(/401/);
      expect(events[0]?.error.message).toMatch(/30 seconds/);
    });

    test("logs one warning naming the status and the next wait for a later rejection of the run", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: { timeout: 5_000 } });

      await client.initialize();
      expect(capturingLogger.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);

      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(1));
      expect(capturingLogger.warn).toHaveBeenCalledWith(expect.stringContaining("401"));
      expect(capturingLogger.warn).toHaveBeenCalledWith(expect.stringContaining("1 minute"));
    });

    test("emits connectionError again for a rejection that follows a connection", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }, [{ data: full() }], { status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));

      await client.initialize();
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(client.isReady).toBe(true));
      await vi.advanceTimersByTimeAsync(1_000);

      await waitOnTheRealClock(() => expect(events).toHaveLength(2));
    });

    test("sends a request at once when the context is updated during the wait", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }, [{ data: configSetAfterRecovery }]]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize();
      await client.updateContext({ id: "user-1" });

      expect(await requestCount()).toBe(2);
      expect(client.getValue("my-config", "default")).toBe("recovered");
    });

    test("sends a request at once when initialize is called again during the wait", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }, [{ data: configSetAfterRecovery }]]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize();
      await client.initialize();

      expect(await requestCount()).toBe(2);
      expect(client.getValue("my-config", "default")).toBe("recovered");
    });

    test("sends a request at once when the network is resumed during the wait", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }, [{ data: configSetAfterRecovery }]]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize();
      client.pauseNetwork();
      await client.resumeNetwork();

      expect(await requestCount()).toBe(2);
      expect(client.getValue("my-config", "default")).toBe("recovered");
    });

    test("sends no retry while the network is paused", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize();
      client.pauseNetwork();
      await vi.advanceTimersByTimeAsync(60_000);
      await sleepOnTheRealClock();

      expect(await requestCount()).toBe(1);
    });

    test("reports in full a rejected context update during the wait", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));

      await client.initialize();
      await client.updateContext({ id: "user-1" });

      expect(events).toHaveLength(2);
      expect(events[1]?.error.message).toMatch(/1 minute/);
    });

    test("reports in full a rejected context update whose answer arrives after the timeout", async () => {
      vi.useRealTimers();
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 100 } });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));
      await client.initialize();
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }], 400);

      await client.updateContext({ id: "user-1" });
      expect(events).toHaveLength(1);

      await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: 2_000 });
      expect(events[1]?.error.message).toMatch(/1 minute/);
    });

    test("takes on the context of a rejected initialize", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      const updatedContexts: unknown[] = [];
      client.on("contextUpdated", (event) => updatedContexts.push(event.context));

      await client.initialize({ id: "user-1" });

      expect(client.context).toEqual({ id: "user-1" });
      expect(updatedContexts).toEqual([{ id: "user-1" }]);
    });

    test("takes on the context of a rejected context update", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], { status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      await client.initialize({ id: "user-1" });
      const updatedContexts: unknown[] = [];
      client.on("contextUpdated", (event) => updatedContexts.push(event.context));

      await client.updateContext({ id: "user-2" });

      expect(client.context).toEqual({ id: "user-2" });
      expect(updatedContexts).toEqual([{ id: "user-2" }]);
    });

    test("holds the context of a rejected context update by the time connectionError fires", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], { status: 401 }]);
      const rejectedClient = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      client = rejectedClient;
      await rejectedClient.initialize({ id: "user-1" });
      const contextsHeldAtConnectionError: unknown[] = [];
      rejectedClient.on("connectionError", () => contextsHeldAtConnectionError.push(rejectedClient.context));

      await rejectedClient.updateContext({ id: "user-2" });

      expect(contextsHeldAtConnectionError).toEqual([{ id: "user-2" }]);
    });

    test("takes on no context after it is closed from a connectionError handler", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      const closedClient = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      client = closedClient;
      const eventsAfterClose: string[] = [];
      closedClient.on("connectionError", () => {
        void closedClient.close();
        closedClient.on("contextUpdated", () => eventsAfterClose.push("contextUpdated"));
      });

      await closedClient.initialize({ id: "user-1" });

      expect(eventsAfterClose).toEqual([]);
    });

    test("fires no contextUpdated when a reconnect is rejected after a connection", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], { status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      const updatedContexts: unknown[] = [];
      const connectionErrors: unknown[] = [];
      client.on("contextUpdated", (event) => updatedContexts.push(event.context));
      client.on("connectionError", (event) => connectionErrors.push(event));

      await client.initialize({ id: "user-1" });
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() => expect(connectionErrors).toHaveLength(1));

      expect(updatedContexts).toEqual([{ id: "user-1" }]);
    });

    test("reports the context of a rejected initialize to telemetry", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      vi.mocked(telemetryClient.updateContext).mockClear();
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize({ id: "user-1" });

      expect(vi.mocked(telemetryClient.updateContext).mock.calls).toEqual([[{ id: "user-1" }]]);
    });

    test("resumes the network with the context of a rejected initialize", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });

      await client.initialize({ id: "user-1" });
      client.pauseNetwork();
      await client.resumeNetwork();

      const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([{ id: "user-1" }, { id: "user-1" }]);
    });

    test("fires contextUpdated once when the retry of a rejected initialize is accepted", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }, [{ data: configSetAfterRecovery }]]);
      client = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      const updatedContexts: unknown[] = [];
      client.on("contextUpdated", (event) => updatedContexts.push(event.context));

      await client.initialize({ id: "user-1" });
      await vi.advanceTimersByTimeAsync(30_000);
      await waitOnTheRealClock(() => expect(client.isReady).toBe(true));

      expect(client.context).toEqual({ id: "user-1" });
      expect(updatedContexts).toEqual([{ id: "user-1" }]);
    });

    test("sends no further request once it is disposed from a connectionError handler", async () => {
      await commands.mswUseSseHandler(SSE_URL, [{ status: 401 }]);
      const disposedClient = createClient("sdk-key", { logger, connection: { timeout: 5_000 } });
      client = disposedClient;
      disposedClient.on("connectionError", () => disposedClient.dispose());

      await disposedClient.initialize();
      await vi.advanceTimersByTimeAsync(60_000);
      await sleepOnTheRealClock();

      expect(await requestCount()).toBe(1);
    });
  });

  describe("a streaming connection that fails without being rejected", () => {
    const requestCount = async () => (await commands.mswGetPayloads()).length;
    const firstReconnectScheduled = expect.stringContaining("reconnect attempt #1");
    const secondReconnectScheduled = expect.stringContaining("reconnect attempt #2");

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    test("does not reconnect before the shortest wait of the first step", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      await commands.mswUseSseHandler(SSE_URL, [{ status: 503 }]);
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: { timeout: 5_000 } });

      void client.initialize();
      await waitOnTheRealClock(() =>
        expect(capturingLogger.info).toHaveBeenCalledWith(firstReconnectScheduled),
      );
      await vi.advanceTimersByTimeAsync(999);
      await sleepOnTheRealClock();
      expect(await requestCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(async () => expect(await requestCount()).toBe(2));
    });

    test("does not reconnect before the longest wait of the first step when the spread lands there", async () => {
      vi.spyOn(Math, "random").mockReturnValue(1 - Number.EPSILON);
      await commands.mswUseSseHandler(SSE_URL, [{ status: 503 }]);
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: { timeout: 5_000 } });

      void client.initialize();
      await waitOnTheRealClock(() =>
        expect(capturingLogger.info).toHaveBeenCalledWith(firstReconnectScheduled),
      );
      await vi.advanceTimersByTimeAsync(1_998);
      await sleepOnTheRealClock();
      expect(await requestCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(async () => expect(await requestCount()).toBe(2));
    });

    test("waits the second step after a second failure in a row", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      await commands.mswUseSseHandler(SSE_URL, [{ status: 503 }]);
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: { timeout: 5_000 } });

      void client.initialize();
      await waitOnTheRealClock(() =>
        expect(capturingLogger.info).toHaveBeenCalledWith(firstReconnectScheduled),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() =>
        expect(capturingLogger.info).toHaveBeenCalledWith(secondReconnectScheduled),
      );
      await vi.advanceTimersByTimeAsync(1_999);
      await sleepOnTheRealClock();
      expect(await requestCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(1);
      await waitOnTheRealClock(async () => expect(await requestCount()).toBe(3));
    });

    test("emits no connectionError after a 503", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      await commands.mswUseSseHandler(SSE_URL, [{ status: 503 }]);
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: { timeout: 5_000 } });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));

      void client.initialize();
      await waitOnTheRealClock(() =>
        expect(capturingLogger.info).toHaveBeenCalledWith(firstReconnectScheduled),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await waitOnTheRealClock(() =>
        expect(capturingLogger.info).toHaveBeenCalledWith(secondReconnectScheduled),
      );

      expect(events).toHaveLength(0);
    });
  });

  describe("config update merging", () => {
    test("delta updates are merged with the existing full config, preserving untouched keys", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "config-a": {
                id: "00000000-0000-0000-0000-000000000001",
                key: "config-a",
                type: "string",
                value: "a-original",
              },
              "config-b": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "config-b",
                type: "string",
                value: "b-original",
              },
            }),
          },
          {
            delay: 10,
            data: delta({
              "config-b": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "config-b",
                type: "string",
                value: "b-updated",
              },
            }),
          },
        ],
      ]);

      client = createClient("sdk-key", { logger });
      await client.initialize();
      await vi.waitFor(
        () => {
          expect(client.getValue("config-b", "default")).toBe("b-updated");
        },
        { timeout: 2_000 },
      );

      expect(client.getValue("config-a", "default")).toBe("a-original"); // preserved
      expect(client.getValue("config-b", "default")).toBe("b-updated"); // updated
    });
  });

  describe("configs removed by a full update", () => {
    const configA = {
      id: "00000000-0000-0000-0000-000000000001",
      key: "config-a",
      type: "string",
      value: "a-value",
    };
    const configB = {
      id: "00000000-0000-0000-0000-000000000002",
      key: "config-b",
      type: "string",
      value: "b-value",
    };

    test("calls the watchers of a removed key with the in-code default value", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          { data: full({ "config-a": configA, "config-b": configB }) },
          { delay: 10, data: full({ "config-a": configA }) },
        ],
      ]);
      const receivedValues: string[] = [];

      client = createClient("sdk-key", { logger });
      client.watch("config-b", "in-code-default", (value: string) => receivedValues.push(value));
      await client.initialize();

      await vi.waitFor(() => expect(receivedValues).toEqual(["b-value", "in-code-default"]), {
        timeout: 2_000,
      });
      expect(client.getValue("config-b", "in-code-default")).toBe("in-code-default");
    });

    test("reports a removed key in 'removedKeys' of 'configsUpdated', not in 'keys'", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          { data: full({ "config-a": configA, "config-b": configB }) },
          { delay: 10, data: full({ "config-a": configA }) },
        ],
      ]);
      const updates: { keys: string[]; removedKeys: string[] }[] = [];

      client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2), { timeout: 2_000 });
      expect(updates[1]).toEqual({ keys: ["config-a"], removedKeys: ["config-b"] });
    });

    test("reports a removed key that shares its name with an object property", async () => {
      const constructorConfig = { ...configB, key: "constructor" };
      await commands.mswUseSseHandler(SSE_URL, [
        [
          { data: full({ "config-a": configA, constructor: constructorConfig }) },
          { delay: 10, data: full({ "config-a": configA }) },
        ],
      ]);
      const updates: { keys: string[]; removedKeys: string[] }[] = [];

      client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2), { timeout: 2_000 });
      expect(updates[1]).toEqual({ keys: ["config-a"], removedKeys: ["constructor"] });
    });

    test("does not call the watchers of a key the client never held", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full({ "config-a": configA }) }]]);
      const receivedValues: string[] = [];

      client = createClient("sdk-key", { logger });
      client.watch("config-b", "in-code-default", (value: string) => receivedValues.push(value));
      await client.initialize();

      expect(receivedValues).toEqual([]);
    });

    test("a delta update does not remove the keys it omits", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          { data: full({ "config-a": configA, "config-b": configB }) },
          { delay: 10, data: delta({ "config-a": { ...configA, value: "a-updated" } }) },
        ],
      ]);
      const updates: { keys: string[]; removedKeys: string[] }[] = [];
      const receivedValues: string[] = [];

      client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("config-b", "in-code-default", (value: string) => receivedValues.push(value));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2), { timeout: 2_000 });
      expect(updates[1]).toEqual({ keys: ["config-a"], removedKeys: [] });
      expect(receivedValues).toEqual(["b-value"]);
      expect(client.getValue("config-b", "in-code-default")).toBe("b-value");
    });
  });

  describe("a rejected poll (connection.mode: 'polling')", () => {
    const configSetAfterRecovery = full({
      "my-config": {
        id: "00000000-0000-0000-0000-000000000001",
        key: "my-config",
        type: "string",
        value: "recovered",
      },
    });
    const polling = { mode: "polling" as const, pollingInterval: 30 };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      vi.spyOn(Math, "random").mockReturnValue(1 - Number.EPSILON);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    test("serves the new values once a poll is accepted after its client SDK key was rejected", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      await client.initialize();
      const readyAfterTheRejection = client.isReady;
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: configSetAfterRecovery });

      await vi.advanceTimersByTimeAsync(59_999);

      await waitOnTheRealClock(() => expect(client.getValue("my-config", "default")).toBe("recovered"));
      expect(readyAfterTheRejection).toBe(false);
      expect(client.isReady).toBe(true);
    });

    test("sends no poll before a rejection wait longer than its polling interval is over", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      await client.initialize();
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: configSetAfterRecovery });

      await vi.advanceTimersByTimeAsync(59_998);
      await sleepOnTheRealClock();

      expect(await commands.mswWasRequestReceived()).toBe(false);
    });

    test("emits connectionError once for a run of rejected polls", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: polling });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));

      await client.initialize();
      await vi.advanceTimersByTimeAsync(59_999);
      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(1));

      expect(events.map((event) => event.error.message)).toEqual([
        "Connection failed with status: 401 ({}). The client will try again in 1 minute.",
      ]);
    });

    test("logs one warning naming the next wait for a later rejected poll of the run", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      const capturingLogger = createCapturingLogger();
      client = createClient("sdk-key", { logger: capturingLogger, connection: polling });

      await client.initialize();
      await vi.advanceTimersByTimeAsync(59_999);

      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(1));
      expect(capturingLogger.warn).toHaveBeenCalledWith(
        "[PollingTransport] Connection failed with status: 401 ({}) again. The client will try again in 2 minutes.",
      );
    });

    test("emits connectionError when a poll is rejected after an accepted one", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full() });
      client = createClient("sdk-key", { logger, connection: polling });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));
      await client.initialize();
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });

      await vi.advanceTimersByTimeAsync(30_000);

      await waitOnTheRealClock(() => expect(events).toHaveLength(1));
    });

    test("sends a request at once when the context is updated during the wait", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      await client.initialize();
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: configSetAfterRecovery });

      await client.updateContext({ id: "user-1" });

      expect(await commands.mswGetPayloads()).toHaveLength(1);
      expect(client.getValue("my-config", "default")).toBe("recovered");
    });

    test("sends a request at once when initialize is called again during the wait", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      await client.initialize();
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: configSetAfterRecovery });

      await client.initialize();

      expect(await commands.mswGetPayloads()).toHaveLength(1);
      expect(client.getValue("my-config", "default")).toBe("recovered");
    });

    test("sends a request at once when the network is resumed during the wait", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      await client.initialize();
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: configSetAfterRecovery });

      client.pauseNetwork();
      await client.resumeNetwork();

      expect(await commands.mswGetPayloads()).toHaveLength(1);
      expect(client.getValue("my-config", "default")).toBe("recovered");
    });

    test("reports in full a rejected context update during the wait", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      const events: { error: Error }[] = [];
      client.on("connectionError", (event) => events.push(event));
      await client.initialize();

      await client.updateContext({ id: "user-1" });

      expect(events.map((event) => event.error.message)).toEqual([
        "Connection failed with status: 401 ({}). The client will try again in 1 minute.",
        "Connection failed with status: 401 ({}). The client will try again in 2 minutes.",
      ]);
    });

    test("sends no poll while the network is paused", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      await client.initialize();
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: configSetAfterRecovery });

      client.pauseNetwork();
      await vi.advanceTimersByTimeAsync(3_600_000);
      await sleepOnTheRealClock();

      expect(await commands.mswWasRequestReceived()).toBe(false);
    });

    test("polls on its interval again once a poll is accepted", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 401 });
      client = createClient("sdk-key", { logger, connection: polling });
      await client.initialize();
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: configSetAfterRecovery });
      await vi.advanceTimersByTimeAsync(59_999);
      await waitOnTheRealClock(() => expect(client.isReady).toBe(true));

      await vi.advanceTimersByTimeAsync(30_000);

      await waitOnTheRealClock(async () => expect(await commands.mswGetPayloads()).toHaveLength(2));
    });
  });

  describe("PollingTransport (connection.mode: 'polling')", () => {
    beforeAll(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    });

    afterAll(() => {
      vi.useRealTimers();
    });

    test("fetches config state on initialize", async () => {
      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "from-server",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
      });

      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize();

      expect(client.isReady).toBe(true);
      expect(client.getValue("my-config", "default")).toBe("from-server");
      const payloads = await commands.mswGetPayloads();
      expect(payloads[0]).toMatchObject({ clientSdkKey: "sdk-key", givenContext: {} });
    });

    test("fetches config state on updateContext and sends the updated context", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize();
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(2);
      expect((payloads[0] as any).givenContext).toEqual({});
      expect((payloads[1] as any).givenContext).toEqual({ id: "user-1", name: "Alice", traits: {} });
    });

    test("polls for config state changes on the configured interval", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
      await client.initialize();
      expect(client.getValue("my-config", "default")).toBe("default");

      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "polled-value",
            },
          },
          "2024-01-02T00:00:00.000Z",
        ),
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(client.getValue("my-config", "default")).toBe("polled-value"), {
        timeout: 1_000,
      });
    });

    test("defaults the polling interval to 60 seconds", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize();

      await vi.advanceTimersByTimeAsync(59_000);
      await sleep(100);
      expect(await commands.mswGetPayloads()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => expect(await commands.mswGetPayloads()).toHaveLength(2), {
        timeout: 1_000,
      });
    });

    test("raises a polling interval below 30 seconds to 30 seconds and warns once per client", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const connection = { mode: "polling" as const, pollingInterval: 10 };
      client = createClient("sdk-key", { logger: warningLogger, connection });
      await client.initialize();
      await client.updateContext({ id: "user-1", name: "Alice", traits: {} });

      expect(connection.pollingInterval).toBe(10);
      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
      expect(warningLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("pollingInterval of 10 seconds is below the minimum of 30 seconds"),
      );
      expect(await commands.mswGetPayloads()).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(29_000);
      await sleep(100);
      expect(await commands.mswGetPayloads()).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => expect(await commands.mswGetPayloads()).toHaveLength(3), {
        timeout: 1_000,
      });
    });

    test("accepts a polling interval of exactly 30 seconds without a warning", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "polling", pollingInterval: 30 },
      });
      await client.initialize();

      expect(warningLogger.warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(29_000);
      await sleep(100);
      expect(await commands.mswGetPayloads()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => expect(await commands.mswGetPayloads()).toHaveLength(2), {
        timeout: 1_000,
      });
    });

    test("raises a polling interval of zero to 30 seconds", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "polling", pollingInterval: 0 },
      });
      await client.initialize();

      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
      expect(warningLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("pollingInterval of 0 seconds is below the minimum of 30 seconds"),
      );

      await vi.advanceTimersByTimeAsync(29_000);
      await sleep(100);
      expect(await commands.mswGetPayloads()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => expect(await commands.mswGetPayloads()).toHaveLength(2), {
        timeout: 1_000,
      });
    });

    test("raises a negative polling interval to 30 seconds", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "polling", pollingInterval: -5 },
      });
      await client.initialize();

      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
      expect(warningLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("pollingInterval of -5 seconds is below the minimum of 30 seconds"),
      );

      await vi.advanceTimersByTimeAsync(29_000);
      await sleep(100);
      expect(await commands.mswGetPayloads()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => expect(await commands.mswGetPayloads()).toHaveLength(2), {
        timeout: 1_000,
      });
    });

    test("does not warn about a low polling interval in streaming mode", () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      client = createClient("sdk-key", {
        logger: warningLogger,
        connection: { mode: "streaming", pollingInterval: 10 },
      });

      expect(warningLogger.warn).not.toHaveBeenCalled();
    });

    test("sends the lastUpdateTimestamp from the previous response on subsequent poll requests", async () => {
      const timestamp = "2024-06-15T12:00:00.000Z";
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, timestamp) });

      client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
      await client.initialize();

      // Advance time to trigger one poll, then wait for the fetch to complete
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        async () => {
          const payloads = await commands.mswGetPayloads();
          expect(payloads.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 1_000 },
      );

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as any).lastUpdateTimestamp).toBeUndefined(); // first request has no prior timestamp
      expect((payloads[1] as any).lastUpdateTimestamp).toBe(timestamp); // poll includes timestamp from previous response
    });

    test("sends no lastUpdateTimestamp on the first request after a context update", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-06-15T12:00:00.000Z") });

      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize({ id: "user-1", name: "Alice", traits: {} });
      await client.updateContext({ id: "user-2", name: "Bob", traits: {} });

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(2);
      expect(payloads[1]).not.toHaveProperty("lastUpdateTimestamp");
    });

    test("serves the updated context's values and is ready when no config changed since the previous values", async () => {
      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "for-alice",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
        noConfigChangedSinceTimestamp: true,
      });

      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize({ id: "user-1", name: "Alice", traits: {} });

      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "for-bob",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
        noConfigChangedSinceTimestamp: true,
      });

      await client.updateContext({ id: "user-2", name: "Bob", traits: {} });

      expect(client.getValue("my-config", "default")).toBe("for-bob");
      expect(client.isReady).toBe(true);
    });

    test("is ready again after a network resume when no config changed since the previous values", async () => {
      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full({}, "2024-01-01T00:00:00.000Z"),
        noConfigChangedSinceTimestamp: true,
      });

      client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
      await client.initialize();

      client.pauseNetwork();
      await client.resumeNetwork();

      expect(client.isReady).toBe(true);
    });

    test("continues polling but does not emit configsUpdated on a 204 response", async () => {
      let updateCount = 0;
      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "initial",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
      });

      client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
      client.on("configsUpdated", () => updateCount++);
      await client.initialize();
      expect(updateCount).toBe(1);
      expect(client.getValue("my-config", "default")).toBe("initial");

      // Server reports no changes — switch to 204 and trigger two polls
      await commands.mswUseHandlers({ url: POLL_URL, status: 204 });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        async () => expect((await commands.mswGetPayloads()).length).toBeGreaterThanOrEqual(1),
        { timeout: 1_000 },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        async () => expect((await commands.mswGetPayloads()).length).toBeGreaterThanOrEqual(2),
        { timeout: 1_000 },
      );

      expect(updateCount).toBe(1); // no new events emitted for 204 responses
      expect(client.getValue("my-config", "default")).toBe("initial"); // value preserved from initial load
    });

    test("emits configsUpdated each time a poll returns new config state", async () => {
      let updateCount = 0;
      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "v1",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
      });

      client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
      client.on("configsUpdated", () => updateCount++);
      await client.initialize();
      expect(updateCount).toBe(1);

      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "v2",
            },
          },
          "2024-01-02T00:00:00.000Z",
        ),
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(updateCount).toBeGreaterThanOrEqual(2), { timeout: 1_000 });
      expect(client.getValue("my-config", "default")).toBe("v2");
    });

    test("stops polling after dispose", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });

      client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
      await client.initialize();

      // Trigger a poll and confirm the polling loop is active before stopping it
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        async () => {
          const payloads = await commands.mswGetPayloads();
          expect(payloads.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 1_000 },
      );

      client.dispose();

      // Reset tracking, advance past further intervals, and verify no more requests arrive
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full() });
      await vi.advanceTimersByTimeAsync(120_000);
      await sleep(100); // real-time settle for any I/O that may still be in flight
      expect(await commands.mswWasRequestReceived()).toBe(false);
    });

    test("keeps polling after a 429 response on initialize", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 429 });

      client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
      await client.initialize();
      expect(client.isReady).toBe(false);

      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "recovered",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(client.getValue("my-config", "default")).toBe("recovered"), {
        timeout: 1_000,
      });
      expect(client.isReady).toBe(true);
    });

    test("keeps polling after a transient failure on initialize", async () => {
      await commands.mswUseHandlers({ url: POLL_URL, status: 500 });

      client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
      await client.initialize();
      expect(client.isReady).toBe(false);

      await commands.mswUseHandlers({
        url: POLL_URL,
        responseBody: full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "recovered",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
      });

      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(client.getValue("my-config", "default")).toBe("recovered"), {
        timeout: 1_000,
      });
      expect(client.isReady).toBe(true);
    });

    describe("a call paused, closed or replaced before its first response", () => {
      const alice = { id: "user-1", name: "Alice", traits: {} };
      const bob = { id: "user-2", name: "Bob", traits: {} };
      const configsByContextId: Record<string, object> = {
        "user-1": full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "for-alice",
            },
          },
          "2024-01-01T00:00:00.000Z",
        ),
        "user-2": full(
          {
            "my-config": {
              id: "00000000-0000-0000-0000-000000000001",
              key: "my-config",
              type: "string",
              value: "for-bob",
            },
          },
          "2024-01-02T00:00:00.000Z",
        ),
      };

      type PollingRequest = { contextId: string; lastUpdateTimestamp: string | undefined };

      const rejectsOnAbort = (signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });

      const stubPollingServer = () => {
        const requests: PollingRequest[] = [];
        const heldResponses = new Map<string, Deferred<undefined>>();
        vi.stubGlobal("fetch", async (_url: string, init: RequestInit & { signal: AbortSignal }) => {
          const body = JSON.parse(init.body as string);
          const contextId: string = body.givenContext.id;
          requests.push({ contextId, lastUpdateTimestamp: body.lastUpdateTimestamp });
          const heldResponse = heldResponses.get(contextId);
          if (heldResponse) {
            await Promise.race([heldResponse.promise, rejectsOnAbort(init.signal)]);
          }
          return Response.json(configsByContextId[contextId]);
        });
        const holdResponsesTo = (context: { id: string }) => {
          const heldResponse = deferred<undefined>();
          heldResponses.set(context.id, heldResponse);
          return () => heldResponse.resolve(undefined);
        };
        return { requests, holdResponsesTo };
      };

      beforeEach(() => {
        vi.mocked(telemetryClient.updateContext).mockClear();
      });

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      test("keeps the updated context and its values when the initialize response lands after the context update's", async () => {
        const server = stubPollingServer();
        const releaseAlice = server.holdResponsesTo(alice);
        const updatedContexts: unknown[] = [];
        client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
        client.on("contextUpdated", ({ context }) => updatedContexts.push(context));
        const initializing = client.initialize(alice);
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));

        await client.updateContext(bob);
        releaseAlice();
        await initializing;

        expect(client.context).toEqual(bob);
        expect(client.getValue("my-config", "default")).toBe("for-bob");
        expect(updatedContexts).toEqual([bob]);
        expect(vi.mocked(telemetryClient.updateContext).mock.calls).toEqual([[bob]]);

        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(server.requests).toHaveLength(3));

        expect(server.requests[2]).toEqual({ contextId: "user-2", lastUpdateTimestamp: "2024-01-02T00:00:00.000Z" });
      });

      test("polls with the updated context when the initialize request runs past its timeout after a context update", async () => {
        const server = stubPollingServer();
        server.holdResponsesTo(alice);
        client = createClient("sdk-key", {
          logger,
          connection: { mode: "polling", pollingInterval: 60, timeout: 500 },
        });
        const initializing = client.initialize(alice);
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));

        await client.updateContext(bob);
        await initializing;
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(server.requests).toHaveLength(3));

        expect(server.requests[2]).toEqual({ contextId: "user-2", lastUpdateTimestamp: "2024-01-02T00:00:00.000Z" });
      });

      test("returns from a replaced initialize once the updated context's values arrive", async () => {
        const server = stubPollingServer();
        const releaseAlice = server.holdResponsesTo(alice);
        const releaseBob = server.holdResponsesTo(bob);
        let initialized = false;
        client = createClient("sdk-key", { logger, connection: { mode: "polling" } });
        const initializing = client.initialize(alice).then(() => {
          initialized = true;
        });
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));
        const updating = client.updateContext(bob);
        await vi.waitFor(() => expect(server.requests).toHaveLength(2));

        releaseAlice();
        await sleep(100);

        expect(initialized).toBe(false);

        releaseBob();
        await sleep(100);

        expect(initialized).toBe(true);
        expect(client.isReady).toBe(true);
        expect(client.getValue("my-config", "default")).toBe("for-bob");

        await initializing;
        await updating;
      });

      test("returns from a replaced initialize at its timeout when paused before the context update's response", async () => {
        const server = stubPollingServer();
        const releaseAlice = server.holdResponsesTo(alice);
        server.holdResponsesTo(bob);
        let initialized = false;
        client = createClient("sdk-key", { logger, connection: { mode: "polling", timeout: 500 } });
        const initializing = client.initialize(alice).then(() => {
          initialized = true;
        });
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));
        const updating = client.updateContext(bob);
        await vi.waitFor(() => expect(server.requests).toHaveLength(2));
        releaseAlice();
        await sleep(50);

        client.pauseNetwork();
        await sleep(100);

        expect(initialized).toBe(false);

        await sleep(450);

        expect(initialized).toBe(true);

        await initializing;
        await updating;
      });

      test("applies no values, stays not ready and does not poll when paused before the first response", async () => {
        const server = stubPollingServer();
        const releaseAlice = server.holdResponsesTo(alice);
        const readyEvents: unknown[] = [];
        client = createClient("sdk-key", {
          logger,
          connection: { mode: "polling", pollingInterval: 60, timeout: 300 },
        });
        client.on("clientReady", (event) => readyEvents.push(event));
        const initializing = client.initialize(alice);
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));

        client.pauseNetwork();
        releaseAlice();
        await initializing;
        await vi.advanceTimersByTimeAsync(120_000);

        expect(client.getValue("my-config", "default")).toBe("default");
        expect(client.isReady).toBe(false);
        expect(readyEvents).toEqual([]);
        expect(server.requests).toHaveLength(1);
        expect(client.context).toEqual(alice);
      });

      test("returns from a paused initialize once the values arrive after the network resumes", async () => {
        const server = stubPollingServer();
        const releaseAlice = server.holdResponsesTo(alice);
        let initialized = false;
        client = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
        const initializing = client.initialize(alice).then(() => {
          initialized = true;
        });
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));
        client.pauseNetwork();
        releaseAlice();
        await sleep(50);

        const resuming = client.resumeNetwork();
        await sleep(100);

        expect(initialized).toBe(true);
        expect(client.isReady).toBe(true);
        expect(client.getValue("my-config", "default")).toBe("for-alice");

        await initializing;
        await resuming;
      });

      test("returns without applying values and does not poll when closed before the first response", async () => {
        const server = stubPollingServer();
        const releaseAlice = server.holdResponsesTo(alice);
        let initialized = false;
        const closingClient = createClient("sdk-key", { logger, connection: { mode: "polling", pollingInterval: 60 } });
        client = closingClient;
        const initializing = closingClient.initialize(alice).then(() => {
          initialized = true;
        });
        await vi.waitFor(() => expect(server.requests).toHaveLength(1));

        await closingClient.close();
        releaseAlice();
        await sleep(50);
        await vi.advanceTimersByTimeAsync(120_000);

        expect(initialized).toBe(true);
        expect(closingClient.getValue("my-config", "default")).toBe("default");
        expect(server.requests).toHaveLength(1);
        expect(closingClient.context).toEqual(alice);

        await initializing;
      });
    });
  });

  test("returns from initialize if the timeout is reached, but eventually connects", async () => {
    await commands.mswUseSseHandler(
      SSE_URL,
      [
        [
          {
            delay: 100,
            data: delta({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "Bye",
              },
            }),
          },
        ],
      ],
      100,
    );

    client = createClient("sdk-key", { logger, connection: { timeout: 150 } });

    await client.initialize();

    expect(client.isReady).toBe(false);
    await vi.waitFor(() => expect(client.isReady).toBe(true), { timeout: 2_000 });
  });

  describe("context kinds", () => {
    let capturingLogger: ReturnType<typeof createCapturingLogger>;

    beforeEach(() => {
      capturingLogger = createCapturingLogger();
      vi.mocked(telemetryClient.recordInvalidContextKind).mockClear();
      vi.mocked(telemetryClient.updateContext).mockClear();
    });

    test("initialize with a context whose kind has an uppercase letter connects with an empty context, logs one error and shows no context", async () => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger: capturingLogger }, { transport });
      const contextEvents: unknown[] = [];
      client.on("contextUpdated", (event) => contextEvents.push(event));

      const initialization = client.initialize({ id: "42", kind: "Device" });
      transport.deliver(full() as ConfigSet);
      await initialization;

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{}]);
      expect(client.context).toBeUndefined();
      expect(contextEvents).toEqual([{ context: undefined }]);
      expect(capturingLogger.error.mock.calls).toEqual([[expect.stringContaining("'Device'")]]);
    });

    test("updateContext with a context whose kind is empty stops using the previous context and shows no context", async () => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger: capturingLogger }, { transport });
      const initialization = client.initialize({ id: "42", kind: "device" });
      transport.deliver(full() as ConfigSet);
      await initialization;
      const contextEvents: unknown[] = [];
      client.on("contextUpdated", (event) => contextEvents.push(event));

      await client.updateContext({ id: "43", kind: "" });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{ id: "42", kind: "device" }, {}]);
      expect(client.context).toBeUndefined();
      expect(contextEvents).toEqual([{ context: undefined }]);
      expect(vi.mocked(telemetryClient.updateContext).mock.calls).toEqual([[{ id: "42", kind: "device" }], [undefined]]);
      expect(capturingLogger.error.mock.calls).toEqual([[expect.stringContaining("''")]]);
    });

    test("counts one invalid submission per initialization or context update and none on a network resume", async () => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger: capturingLogger }, { transport });

      const initialization = client.initialize({ id: "42", kind: "Device" });
      transport.deliver(full() as ConfigSet);
      await initialization;
      client.pauseNetwork();
      await client.resumeNetwork();
      await client.updateContext({ id: "42", kind: " tenant " });

      expect(vi.mocked(telemetryClient.recordInvalidContextKind).mock.calls).toEqual([["Device"], [" tenant "]]);
      expect(transport.connectCalls.map((call) => call.context)).toEqual([{}, {}, {}]);
      expect(capturingLogger.error).toHaveBeenCalledTimes(2);
    });

    test("counts no invalid submission when the stream reconnects after a dropped connection", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], { status: 429 }, [{ data: full() }]]);
      client = new DefaultConfigDirectorClient(
        () => telemetryClient,
        "sdk-key",
        { sdkName: "test-sdk", sdkVersion: "1.2.0" },
        { logger: capturingLogger },
        { connectionRetryDelay: () => 10 },
      );

      await client.initialize({ id: "42", kind: "Device" });
      await vi.waitFor(
        async () => expect((await commands.mswGetPayloads()).length).toBeGreaterThanOrEqual(3),
        { timeout: 2_000 },
      );
      client.dispose();

      const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
      expect(payloads.slice(0, 3).map((payload) => payload.givenContext)).toEqual([{}, {}, {}]);
      expect(vi.mocked(telemetryClient.recordInvalidContextKind).mock.calls).toEqual([["Device"]]);
      expect(capturingLogger.error).toHaveBeenCalledTimes(1);
    });

    test("samples the first 128 characters of a long invalid kind", async () => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger: capturingLogger }, { transport });

      const initialization = client.initialize({ id: "42", kind: "D".repeat(200) });
      transport.deliver(full() as ConfigSet);
      await initialization;

      expect(vi.mocked(telemetryClient.recordInvalidContextKind).mock.calls).toEqual([["D".repeat(128)]]);
    });

    test("evaluates with no context after an invalid kind", async () => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger: capturingLogger }, { transport });
      const initialization = client.initialize({ id: "42", kind: "device" });
      transport.deliver(full() as ConfigSet);
      await initialization;
      await client.updateContext({ id: "42", kind: "Device" });
      const evaluations: unknown[] = [];
      client.on("configEvaluated", ({ evaluation }) => evaluations.push(evaluation));
      vi.mocked(telemetryClient.evaluatedConfig).mockClear();

      client.getValue("greeting", "in-code default");

      await vi.waitFor(() => expect(evaluations).toHaveLength(1));
      expect(evaluations[0]).toMatchObject({ key: "greeting", context: undefined });
      expect(telemetryClient.evaluatedConfig).toHaveBeenCalledWith(expect.objectContaining({ contextId: undefined }));
    });

    test("streaming sends a valid kind as givenContext.kind and an empty context for an invalid kind", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }], [{ data: full() }]]);
      client = createClient("sdk-key", { logger: capturingLogger });

      await client.initialize({ id: "42", kind: "Device" });
      await client.updateContext({ id: "42", kind: "device" });
      await client.updateContext({ id: "43", kind: "Tenant" });

      const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([{}, { id: "42", kind: "device" }, {}]);
      expect(client.context).toBeUndefined();
      expect(vi.mocked(telemetryClient.updateContext).mock.calls).toEqual([
        [undefined],
        [{ id: "42", kind: "device" }],
        [undefined],
      ]);
      expect(vi.mocked(telemetryClient.recordInvalidContextKind).mock.calls).toEqual([["Device"], ["Tenant"]]);
    });

    test("polling sends a valid kind as givenContext.kind, an empty context for an invalid kind, and counts no poll", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });
        client = createClient("sdk-key", { logger: capturingLogger, connection: { mode: "polling", pollingInterval: 60 } });

        await client.initialize({ id: "42", kind: "device" });
        await client.updateContext({ id: "43", kind: "Tenant" });
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(async () => expect(await commands.mswGetPayloads()).toHaveLength(3), { timeout: 1_000 });

        const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
        expect(payloads.map((payload) => payload.givenContext)).toEqual([{ id: "42", kind: "device" }, {}, {}]);
        expect(client.context).toBeUndefined();
        expect(vi.mocked(telemetryClient.recordInvalidContextKind).mock.calls).toEqual([["Tenant"]]);
        expect(capturingLogger.error).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    });
  });

  describe("context size limits", () => {
    let capturingLogger: ReturnType<typeof createCapturingLogger>;

    const traitsOfJsonBytes = (jsonBytes: number) => ({
      note: "x".repeat(jsonBytes - JSON.stringify({ note: "" }).length),
    });

    const initializeWith = async (context: ConfigDirectorContext): Promise<RecordingTransport> => {
      const transport = new RecordingTransport();
      client = createClient("sdk-key", { logger: capturingLogger }, { transport });
      const initialization = client.initialize(context);
      transport.deliver(full() as ConfigSet);
      await initialization;
      return transport;
    };

    beforeEach(() => {
      capturingLogger = createCapturingLogger();
      vi.mocked(telemetryClient.recordInvalidContextKind).mockClear();
      vi.mocked(telemetryClient.recordContextOverSizeLimit).mockClear();
    });

    test("initialize with an id of 257 characters connects with an empty context, logs the id limit and records identifier-too-long", async () => {
      const transport = await initializeWith({ id: "i".repeat(257) });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{}]);
      expect(client.context).toBeUndefined();
      expect(capturingLogger.error.mock.calls).toEqual([
        [expect.stringContaining("for initialization because its id is longer than 256 characters;")],
      ]);
      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["identifier-too-long"]]);
      expect(telemetryClient.recordInvalidContextKind).not.toHaveBeenCalled();
    });

    test("initialize with an id of 256 characters sends it", async () => {
      const transport = await initializeWith({ id: "i".repeat(256) });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{ id: "i".repeat(256) }]);
      expect(client.context).toEqual({ id: "i".repeat(256) });
      expect(capturingLogger.error).not.toHaveBeenCalled();
      expect(telemetryClient.recordContextOverSizeLimit).not.toHaveBeenCalled();
    });

    test("initialize with a name of 257 characters connects with an empty context, logs the name limit and records name-too-long", async () => {
      const transport = await initializeWith({ id: "42", name: "n".repeat(257) });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{}]);
      expect(client.context).toBeUndefined();
      expect(capturingLogger.error.mock.calls).toEqual([
        [expect.stringContaining("for initialization because its name is longer than 256 characters;")],
      ]);
      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["name-too-long"]]);
      expect(telemetryClient.recordInvalidContextKind).not.toHaveBeenCalled();
    });

    test("initialize with a name of 256 characters sends it", async () => {
      const transport = await initializeWith({ id: "42", name: "n".repeat(256) });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{ id: "42", name: "n".repeat(256) }]);
      expect(client.context).toEqual({ id: "42", name: "n".repeat(256) });
      expect(capturingLogger.error).not.toHaveBeenCalled();
      expect(telemetryClient.recordContextOverSizeLimit).not.toHaveBeenCalled();
    });

    test("initialize with traits of 65,537 bytes of JSON connects with an empty context, logs the traits limit and records traits-too-large", async () => {
      const transport = await initializeWith({ id: "42", traits: traitsOfJsonBytes(65_537) });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{}]);
      expect(client.context).toBeUndefined();
      expect(capturingLogger.error.mock.calls).toEqual([
        [expect.stringContaining("for initialization because its traits are over 64 KB of JSON;")],
      ]);
      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["traits-too-large"]]);
      expect(telemetryClient.recordInvalidContextKind).not.toHaveBeenCalled();
    });

    test("initialize with traits of exactly 65,536 bytes of JSON sends them", async () => {
      const traits = traitsOfJsonBytes(65_536);

      const transport = await initializeWith({ id: "42", traits });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{ id: "42", traits }]);
      expect(capturingLogger.error).not.toHaveBeenCalled();
      expect(telemetryClient.recordContextOverSizeLimit).not.toHaveBeenCalled();
    });

    test("initialize with traits of fewer than 65,536 characters but more than 65,536 bytes of JSON ignores the context", async () => {
      const traits = { note: "é".repeat(40_000) };

      const transport = await initializeWith({ id: "42", traits });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{}]);
      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["traits-too-large"]]);
    });

    test("initialize with an id of 200 emoji sends it, since each emoji counts as one character", async () => {
      const transport = await initializeWith({ id: "😀".repeat(200) });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{ id: "😀".repeat(200) }]);
      expect(telemetryClient.recordContextOverSizeLimit).not.toHaveBeenCalled();
    });

    test("initialize with a context over the id and the traits limits records one submission, with identifier-too-long", async () => {
      await initializeWith({ id: "i".repeat(257), traits: traitsOfJsonBytes(65_537) });

      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["identifier-too-long"]]);
      expect(capturingLogger.error).toHaveBeenCalledTimes(1);
    });

    test("initialize with a context over the id and the name limits records one submission, with identifier-too-long", async () => {
      await initializeWith({ id: "i".repeat(257), name: "n".repeat(257) });

      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["identifier-too-long"]]);
    });

    test("initialize with a context over the name and the traits limits records one submission, with name-too-long", async () => {
      await initializeWith({ id: "42", name: "n".repeat(257), traits: traitsOfJsonBytes(65_537) });

      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["name-too-long"]]);
    });

    test("initialize with an invalid kind and an id over the limit records the invalid kind only", async () => {
      await initializeWith({ id: "i".repeat(257), kind: "Device" });

      expect(vi.mocked(telemetryClient.recordInvalidContextKind).mock.calls).toEqual([["Device"]]);
      expect(telemetryClient.recordContextOverSizeLimit).not.toHaveBeenCalled();
      expect(capturingLogger.error.mock.calls).toEqual([[expect.stringContaining("'Device'")]]);
    });

    test("updateContext with a name over the limit stops using the previous context and logs that the context update was ignored", async () => {
      const transport = await initializeWith({ id: "42" });
      const contextEvents: unknown[] = [];
      client.on("contextUpdated", (event) => contextEvents.push(event));

      await client.updateContext({ id: "43", name: "n".repeat(257) });

      expect(transport.connectCalls.map((call) => call.context)).toEqual([{ id: "42" }, {}]);
      expect(client.context).toBeUndefined();
      expect(contextEvents).toEqual([{ context: undefined }]);
      expect(capturingLogger.error.mock.calls).toEqual([
        [expect.stringContaining("for context update because its name is longer than 256 characters;")],
      ]);
      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["name-too-long"]]);
    });

    test("streaming sends a context within the limits and an empty context for one over the id limit", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);
      client = createClient("sdk-key", { logger: capturingLogger });

      await client.initialize({ id: "42" });
      await client.updateContext({ id: "i".repeat(257) });

      const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([{ id: "42" }, {}]);
      expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["identifier-too-long"]]);
    });

    test("polling sends an empty context for a context over the traits limit, and counts no poll", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        await commands.mswUseHandlers({ url: POLL_URL, responseBody: full({}, "2024-01-01T00:00:00.000Z") });
        client = createClient("sdk-key", { logger: capturingLogger, connection: { mode: "polling", pollingInterval: 60 } });

        await client.initialize({ id: "42" });
        await client.updateContext({ id: "43", traits: traitsOfJsonBytes(65_537) });
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(async () => expect(await commands.mswGetPayloads()).toHaveLength(3), { timeout: 1_000 });

        const payloads = (await commands.mswGetPayloads()) as { givenContext: unknown }[];
        expect(payloads.map((payload) => payload.givenContext)).toEqual([{ id: "42" }, {}, {}]);
        expect(vi.mocked(telemetryClient.recordContextOverSizeLimit).mock.calls).toEqual([["traits-too-large"]]);
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    });

    test("initialize with traits that cannot be written as JSON hands the context to the connection as before", async () => {
      const context = { id: "42", traits: { visits: BigInt(3) } };

      const transport = await initializeWith(context);

      expect(transport.connectCalls.map((call) => call.context)).toEqual([context]);
      expect(telemetryClient.recordContextOverSizeLimit).not.toHaveBeenCalled();
    });
  });
});
