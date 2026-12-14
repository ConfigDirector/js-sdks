import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { commands } from "vitest/browser";
import { OpenFeature, ProviderEvents, ProviderNotReadyError, ProviderStatus } from "@openfeature/web-sdk";
import { ConfigDirectorProvider } from "../src";
import {
  SSE_URL,
  POLL_URL,
  TELEMETRY_URL,
  createCapturingLogger,
  createStubbedLogger,
  deferred,
  forgetCachedValues,
} from "./helpers";

const full = (configs: object = {}) => ({
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "full",
  configs,
});

const delta = (configs: object = {}) => ({
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "delta",
  configs,
});

const stringConfig = (key: string, value: string) => ({
  [key]: { id: "00000000-0000-0000-0000-000000000001", key, type: "string", value },
});

const boolConfig = (key: string, value: boolean) => ({
  [key]: { id: "00000000-0000-0000-0000-000000000002", key, type: "boolean", value: String(value) },
});

const numberConfig = (key: string, value: number) => ({
  [key]: { id: "00000000-0000-0000-0000-000000000003", key, type: "integer", value: String(value) },
});

const jsonConfig = (key: string, value: unknown) => ({
  [key]: { id: "00000000-0000-0000-0000-000000000004", key, type: "json", value: JSON.stringify(value) },
});

const logger = createStubbedLogger();

const CACHED_VALUES_STORAGE_KEY =
  "configdirector-sdk:cached-values:123b130936aac74303517cf354911163d0971d5eeae87566308ec1800904cd1371f564593069b60bd7f544850b9e9c48";

// These tests exercise ConfigDirectorProvider the way a real consumer would: registered with the
// OpenFeature web SDK and evaluated through an OpenFeature client, with the ConfigDirector SDK
// server stubbed out via msw.
describe("ConfigDirectorProvider (via @openfeature/web-sdk)", () => {
  beforeAll(async () => {
    await commands.mswSetup();
  });

  beforeEach(forgetCachedValues);

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await OpenFeature.clearProviders();
    await OpenFeature.clearContexts();
    OpenFeature.clearHandlers();
    OpenFeature.clearHooks();
    await OpenFeature.close();
    forgetCachedValues();
  });

  afterAll(async () => {
    await commands.mswTeardown();
  });

  test("resolves boolean, string, number, and object flags once the provider is ready", async () => {
    await commands.mswUseSseHandler(SSE_URL, [
      [
        {
          data: full({
            ...boolConfig("show-banner", true),
            ...stringConfig("greeting", "Bye"),
            ...numberConfig("max-items", 42),
            ...jsonConfig("settings", { theme: "dark" }),
          }),
        },
      ],
    ]);

    await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
    const client = OpenFeature.getClient();

    expect(client.getBooleanValue("show-banner", false)).toBe(true);
    expect(client.getStringValue("greeting", "Hello")).toBe("Bye");
    expect(client.getNumberValue("max-items", 0)).toBe(42);
    expect(client.getObjectValue("settings", { theme: "light" })).toEqual({ theme: "dark" });

    const payloads = await commands.mswGetPayloads();
    expect((payloads[0] as any)?.clientSdkKey).toBe("sdk-key");
    expect((payloads[0] as any)?.metaContext).toMatchObject({
      sdkName: "js-openfeature-web-provider",
      sdkVersion: "__VERSION__",
    });
  });

  test("serves offline values to OpenFeature evaluations without a client SDK key or a request", async () => {
    await commands.mswUseHandlers({ url: SSE_URL }, { url: POLL_URL });

    await OpenFeature.setProviderAndWait(
      new ConfigDirectorProvider({
        logger,
        metadata: { appName: "offline-app" },
        connection: { mode: "offline", values: { "show-banner": true, greeting: "Bye", "max-items": 42 } },
      }),
      { targetingKey: "offline-user-123" },
    );
    const client = OpenFeature.getClient();

    expect(client.getBooleanValue("show-banner", false)).toBe(true);
    expect(client.getStringValue("greeting", "Hello")).toBe("Bye");
    expect(client.getNumberValue("max-items", 0)).toBe(42);
    await OpenFeature.clearProviders();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(JSON.stringify(await commands.mswGetPayloads())).not.toMatch(/offline-(app|user)/);
  });

  test("returns the caller-supplied default value when a flag was not sent by the server", async () => {
    await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

    await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
    const client = OpenFeature.getClient();

    expect(client.getBooleanValue("missing-flag", true)).toBe(true);
    expect(client.getStringValue("missing-flag", "fallback")).toBe("fallback");
    expect(client.getNumberValue("missing-flag", 7)).toBe(7);
  });

  test("maps the OpenFeature evaluation context passed to setProviderAndWait onto the ConfigDirector context", async () => {
    await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

    await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }), {
      targetingKey: "user-123",
      name: "Ada Lovelace",
      traits: { email: "ada@example.com" },
      anonymous: false,
    });

    const payloads = await commands.mswGetPayloads();
    expect((payloads[0] as any)?.givenContext).toEqual({
      id: "user-123",
      name: "Ada Lovelace",
      traits: { email: "ada@example.com" },
      anonymous: false,
    });
  });

  test("re-evaluates flags after the OpenFeature context changes", async () => {
    await commands.mswUseSseHandler(SSE_URL, [
      [{ data: full(stringConfig("greeting", "Hello")) }],
      [{ data: full(stringConfig("greeting", "Bye")) }],
    ]);

    await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
    const client = OpenFeature.getClient();
    expect(client.getStringValue("greeting", "default")).toBe("Hello");

    await OpenFeature.setContext({ targetingKey: "user-1", name: "Alice" });

    expect(client.getStringValue("greeting", "default")).toBe("Bye");

    const payloads = await commands.mswGetPayloads();
    expect(payloads).toHaveLength(2);
    expect((payloads[0] as any)?.givenContext).toEqual({});
    expect((payloads[1] as any)?.givenContext).toEqual({ id: "user-1", name: "Alice" });
  });

  test("supports the 'polling' connection mode configured via clientOptions", async () => {
    await commands.mswUseHandlers({
      url: POLL_URL,
      responseBody: full(stringConfig("greeting", "from-pull")),
    });

    await OpenFeature.setProviderAndWait(
      new ConfigDirectorProvider("sdk-key", { logger, connection: { mode: "polling" } }),
    );

    expect(OpenFeature.getClient().getStringValue("greeting", "default")).toBe("from-pull");
  });

  test("onClose disposes the underlying ConfigDirector client without throwing", async () => {
    await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

    const provider = new ConfigDirectorProvider("sdk-key", { logger });
    await OpenFeature.setProviderAndWait(provider);

    await expect(OpenFeature.clearProviders()).resolves.toBeUndefined();
  });

  describe("context kinds", () => {
    const givenContexts = async () =>
      ((await commands.mswGetPayloads()) as { givenContext: unknown }[]).map((payload) => payload.givenContext);

    test("maps a top-level kind onto the ConfigDirector context kind on initialization", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }), {
        targetingKey: "42",
        kind: "device",
      });

      expect(await givenContexts()).toEqual([{ id: "42", kind: "device" }]);
    });

    test("maps a top-level kind onto the ConfigDirector context kind when the context changes", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }], [{ data: full() }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      await OpenFeature.setContext({ targetingKey: "42", kind: "tenant" });

      expect(await givenContexts()).toEqual([{}, { id: "42", kind: "tenant" }]);
    });

    test("keeps a kind inside traits as an ordinary trait", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }), {
        targetingKey: "42",
        traits: { kind: "device" },
      });

      expect(await givenContexts()).toEqual([{ id: "42", traits: { kind: "device" } }]);
    });

    test("initializes successfully with an invalid kind, connecting with no context and logging an error", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(stringConfig("greeting", "hello everyone")) }]]);
      const capturingLogger = createCapturingLogger();

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger: capturingLogger }), {
        targetingKey: "42",
        kind: "Tenant",
      });

      const client = OpenFeature.getClient();
      expect(client.providerStatus).toBe(ProviderStatus.READY);
      expect(client.getStringDetails("greeting", "in-code default")).toMatchObject({ value: "hello everyone" });
      expect(client.getStringDetails("greeting", "in-code default").errorCode).toBeUndefined();
      expect(await givenContexts()).toEqual([{}]);
      expect(capturingLogger.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("'Tenant'"));
    });

    test("initializes successfully with traits over 64 KB of JSON, connecting with no context and logging an error", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(stringConfig("greeting", "hello everyone")) }]]);
      const capturingLogger = createCapturingLogger();

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger: capturingLogger }), {
        targetingKey: "42",
        traits: { note: "x".repeat(65_537) },
      });

      const client = OpenFeature.getClient();
      expect(client.providerStatus).toBe(ProviderStatus.READY);
      expect(client.getStringDetails("greeting", "in-code default")).toMatchObject({ value: "hello everyone" });
      expect(client.getStringDetails("greeting", "in-code default").errorCode).toBeUndefined();
      expect(await givenContexts()).toEqual([{}]);
      expect(capturingLogger.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("its traits are over 64 KB of JSON"),
      );
    });

    test("changes the context successfully with a top-level kind that is not text, connecting with no context", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [{ data: full(stringConfig("greeting", "hello 42")) }],
        [{ data: full(stringConfig("greeting", "hello everyone")) }],
      ]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }), { targetingKey: "42" });
      const client = OpenFeature.getClient();
      expect(client.getStringValue("greeting", "in-code default")).toBe("hello 42");

      await OpenFeature.setContext({ targetingKey: "42", kind: 42 });

      expect(client.providerStatus).toBe(ProviderStatus.READY);
      expect(client.getStringValue("greeting", "in-code default")).toBe("hello everyone");
      expect(await givenContexts()).toEqual([{ id: "42" }, {}]);
    });
  });

  describe("evaluation details", () => {
    test("resolves a served value with TARGETING_MATCH and its value ID as the variant", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "dark-mode": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "dark-mode",
                type: "boolean",
                value: "true",
                valueId: "value-id-dark-mode-on",
              },
            }),
          },
        ],
      ]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getBooleanDetails("dark-mode", false);

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: true,
        reason: "TARGETING_MATCH",
        variant: "value-id-dark-mode-on",
      });
    });

    test("resolves a value kept on the device with CACHED and its value ID as the variant", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "dark-mode": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "dark-mode",
                type: "boolean",
                value: "true",
                valueId: "value-id-dark-mode-on",
              },
            }),
          },
        ],
      ]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      await vi.waitFor(() => expect(localStorage.getItem(CACHED_VALUES_STORAGE_KEY)).not.toBeNull());
      await OpenFeature.clearProviders();
      await commands.mswUseHandlers({ url: SSE_URL, status: 503 });
      const client = OpenFeature.getClient();
      await expect(
        OpenFeature.setProviderAndWait(
          new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
        ),
      ).rejects.toThrow(ProviderNotReadyError);
      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.STALE));

      const details = client.getBooleanDetails("dark-mode", false);

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: true,
        reason: "CACHED",
        variant: "value-id-dark-mode-on",
      });
    });

    test("resolves a named variation with its name as the variant", async () => {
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
              },
            }),
          },
        ],
      ]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getStringDetails("checkout-cta-copy", "in-code default");

      expect(details).toEqual({
        flagKey: "checkout-cta-copy",
        flagMetadata: {},
        value: "Try it free",
        reason: "TARGETING_MATCH",
        variant: "treatment",
      });
    });

    test("resolves an unnamed variation with its value ID as the variant", async () => {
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
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getStringDetails("checkout-cta-copy", "in-code default");

      expect(details).toEqual({
        flagKey: "checkout-cta-copy",
        flagMetadata: {},
        value: "Get started",
        reason: "TARGETING_MATCH",
        variant: "value-id-get-started",
      });
    });

    test("resolves a named variation kept on the device with CACHED and its name as the variant", async () => {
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
              },
            }),
          },
        ],
      ]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      await vi.waitFor(() => expect(localStorage.getItem(CACHED_VALUES_STORAGE_KEY)).not.toBeNull());
      await OpenFeature.clearProviders();
      await commands.mswUseHandlers({ url: SSE_URL, status: 503 });
      const client = OpenFeature.getClient();
      await expect(
        OpenFeature.setProviderAndWait(
          new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
        ),
      ).rejects.toThrow(ProviderNotReadyError);
      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.STALE));

      const details = client.getStringDetails("checkout-cta-copy", "in-code default");

      expect(details).toEqual({
        flagKey: "checkout-cta-copy",
        flagMetadata: {},
        value: "Try it free",
        reason: "CACHED",
        variant: "treatment",
      });
    });

    test("resolves a config without a value to the in-code default value with DEFAULT", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              greeting: {
                id: "00000000-0000-0000-0000-000000000001",
                key: "greeting",
                type: "string",
                value: null,
              },
            }),
          },
        ],
      ]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getStringDetails("greeting", "Hello");

      expect(details).toEqual({
        flagKey: "greeting",
        flagMetadata: {},
        value: "Hello",
        reason: "DEFAULT",
      });
    });

    test("resolves a config that does not exist to the in-code default value with FLAG_NOT_FOUND", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getBooleanDetails("missing-flag", false);

      expect(details).toEqual({
        flagKey: "missing-flag",
        flagMetadata: {},
        value: false,
        reason: "ERROR",
        errorCode: "FLAG_NOT_FOUND",
        errorMessage: expect.stringMatching(/\S/),
      });
    });

    test("resolves a flag before values arrive to the in-code default value with PROVIDER_NOT_READY", async () => {
      await commands.mswUseHandlers({ url: SSE_URL, status: 503 });
      const client = OpenFeature.getClient();
      await expect(
        OpenFeature.setProviderAndWait(
          new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
        ),
      ).rejects.toThrow(ProviderNotReadyError);
      expect(client.providerStatus).toBe(ProviderStatus.ERROR);

      const details = client.getBooleanDetails("dark-mode", false);

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: false,
        reason: "ERROR",
        errorCode: "PROVIDER_NOT_READY",
        errorMessage: expect.stringMatching(/\S/),
      });
    });

    test("resolves a boolean config read as a string to the in-code default value with TYPE_MISMATCH", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(boolConfig("dark-mode", true)) }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getStringDetails("dark-mode", "off");

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: "off",
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
        errorMessage: expect.stringMatching(/\S/),
      });
    });

    test("resolves a string config that is not a number read as a number to the in-code default value with TYPE_MISMATCH", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(stringConfig("max-items", "many")) }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getNumberDetails("max-items", 7);

      expect(details).toEqual({
        flagKey: "max-items",
        flagMetadata: {},
        value: 7,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
        errorMessage: expect.stringMatching(/\S/),
      });
    });

    test("resolves a json config with malformed JSON to the in-code default value with TYPE_MISMATCH", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              settings: {
                id: "00000000-0000-0000-0000-000000000004",
                key: "settings",
                type: "json",
                value: "not-valid-json{",
              },
            }),
          },
        ],
      ]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getObjectDetails("settings", { theme: "light" });

      expect(details).toEqual({
        flagKey: "settings",
        flagMetadata: {},
        value: { theme: "light" },
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
        errorMessage: expect.stringMatching(/\S/),
      });
    });

    test("resolves a string config that is not a boolean read as a boolean to the in-code default value with TYPE_MISMATCH", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(stringConfig("dark-mode", "sometimes")) }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = OpenFeature.getClient().getBooleanDetails("dark-mode", false);

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: false,
        reason: "ERROR",
        errorCode: "TYPE_MISMATCH",
        errorMessage: expect.stringMatching(/\S/),
      });
    });
  });

  describe("hooks", () => {
    test("runs an after hook that sees TARGETING_MATCH and the value ID for a served value", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "new-checkout": {
                id: "00000000-0000-0000-0000-000000000002",
                key: "new-checkout",
                type: "boolean",
                value: "true",
                valueId: "value-id-new-checkout-on",
              },
            }),
          },
        ],
      ]);
      const afterHookDetails: unknown[] = [];
      OpenFeature.addHooks({ after: (_hookContext, details) => void afterHookDetails.push(details) });
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      OpenFeature.getClient().getBooleanValue("new-checkout", false);

      expect(afterHookDetails).toEqual([
        expect.objectContaining({ reason: "TARGETING_MATCH", variant: "value-id-new-checkout-on" }),
      ]);
    });

    test("runs an error hook that sees FLAG_NOT_FOUND for a config that does not exist", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(boolConfig("new-checkout", true)) }]]);
      const errorHookErrors: unknown[] = [];
      OpenFeature.addHooks({ error: (_hookContext, error) => void errorHookErrors.push(error) });
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const value = OpenFeature.getClient().getBooleanValue("new-chekout", false);

      expect(value).toBe(false);
      expect(errorHookErrors).toEqual([expect.objectContaining({ code: "FLAG_NOT_FOUND" })]);
    });
  });

  describe("events", () => {
    test("notifies an OpenFeature client of PROVIDER_READY and PROVIDER_CONFIGURATION_CHANGED once the initial snapshot arrives", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(stringConfig("greeting", "Hello")) }]]);

      const client = OpenFeature.getClient();

      const readyEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Ready, (details: unknown) => readyEvents.push(details));
      const flagsChanged: (readonly string[] | undefined)[] = [];
      client.addHandler(ProviderEvents.ConfigurationChanged, (details: unknown) =>
        flagsChanged.push((details as { flagsChanged?: string[] } | undefined)?.flagsChanged),
      );

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      expect(readyEvents.length).toBeGreaterThanOrEqual(1);
      expect(flagsChanged).toEqual([["greeting"]]);
    });

    test("emits PROVIDER_CONFIGURATION_CHANGED for each config push received after the provider is ready", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          { data: full(stringConfig("greeting", "Hello")) },
          { data: delta(stringConfig("greeting", "Updated")) },
        ],
      ]);

      const client = OpenFeature.getClient();
      const flagsChanged: (readonly string[] | undefined)[] = [];
      client.addHandler(ProviderEvents.ConfigurationChanged, (details: unknown) =>
        flagsChanged.push((details as { flagsChanged?: string[] } | undefined)?.flagsChanged),
      );

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      expect(flagsChanged).toEqual([["greeting"], ["greeting"]]);
      expect(client.getStringValue("greeting", "default")).toBe("Updated");
    });

    test("lists a flag removed by a full config push in PROVIDER_CONFIGURATION_CHANGED", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          { data: full({ ...stringConfig("greeting", "Hello"), ...stringConfig("farewell", "Bye") }) },
          { delay: 10, data: full(stringConfig("greeting", "Hello")) },
        ],
      ]);

      const client = OpenFeature.getClient();
      const flagsChanged: (readonly string[] | undefined)[] = [];
      client.addHandler(ProviderEvents.ConfigurationChanged, (details: unknown) =>
        flagsChanged.push((details as { flagsChanged?: string[] } | undefined)?.flagsChanged),
      );

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      await vi.waitFor(() => expect(flagsChanged).toHaveLength(2), { timeout: 2_000 });
      expect(flagsChanged[1]).toEqual(["greeting", "farewell"]);
      expect(client.getStringValue("farewell", "default")).toBe("default");
    });

    test("onContextChange puts the OpenFeature client in PROVIDER_RECONCILING, never PROVIDER_STALE, before the reconciled PROVIDER_CONFIGURATION_CHANGED and PROVIDER_CONTEXT_CHANGED", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [{ data: full(stringConfig("greeting", "Hello")) }],
        [{ data: full(stringConfig("greeting", "Bye")) }],
      ]);

      const client = OpenFeature.getClient();
      const order: string[] = [];
      const statuses: string[] = [];
      client.addHandler(ProviderEvents.Stale, () => order.push("stale"));
      client.addHandler(ProviderEvents.Reconciling, () => {
        statuses.push(client.providerStatus);
        order.push("reconciling");
      });
      client.addHandler(ProviderEvents.ConfigurationChanged, () => order.push("configurationChanged"));
      client.addHandler(ProviderEvents.ContextChanged, () => order.push("contextChanged"));
      client.addHandler(ProviderEvents.Ready, () => order.push("ready"));

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      order.length = 0;

      await OpenFeature.setContext({ targetingKey: "user-1" });

      expect(statuses).toEqual([ProviderStatus.RECONCILING]);
      expect(order).toEqual(["reconciling", "configurationChanged", "contextChanged"]);
      expect(client.providerStatus).toBe(ProviderStatus.READY);
      expect(client.getStringValue("greeting", "default")).toBe("Bye");
    });
  });

  describe("when ConfigDirector does not become ready in time", () => {
    test("rejects registration with PROVIDER_NOT_READY, serves defaults, and reports ready once config state arrives", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ delay: 400, data: full(boolConfig("dark-mode", true)) }]]);

      const client = OpenFeature.getClient();
      const errorEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Error, (details: unknown) => errorEvents.push(details));

      await expect(
        OpenFeature.setProviderAndWait(
          new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
        ),
      ).rejects.toThrow(ProviderNotReadyError);

      expect(client.providerStatus).toBe(ProviderStatus.ERROR);
      expect(errorEvents).toHaveLength(1);
      expect(client.getBooleanValue("dark-mode", false)).toBe(false);

      const readyEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Ready, (details: unknown) => readyEvents.push(details));

      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.READY), { timeout: 2_000 });

      expect(readyEvents).toHaveLength(1);
      expect(client.getBooleanValue("dark-mode", false)).toBe(true);
    });

    test("reports an error after a context change, keeps the previous context's values, and recovers", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [{ data: full(stringConfig("greeting", "Hello")) }],
        [{ delay: 400, data: full(stringConfig("greeting", "Bye")) }],
      ]);

      await OpenFeature.setProviderAndWait(
        new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
      );
      const client = OpenFeature.getClient();
      const errorEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Error, (details: unknown) => errorEvents.push(details));

      await OpenFeature.setContext({ targetingKey: "user-1" });

      expect(client.providerStatus).toBe(ProviderStatus.ERROR);
      expect(errorEvents).toHaveLength(1);
      expect(client.getStringValue("greeting", "default")).toBe("Hello");

      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.READY), { timeout: 2_000 });

      expect(client.getStringValue("greeting", "default")).toBe("Bye");
    });

    test("reports ready once when a retry is accepted after ConfigDirector rejected the SDK key", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      await commands.mswUseSseHandler(SSE_URL, [
        { status: 401 },
        [{ data: full(boolConfig("dark-mode", true)) }],
      ]);
      const client = OpenFeature.getClient();

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await expect(
        OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger })),
      ).rejects.toThrow(ProviderNotReadyError);
      expect(client.providerStatus).toBe(ProviderStatus.ERROR);
      const readyEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Ready, (details: unknown) => readyEvents.push(details));
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();

      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.READY), { timeout: 2_000 });
      expect(readyEvents).toHaveLength(1);
      expect(client.getBooleanValue("dark-mode", false)).toBe(true);
    });
  });

  describe("with values kept on the device", () => {
    test("reports the stale status and serves the device's values after a timeout, then ready once live values arrive", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(boolConfig("dark-mode", true)) }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      await vi.waitFor(() => expect(localStorage.getItem(CACHED_VALUES_STORAGE_KEY)).not.toBeNull());
      await OpenFeature.clearProviders();
      await commands.mswUseSseHandler(SSE_URL, [[{ delay: 400, data: full(boolConfig("dark-mode", false)) }]]);
      const client = OpenFeature.getClient();
      const statusEvents: string[] = [];
      client.addHandler(ProviderEvents.Error, () => statusEvents.push("error"));
      client.addHandler(ProviderEvents.Stale, () => statusEvents.push("stale"));
      client.addHandler(ProviderEvents.Ready, () => statusEvents.push("ready"));

      await expect(
        OpenFeature.setProviderAndWait(
          new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
        ),
      ).rejects.toThrow(ProviderNotReadyError);

      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.STALE));
      expect(client.getBooleanValue("dark-mode", false)).toBe(true);

      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.READY), { timeout: 2_000 });

      expect(client.getBooleanValue("dark-mode", true)).toBe(false);
      expect(statusEvents).toEqual(["error", "stale", "ready"]);
    });

    test("reports the stale status when a slow provider delivers the device's values after the timeout", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(boolConfig("dark-mode", true)) }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      await vi.waitFor(() => expect(localStorage.getItem(CACHED_VALUES_STORAGE_KEY)).not.toBeNull());
      await OpenFeature.clearProviders();
      await commands.mswUseHandlers({ url: SSE_URL, status: 503 });
      const storedEntryRead = deferred<string | null>();
      const slowProvider = {
        read: () => storedEntryRead.promise,
        write: () => {},
        remove: () => {},
        sizeLimit: () => 256 * 1024,
      };
      const client = OpenFeature.getClient();
      await expect(
        OpenFeature.setProviderAndWait(
          new ConfigDirectorProvider("sdk-key", {
            logger,
            connection: { timeout: 100 },
            caching: { provider: slowProvider },
          }),
        ),
      ).rejects.toThrow(ProviderNotReadyError);
      expect(client.providerStatus).toBe(ProviderStatus.ERROR);
      expect(client.getBooleanValue("dark-mode", false)).toBe(false);

      storedEntryRead.resolve(localStorage.getItem(CACHED_VALUES_STORAGE_KEY));

      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.STALE));
      expect(client.getBooleanValue("dark-mode", false)).toBe(true);
    });

    test("reports the stale status again when a context change cannot connect", async () => {
      await commands.mswUseSseHandler(SSE_URL, [[{ data: full(boolConfig("dark-mode", true)) }]]);
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      await vi.waitFor(() => expect(localStorage.getItem(CACHED_VALUES_STORAGE_KEY)).not.toBeNull());
      await OpenFeature.clearProviders();
      await commands.mswUseHandlers({ url: SSE_URL, status: 503 });
      const client = OpenFeature.getClient();
      await expect(
        OpenFeature.setProviderAndWait(
          new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
        ),
      ).rejects.toThrow(ProviderNotReadyError);
      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.STALE));

      await OpenFeature.setContext({ targetingKey: "user-1" });

      expect(client.providerStatus).toBe(ProviderStatus.ERROR);
      await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.STALE));
      expect(client.getBooleanValue("dark-mode", false)).toBe(true);
    });
  });

  describe("track", () => {
    type TrackedEventEntry = {
      name: string;
      contextKind?: string;
      contextIdentifier?: string;
      value?: number;
      details?: Record<string, unknown>;
      happenedAt: string;
    };
    type TelemetryReport = { discreteEvents?: { trackedEvents?: TrackedEventEntry[] } };

    beforeEach(async () => {
      await commands.mswUseHandlers({ url: POLL_URL, responseBody: full() }, { url: TELEMETRY_URL, status: 202 });
    });

    afterEach(() => vi.useRealTimers());

    const pollingProvider = () => new ConfigDirectorProvider("sdk-key", { logger, connection: { mode: "polling" } });

    const trackedEventsSentOnClose = async (): Promise<TrackedEventEntry[]> => {
      await OpenFeature.close();
      return vi.waitFor(
        async () => {
          const payloads = (await commands.mswGetPayloads()) as TelemetryReport[];
          const entries = payloads.flatMap((payload) => payload.discreteEvents?.trackedEvents ?? []);
          if (entries.length === 0) {
            throw new Error("No tracked event was sent yet");
          }
          return entries;
        },
        { timeout: 8_000, interval: 50 },
      );
    };

    test("reports a tracked event to ConfigDirector with its value, its other details and the context OpenFeature holds", async () => {
      await OpenFeature.setContext({ targetingKey: "acme", kind: "organization" });
      await OpenFeature.setProviderAndWait(pollingProvider());
      vi.setSystemTime(new Date("2026-11-05T10:00:05.000Z"));

      OpenFeature.getClient().track("checkout-completed", { value: 49.9, plan: "pro", seats: 3 });

      expect(await trackedEventsSentOnClose()).toEqual([
        {
          name: "checkout-completed",
          contextKind: "organization",
          contextIdentifier: "acme",
          value: 49.9,
          details: { plan: "pro", seats: 3 },
          happenedAt: "2026-11-05T10:00:05.000Z",
        },
      ]);
    });

    test("reports an event tracked without details with no value or details", async () => {
      await OpenFeature.setContext({ targetingKey: "user-1" });
      await OpenFeature.setProviderAndWait(pollingProvider());

      OpenFeature.getClient().track("newsletter-signup-opened");

      const [entry] = await trackedEventsSentOnClose();
      expect(entry).toMatchObject({ name: "newsletter-signup-opened", contextIdentifier: "user-1" });
      expect(entry).not.toHaveProperty("value");
      expect(entry).not.toHaveProperty("details");
    });

    test("reports an event tracked with a value alone without details", async () => {
      await OpenFeature.setContext({ targetingKey: "user-1" });
      await OpenFeature.setProviderAndWait(pollingProvider());

      OpenFeature.getClient().track("checkout-completed", { value: 49.9 });

      const [entry] = await trackedEventsSentOnClose();
      expect(entry?.value).toBe(49.9);
      expect(entry).not.toHaveProperty("details");
    });

    test("reports an event for the context OpenFeature held when it was tracked", async () => {
      await OpenFeature.setContext({ targetingKey: "user-1" });
      await OpenFeature.setProviderAndWait(pollingProvider());
      await OpenFeature.setContext({ targetingKey: "user-2" });

      OpenFeature.getClient().track("signed-in");

      const entries = await trackedEventsSentOnClose();
      expect(entries.map((entry) => [entry.name, entry.contextIdentifier])).toEqual([["signed-in", "user-2"]]);
    });
  });
});
