import { afterAll, beforeAll, describe, test, expect, onTestFinished, vi } from "vitest";
import { commands } from "vitest/browser";
import { cleanup, render, screen, fireEvent } from "@testing-library/vue";
import { createApp, defineComponent, inject, type App } from "vue";
import { ConfigDirectorClientKey, ConfigDirectorPlugin as SdkPlugin } from "../src/plugin";
import { initializeClient } from "../src/client";
import { useConfigValue } from "../src/composables/useConfigValue";
import { useClientStatus } from "../src/composables/useClientStatus";
import { useContext } from "../src/composables/useContext";
import { POLLING_URL, SSE_URL, TELEMETRY_URL, createStubbedLogger, sleep } from "./helpers";
import { ConfigDirectorValidationError } from "@shared/errors";

const logger = createStubbedLogger();

const ConfigDirectorPlugin = {
  install: (app: App, optionsOrClient: Parameters<typeof SdkPlugin.install>[1]) => {
    SdkPlugin.install(app, optionsOrClient);
    const client = app.runWithContext(() => inject(ConfigDirectorClientKey));
    onTestFinished(() => client?.dispose());
  },
};

const full = (configs: object = {}) => ({
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "full",
  configs,
});

describe("Vue plugin composables", () => {
  beforeAll(async () => {
    await commands.mswSetup();
  });

  afterAll(async () => {
    await commands.mswTeardown();
  });

  describe("useConfigValue", () => {
    test("retrieves the value for the given config key", async () => {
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
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          return useConfigValue("example-config", "Default");
        },
        template: '<div data-testid="target">{{ value }}</div>',
      });

      render(TestComponent, {
        global: { plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", logger }]] },
      });

      await screen.findByText("Hello", undefined, { timeout: 1_000 });
      expect(screen.getByTestId("target")).toHaveTextContent("Hello");
    });

    test("returns the default value until the configs are loaded", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            delay: 100,
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "Hello",
              },
            }),
          },
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          return useConfigValue("example-config", "Default");
        },
        template: '<div data-testid="target">{{ value }}</div>',
      });

      render(TestComponent, {
        global: { plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", logger }]] },
      });

      expect(screen.getByTestId("target")).toHaveTextContent("Default");
      await screen.findByText("Hello", undefined, { timeout: 1_000 });
      expect(screen.getByTestId("target")).toHaveTextContent("Hello");
    });

    test("loading flag is true until the configs are loaded", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            delay: 100,
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "Hello",
              },
            }),
          },
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          return useConfigValue("example-config", "Default");
        },
        template: "<div data-testid=\"target\">{{ loading ? 'Loading' : value }}</div>",
      });

      render(TestComponent, {
        global: { plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", logger }]] },
      });

      expect(screen.getByTestId("target")).toHaveTextContent("Loading");
      await screen.findByText("Hello", undefined, { timeout: 1_000 });
      expect(screen.getByTestId("target")).toHaveTextContent("Hello");
    });

    test("calls updateContext and reconnects when context changes", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "before-context-update",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "after-context-update",
              },
            }),
          },
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          const { value } = useConfigValue("example-config", "Default");
          const { updateContext } = useContext();
          return { value, updateContext };
        },
        template: `
          <div>
            <div data-testid="target">{{ value }}</div>
            <button data-testid="update-btn" @click="updateContext({ id: 'user-2' })">Update</button>
          </div>
        `,
      });

      render(TestComponent, {
        global: {
          plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", context: { id: "user-1" }, logger }]],
        },
      });

      await screen.findByText("before-context-update", undefined, { timeout: 1_000 });

      await fireEvent.click(screen.getByTestId("update-btn"));

      await screen.findByText("after-context-update", undefined, { timeout: 1_000 });

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(2);
      expect((payloads[1] as any)?.givenContext).toMatchObject({ id: "user-2" });
    });

    test("connects with no context and shows none when the context is updated to one with an invalid kind", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "before-context-update",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "after-context-update",
              },
            }),
          },
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          const { value } = useConfigValue("example-config", "Default");
          const { context, updateContext } = useContext();
          return { value, context, updateContext };
        },
        template: `
          <div>
            <div data-testid="target">{{ value }}</div>
            <div data-testid="context-id">{{ context?.id ?? "none" }}</div>
            <button data-testid="update-btn" @click="updateContext({ id: 'user-2', kind: 'Tenant' })">Update</button>
          </div>
        `,
      });

      render(TestComponent, {
        global: {
          plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", context: { id: "user-1" }, logger }]],
        },
      });

      await screen.findByText("before-context-update", undefined, { timeout: 1_000 });
      expect(screen.getByTestId("context-id")).toHaveTextContent("user-1");

      await fireEvent.click(screen.getByTestId("update-btn"));

      await screen.findByText("after-context-update", undefined, { timeout: 1_000 });
      expect(screen.getByTestId("context-id")).toHaveTextContent("none");

      const payloads = (await commands.mswGetPayloads()) as { givenContext?: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([{ id: "user-1" }, {}]);
    });

    test("connects with no context and shows none when the context is updated to one whose name is over 256 characters", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "before-context-update",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "after-context-update",
              },
            }),
          },
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          const { value } = useConfigValue("example-config", "Default");
          const { context, updateContext } = useContext();
          const contextOverTheNameLimit = { id: "user-2", name: "n".repeat(257) };
          return { value, context, updateContext, contextOverTheNameLimit };
        },
        template: `
          <div>
            <div data-testid="target">{{ value }}</div>
            <div data-testid="context-id">{{ context?.id ?? "none" }}</div>
            <button data-testid="update-btn" @click="updateContext(contextOverTheNameLimit)">Update</button>
          </div>
        `,
      });

      render(TestComponent, {
        global: {
          plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", context: { id: "user-1" }, logger }]],
        },
      });

      await screen.findByText("before-context-update", undefined, { timeout: 1_000 });
      expect(screen.getByTestId("context-id")).toHaveTextContent("user-1");

      await fireEvent.click(screen.getByTestId("update-btn"));

      await screen.findByText("after-context-update", undefined, { timeout: 1_000 });
      expect(screen.getByTestId("context-id")).toHaveTextContent("none");

      const payloads = (await commands.mswGetPayloads()) as { givenContext?: unknown }[];
      expect(payloads.map((payload) => payload.givenContext)).toEqual([{ id: "user-1" }, {}]);
    });
  });

  describe("instanceId", () => {
    const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    test("sends a generated instanceId on the SSE connection", async () => {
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
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          return useConfigValue("example-config", "Default");
        },
        template: '<div data-testid="target">{{ value }}</div>',
      });

      render(TestComponent, {
        global: { plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", logger }]] },
      });

      await screen.findByText("Hello", undefined, { timeout: 1_000 });

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as any)?.instanceId).toMatch(UUID_PATTERN);
    });

    test("keeps the same instanceId across reconnects when context changes", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "before-context-update",
              },
            }),
          },
        ],
        [
          {
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "after-context-update",
              },
            }),
          },
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          const { value } = useConfigValue("example-config", "Default");
          const { updateContext } = useContext();
          return { value, updateContext };
        },
        template: `
          <div>
            <div data-testid="target">{{ value }}</div>
            <button data-testid="update-btn" @click="updateContext({ id: 'user-2' })">Update</button>
          </div>
        `,
      });

      render(TestComponent, {
        global: {
          plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", context: { id: "user-1" }, logger }]],
        },
      });

      await screen.findByText("before-context-update", undefined, { timeout: 1_000 });

      await fireEvent.click(screen.getByTestId("update-btn"));

      await screen.findByText("after-context-update", undefined, { timeout: 1_000 });

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(2);
      expect((payloads[0] as any)?.instanceId).toMatch(UUID_PATTERN);
      expect((payloads[1] as any)?.instanceId).toBe((payloads[0] as any)?.instanceId);
    });
  });

  describe("hooks", () => {
    test("calls the clientReady hook when the client connects", async () => {
      const clientReadyHook = vi.fn();

      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

      const TestComponent = defineComponent({
        setup: () => ({}),
        template: "<div />",
      });

      render(TestComponent, {
        global: {
          plugins: [
            [ConfigDirectorPlugin, { sdkKey: "dummy-key", logger, hooks: { clientReady: clientReadyHook } }],
          ],
        },
      });

      await vi.waitFor(() => {
        expect(clientReadyHook).toHaveBeenCalledOnce();
      });
    });

    test("calls the configsUpdated hook when configs are received", async () => {
      const configsUpdatedHook = vi.fn();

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
        ],
      ]);

      const TestComponent = defineComponent({
        setup: () => ({}),
        template: "<div />",
      });

      render(TestComponent, {
        global: {
          plugins: [
            [
              ConfigDirectorPlugin,
              { sdkKey: "dummy-key", logger, hooks: { configsUpdated: configsUpdatedHook } },
            ],
          ],
        },
      });

      await vi.waitFor(() => {
        expect(configsUpdatedHook).toHaveBeenCalledWith(
          expect.objectContaining({ keys: ["example-config"] }),
        );
      });
    });

    test("calls the configEvaluated hook when a config value is read", async () => {
      const configEvaluatedHook = vi.fn();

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
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          return useConfigValue("example-config", "Default");
        },
        template: '<div data-testid="target">{{ value }}</div>',
      });

      render(TestComponent, {
        global: {
          plugins: [
            [
              ConfigDirectorPlugin,
              { sdkKey: "dummy-key", logger, hooks: { configEvaluated: configEvaluatedHook } },
            ],
          ],
        },
      });

      await screen.findByText("Hello", undefined, { timeout: 1_000 });

      await vi.waitFor(() => {
        expect(configEvaluatedHook).toHaveBeenCalledWith(
          expect.objectContaining({ evaluation: expect.objectContaining({ key: "example-config" }) }),
        );
      });
    });

    test("accepts an array of handlers for the same hook event", async () => {
      const hook1 = vi.fn();
      const hook2 = vi.fn();

      await commands.mswUseSseHandler(SSE_URL, [[{ data: full() }]]);

      const TestComponent = defineComponent({
        setup: () => ({}),
        template: "<div />",
      });

      render(TestComponent, {
        global: {
          plugins: [
            [ConfigDirectorPlugin, { sdkKey: "dummy-key", logger, hooks: { clientReady: [hook1, hook2] } }],
          ],
        },
      });

      await vi.waitFor(() => {
        expect(hook1).toHaveBeenCalledOnce();
        expect(hook2).toHaveBeenCalledOnce();
      });
    });
  });

  describe("useClientStatus", () => {
    test("is 'loading' before configs are received and 'ready' after", async () => {
      await commands.mswUseSseHandler(SSE_URL, [
        [
          {
            delay: 100,
            data: full({
              "example-config": {
                id: "00000000-0000-0000-0000-0000000003e8",
                key: "example-config",
                type: "string",
                value: "Hello",
              },
            }),
          },
        ],
      ]);

      const TestComponent = defineComponent({
        setup() {
          return useClientStatus();
        },
        template: '<div data-testid="status">{{ readyStatus }}</div>',
      });

      render(TestComponent, {
        global: { plugins: [[ConfigDirectorPlugin, { sdkKey: "dummy-key", logger }]] },
      });

      expect(screen.getByTestId("status")).toHaveTextContent("loading");
      await screen.findByText("ready", undefined, { timeout: 1_000 });
    });
  });
});

describe("pre-initialized client flow", () => {
  beforeAll(async () => {
    await commands.mswSetup();
  });

  afterAll(async () => {
    await commands.mswTeardown();
  });

  describe("initializeClient", () => {
    test("resolves with a ready client that has already fetched config values", async () => {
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
        ],
      ]);

      const client = await initializeClient({ sdkKey: "dummy-key", logger });
      onTestFinished(() => client.dispose());

      expect(client.isReady).toBe(true);
      expect(client.getValue("example-config", "Default")).toBe("Hello");
    });
  });

  describe("ConfigDirectorPlugin with pre-initialized client", () => {
    test("status is immediately 'ready' with no loading phase", async () => {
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
        ],
      ]);

      const client = await initializeClient({ sdkKey: "dummy-key", logger });

      const TestComponent = defineComponent({
        setup: () => useClientStatus(),
        template: '<div data-testid="status">{{ readyStatus }}</div>',
      });

      render(TestComponent, { global: { plugins: [[ConfigDirectorPlugin, client]] } });

      expect(screen.getByTestId("status")).toHaveTextContent("ready");
    });

    test("config value is immediately available without flickering through the default", async () => {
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
        ],
      ]);

      const client = await initializeClient({ sdkKey: "dummy-key", logger });

      const TestComponent = defineComponent({
        setup: () => useConfigValue("example-config", "Default"),
        template: `
          <div>
            <div data-testid="value">{{ value }}</div>
            <div data-testid="loading">{{ loading }}</div>
          </div>
        `,
      });

      render(TestComponent, { global: { plugins: [[ConfigDirectorPlugin, client]] } });

      expect(screen.getByTestId("value")).toHaveTextContent("Hello");
      expect(screen.getByTestId("loading")).toHaveTextContent("false");
    });
  });
});

describe("ConfigDirectorPlugin in offline mode", () => {
  beforeAll(async () => {
    await commands.mswSetup();
  });

  afterAll(async () => {
    await commands.mswTeardown();
  });

  test("renders the offline value as ready without a key or a request", async () => {
    await commands.mswUseHandlers({ url: SSE_URL }, { url: POLLING_URL }, { url: TELEMETRY_URL });
    const TestComponent = defineComponent({
      setup: () => useConfigValue("max-items", 0),
      template: `
        <div>
          <div data-testid="status">{{ readyStatus }}</div>
          <div data-testid="max-items">{{ value }}</div>
        </div>
      `,
    });

    render(TestComponent, {
      global: {
        plugins: [
          [
            ConfigDirectorPlugin,
            {
              logger,
              appName: "offline-app",
              context: { id: "offline-user-1" },
              mode: "offline",
              values: { "max-items": 20 },
            },
          ],
        ],
      },
    });

    await vi.waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("ready"));
    expect(screen.getByTestId("max-items")).toHaveTextContent("20");
    cleanup();
    await sleep(100);
    expect(JSON.stringify(await commands.mswGetPayloads())).not.toMatch(/offline-(app|user)/);
  });

  test("fails as the browser client does without a key outside offline mode", () => {
    expect(() => createApp({}).use(ConfigDirectorPlugin, { logger })).toThrow(ConfigDirectorValidationError);
  });
});
