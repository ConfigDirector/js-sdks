import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { OpenFeature, ProviderEvents, ProviderNotReadyError, ProviderStatus } from "@openfeature/server-sdk";
import { ConfigDirectorProvider } from "../src";
import { ConfigDirectorValidationError } from "@shared/errors";
import { SSE_URL, POLLING_URL, TELEMETRY_URL, createStubbedLogger } from "./helpers";

const buildResponse = (stream: ReadableStream) => {
  return new Response(stream, {
    headers: {
      connection: "keep-alive",
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
  });
};

const message = (data: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);

const sseHandler = (enqueue: (controller: ReadableStreamDefaultController) => void) =>
  http.post(SSE_URL, async () => buildResponse(new ReadableStream({ start: enqueue })));

const configWithValue = (key: string, type: string, defaultValue: string, rules: unknown[] = []) => ({
  id: "00000000-0000-0000-0000-000000000001",
  key,
  type,
  variations: [],
  target: {
    environmentId: "10000000-0000-0000-0000-000000000000",
    rules,
    defaultValue,
  },
});

const fullBundle = (configs: Record<string, unknown> = {}) => ({
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "full" as const,
  configs,
});

const deltaBundle = (configs: Record<string, unknown> = {}) => ({
  environmentId: "10000000-0000-0000-0000-000000000000",
  projectId: "20000000-0000-0000-0000-000000000000",
  kind: "delta" as const,
  configs,
});

const NEW_CHECKOUT_ID = "11111111-1111-4111-8111-111111111111";
const newCheckoutServing = (defaultValue: string, rules: unknown[]) => ({
  ...configWithValue("new-checkout", "boolean", defaultValue, rules),
  id: NEW_CHECKOUT_ID,
});
const newCheckoutForAna = newCheckoutServing("false", [
  {
    id: "33333333-3333-4333-8333-333333333333",
    order: 0,
    type: "conditional",
    target: "value",
    value: "true",
    valueId: "value-id-new-checkout-enabled",
    conditions: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        attribute: "identifier",
        operator: "equals",
        targetType: "text",
        targetValues: ["ana"],
      },
    ],
  },
]);
const expressPay = {
  id: "22222222-2222-4222-8222-222222222222",
  key: "express-pay",
  type: "boolean",
  variations: [],
  target: {
    environmentId: "10000000-0000-0000-0000-000000000000",
    defaultValue: "true",
    defaultValueId: "value-id-express-pay-enabled",
    prerequisites: [{ configId: NEW_CHECKOUT_ID, operator: "is one of", targetValues: ["true"] }],
    prerequisitesNotMetValue: "false",
    prerequisitesNotMetValueId: "value-id-express-pay-not-met",
    rules: [],
  },
};

const server = setupServer();
const logger = createStubbedLogger();

// These tests exercise ConfigDirectorProvider the way a real consumer would: registered with the
// OpenFeature server SDK and evaluated through an OpenFeature client, with the ConfigDirector server
// SDK stubbed out via msw.
describe("ConfigDirectorProvider (via @openfeature/server-sdk)", () => {
  beforeAll(() => {
    server.listen({ onUnhandledRequest: "error" });
  });

  beforeEach(() => server.resetHandlers());

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await OpenFeature.clearProviders();
    OpenFeature.setContext({});
    OpenFeature.clearHandlers();
    OpenFeature.clearHooks();
    await OpenFeature.close();
  });

  afterAll(() => server.close());

  test("resolves boolean, string, number, and object flags once the provider is ready", async () => {
    let requestJson: any = undefined;
    server.use(
      http.post(SSE_URL, async ({ request }) => {
        requestJson = await request.json();
        return buildResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                message(
                  fullBundle({
                    "show-banner": configWithValue("show-banner", "boolean", "true"),
                    greeting: configWithValue("greeting", "string", "Bye"),
                    "max-items": configWithValue("max-items", "integer", "42"),
                    settings: configWithValue("settings", "json", JSON.stringify({ theme: "dark" })),
                  }),
                ),
              );
            },
          }),
        );
      }),
    );

    await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
    const client = OpenFeature.getClient();

    expect(await client.getBooleanValue("show-banner", false)).toBe(true);
    expect(await client.getStringValue("greeting", "Hello")).toBe("Bye");
    expect(await client.getNumberValue("max-items", 0)).toBe(42);
    expect(await client.getObjectValue("settings", { theme: "light" })).toEqual({ theme: "dark" });

    expect(requestJson?.serverSdkKey).toBe("sdk-key");
    expect(requestJson?.metaContext).toMatchObject({
      sdkName: "js-openfeature-server-provider",
      sdkVersion: "__VERSION__",
    });
  });

  test("returns the caller-supplied default value when a flag was not sent by the server", async () => {
    server.use(sseHandler((controller) => controller.enqueue(message(fullBundle()))));

    await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
    const client = OpenFeature.getClient();

    expect(await client.getBooleanValue("missing-flag", true)).toBe(true);
    expect(await client.getStringValue("missing-flag", "fallback")).toBe("fallback");
    expect(await client.getNumberValue("missing-flag", 7)).toBe(7);
  });

  test("maps the OpenFeature evaluation context passed to flag evaluations onto the ConfigDirector context used for targeting rules", async () => {
    server.use(
      sseHandler((controller) =>
        controller.enqueue(
          message(
            fullBundle({
              greeting: configWithValue("greeting", "string", "Bye", [
                {
                  id: crypto.randomUUID(),
                  order: 0,
                  type: "conditional",
                  target: "value",
                  percentages: null,
                  value: "Hello",
                  conditions: [
                    {
                      id: crypto.randomUUID(),
                      attribute: "name",
                      trait: null,
                      operator: "=",
                      targetType: "text",
                      targetValues: ["Ada Lovelace"],
                    },
                  ],
                },
              ]),
            }),
          ),
        ),
      ),
    );

    await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
    const client = OpenFeature.getClient();

    expect(
      await client.getStringValue("greeting", "default", {
        targetingKey: "user-123",
        name: "Ada Lovelace",
        traits: { email: "ada@example.com" },
      }),
    ).toBe("Hello");
    expect(await client.getStringValue("greeting", "default", { name: "Bob" })).toBe("Bye");
  });

  test("supports the 'polling' connection mode configured via clientOptions", async () => {
    server.use(
      http.post(POLLING_URL, () =>
        HttpResponse.json(fullBundle({ greeting: configWithValue("greeting", "string", "from-pull") })),
      ),
    );

    await OpenFeature.setProviderAndWait(
      new ConfigDirectorProvider("sdk-key", { logger, connection: { mode: "polling" } }),
    );

    expect(await OpenFeature.getClient().getStringValue("greeting", "default")).toBe("from-pull");
  });

  test("serves offline values to OpenFeature evaluations without an SDK key or a request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await OpenFeature.setProviderAndWait(
      new ConfigDirectorProvider({
        logger,
        connection: { mode: "offline", values: { "show-banner": true, greeting: "Bye", "max-items": 42 } },
      }),
    );
    const client = OpenFeature.getClient();

    expect(await client.getBooleanValue("show-banner", false, { targetingKey: "user-123" })).toBe(true);
    expect(await client.getStringValue("greeting", "Hello")).toBe("Bye");
    expect(await client.getNumberValue("max-items", 0)).toBe(42);
    await OpenFeature.clearProviders();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("onClose disposes the underlying ConfigDirector client without throwing", async () => {
    server.use(sseHandler((controller) => controller.enqueue(message(fullBundle()))));

    const provider = new ConfigDirectorProvider("sdk-key", { logger });
    await OpenFeature.setProviderAndWait(provider);

    await expect(OpenFeature.clearProviders()).resolves.toBeUndefined();
  });

  describe("context kinds", () => {
    const attributeCondition = (attribute: string, trait: string | null, targetValue: string) => ({
      id: crypto.randomUUID(),
      attribute,
      trait,
      operator: "equals",
      targetType: "text",
      targetValues: [targetValue],
    });
    const valueRule = (order: number, value: string, condition: unknown) => ({
      id: crypto.randomUUID(),
      order,
      type: "conditional",
      target: "value",
      percentages: null,
      value,
      conditions: [condition],
    });
    const greeting = configWithValue("greeting", "string", "hello everyone", [
      valueRule(0, "hello device", attributeCondition("kind", null, "device")),
      valueRule(1, "hello kind trait", attributeCondition("traits", "/kind", "device")),
      valueRule(2, "hello 42", attributeCondition("identifier", null, "42")),
    ]);

    test("maps a top-level kind onto the ConfigDirector context kind", async () => {
      server.use(sseHandler((controller) => controller.enqueue(message(fullBundle({ greeting })))));
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      const client = OpenFeature.getClient();

      const value = await client.getStringValue("greeting", "in-code default", {
        targetingKey: "42",
        kind: "device",
      });

      expect(value).toBe("hello device");
    });

    test("keeps a kind inside traits as an ordinary trait", async () => {
      server.use(sseHandler((controller) => controller.enqueue(message(fullBundle({ greeting })))));
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      const client = OpenFeature.getClient();

      const value = await client.getStringValue("greeting", "in-code default", {
        targetingKey: "42",
        traits: { kind: "device" },
      });

      expect(value).toBe("hello kind trait");
    });

    test("resolves a context with an invalid kind successfully to the value for no context", async () => {
      server.use(sseHandler((controller) => controller.enqueue(message(fullBundle({ greeting })))));
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      const client = OpenFeature.getClient();

      const details = await client.getStringDetails("greeting", "in-code default", {
        targetingKey: "42",
        kind: "Tenant",
      });

      expect(details.value).toBe("hello everyone");
      expect(details.errorCode).toBeUndefined();
    });

    test("treats a top-level kind that is not text as an invalid kind", async () => {
      server.use(sseHandler((controller) => controller.enqueue(message(fullBundle({ greeting })))));
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      const client = OpenFeature.getClient();

      const value = await client.getStringValue("greeting", "in-code default", {
        targetingKey: "42",
        kind: 42,
      });

      expect(value).toBe("hello everyone");
    });
  });

  describe("evaluation details", () => {
    test("resolves a served value with TARGETING_MATCH and its value ID as the variant", async () => {
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(
              fullBundle({
                "dark-mode": {
                  ...configWithValue("dark-mode", "boolean", "true"),
                  target: {
                    environmentId: "10000000-0000-0000-0000-000000000000",
                    rules: [],
                    defaultValue: "true",
                    defaultValueId: "value-id-dark-mode-on",
                  },
                },
              }),
            ),
          ),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getBooleanDetails("dark-mode", false);

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: true,
        reason: "TARGETING_MATCH",
        variant: "value-id-dark-mode-on",
      });
    });

    test("resolves a served value with no variant when the payload carries no value ID", async () => {
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(fullBundle({ "dark-mode": configWithValue("dark-mode", "boolean", "true") })),
          ),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getBooleanDetails("dark-mode", false);

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: true,
        reason: "TARGETING_MATCH",
        variant: undefined,
      });
    });

    describe("of a config with variations", () => {
      const checkoutCtaCopy = {
        id: "00000000-0000-0000-0000-000000000001",
        key: "checkout-cta-copy",
        type: "string",
        variations: [
          { id: "77777777-7777-4777-8777-777777777777", name: "control", value: "Start free trial" },
          { id: "88888888-8888-4888-8888-888888888888", name: "treatment", value: "Try it free" },
          { id: "99999999-9999-4999-8999-999999999999", name: null, value: "Get started" },
        ],
        target: {
          environmentId: "10000000-0000-0000-0000-000000000000",
          defaultValue: "Start free trial",
          defaultValueId: "value-id-control",
          defaultVariationId: "77777777-7777-4777-8777-777777777777",
          rules: [
            {
              id: "33333333-3333-4333-8333-333333333333",
              order: 0,
              type: "conditional",
              target: "value",
              value: "Get started",
              valueId: "value-id-get-started",
              variationId: "99999999-9999-4999-8999-999999999999",
              conditions: [
                {
                  id: "44444444-4444-4444-8444-444444444444",
                  kind: "attribute",
                  attribute: "name",
                  operator: "equals",
                  targetType: "text",
                  targetValues: ["Ada Lovelace"],
                },
              ],
            },
            {
              id: "22222222-2222-4222-8222-222222222222",
              order: 1,
              type: "percentage",
              target: "percentage",
              percentages: [
                {
                  id: "66666666-6666-4666-8666-666666666666",
                  percentage: 100,
                  value: "Try it free",
                  valueId: "value-id-treatment",
                  variationId: "88888888-8888-4888-8888-888888888888",
                },
              ],
            },
          ],
        },
      };

      test("resolves a named variation with its name as the variant", async () => {
        server.use(
          sseHandler((controller) =>
            controller.enqueue(message(fullBundle({ "checkout-cta-copy": checkoutCtaCopy }))),
          ),
        );
        await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
        const client = OpenFeature.getClient();

        const details = await client.getStringDetails("checkout-cta-copy", "in-code default", {
          targetingKey: "user-1",
        });

        expect(details).toEqual({
          flagKey: "checkout-cta-copy",
          flagMetadata: {},
          value: "Try it free",
          reason: "TARGETING_MATCH",
          variant: "treatment",
        });
      });

      test("resolves an unnamed variation with its value ID as the variant", async () => {
        server.use(
          sseHandler((controller) =>
            controller.enqueue(message(fullBundle({ "checkout-cta-copy": checkoutCtaCopy }))),
          ),
        );
        await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
        const client = OpenFeature.getClient();

        const details = await client.getStringDetails("checkout-cta-copy", "in-code default", {
          targetingKey: "user-1",
          name: "Ada Lovelace",
        });

        expect(details).toEqual({
          flagKey: "checkout-cta-copy",
          flagMetadata: {},
          value: "Get started",
          reason: "TARGETING_MATCH",
          variant: "value-id-get-started",
        });
      });

      test("resolves a context with no targeting key or id that reaches a percentage rollout to the default targeting rule value with DEFAULT and its variation's name", async () => {
        server.use(
          sseHandler((controller) =>
            controller.enqueue(message(fullBundle({ "checkout-cta-copy": checkoutCtaCopy }))),
          ),
        );
        await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
        const client = OpenFeature.getClient();

        const details = await client.getStringDetails("checkout-cta-copy", "in-code default", {
          name: "Grace Hopper",
        });

        expect(details).toEqual({
          flagKey: "checkout-cta-copy",
          flagMetadata: {},
          value: "Start free trial",
          reason: "DEFAULT",
          variant: "control",
        });
      });
    });

    test("resolves a flag in a percentage rollout for a context with no targeting key or id to the default targeting rule value with DEFAULT and its value ID", async () => {
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(
              fullBundle({
                "dark-mode": {
                  ...configWithValue("dark-mode", "boolean", "false"),
                  target: {
                    environmentId: "10000000-0000-0000-0000-000000000000",
                    defaultValue: "false",
                    defaultValueId: "value-id-dark-mode-off",
                    rules: [
                      {
                        id: "22222222-2222-4222-8222-222222222222",
                        order: 0,
                        type: "percentage",
                        target: "percentage",
                        percentages: [
                          {
                            id: "66666666-6666-4666-8666-666666666666",
                            percentage: 100,
                            value: "true",
                            valueId: "value-id-dark-mode-on",
                          },
                        ],
                      },
                    ],
                  },
                },
              }),
            ),
          ),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getBooleanDetails("dark-mode", true);

      expect(details).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: false,
        reason: "DEFAULT",
        variant: "value-id-dark-mode-off",
      });
    });

    describe("a config with a prerequisite", () => {
      test("resolves a context that fails the prerequisite to the not-met value with DEFAULT and its value ID", async () => {
        server.use(
          sseHandler((controller) =>
            controller.enqueue(
              message(fullBundle({ "new-checkout": newCheckoutForAna, "express-pay": expressPay })),
            ),
          ),
        );
        await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

        const details = await OpenFeature.getClient().getBooleanDetails("express-pay", true, {
          targetingKey: "cleo",
        });

        expect(details).toEqual({
          flagKey: "express-pay",
          flagMetadata: {},
          value: false,
          reason: "DEFAULT",
          variant: "value-id-express-pay-not-met",
        });
      });

      test("resolves a context that meets the prerequisite to the value the config's targeting rules serve with TARGETING_MATCH", async () => {
        server.use(
          sseHandler((controller) =>
            controller.enqueue(
              message(fullBundle({ "new-checkout": newCheckoutForAna, "express-pay": expressPay })),
            ),
          ),
        );
        await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

        const details = await OpenFeature.getClient().getBooleanDetails("express-pay", false, {
          targetingKey: "ana",
        });

        expect(details).toEqual({
          flagKey: "express-pay",
          flagMetadata: {},
          value: true,
          reason: "TARGETING_MATCH",
          variant: "value-id-express-pay-enabled",
        });
      });
    });

    test("resolves a config without a value to the in-code default value with DEFAULT", async () => {
      server.use(
        sseHandler((controller) =>
          controller.enqueue(message(fullBundle({ greeting: configWithValue("greeting", "string", "") }))),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getStringDetails("greeting", "Hello");

      expect(details).toEqual({
        flagKey: "greeting",
        flagMetadata: {},
        value: "Hello",
        reason: "DEFAULT",
      });
    });

    test("resolves a config that does not exist to the in-code default value with FLAG_NOT_FOUND", async () => {
      server.use(sseHandler((controller) => controller.enqueue(message(fullBundle()))));
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getBooleanDetails("missing-flag", false);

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
      server.use(http.post(SSE_URL, () => new HttpResponse(null, { status: 503 })));
      await OpenFeature.setProviderAndWait(
        new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
      ).catch(() => undefined);

      const details = await OpenFeature.getClient().getBooleanDetails("dark-mode", false);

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
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(fullBundle({ "dark-mode": configWithValue("dark-mode", "boolean", "true") })),
          ),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getStringDetails("dark-mode", "off");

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
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(fullBundle({ "max-items": configWithValue("max-items", "string", "many") })),
          ),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getNumberDetails("max-items", 7);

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
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(fullBundle({ settings: configWithValue("settings", "json", "not-valid-json{") })),
          ),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getObjectDetails("settings", { theme: "light" });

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
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(fullBundle({ "dark-mode": configWithValue("dark-mode", "string", "sometimes") })),
          ),
        ),
      );
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const details = await OpenFeature.getClient().getBooleanDetails("dark-mode", false);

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
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(
              fullBundle({
                "new-checkout": {
                  ...configWithValue("new-checkout", "boolean", "true"),
                  target: {
                    environmentId: "10000000-0000-0000-0000-000000000000",
                    rules: [],
                    defaultValue: "true",
                    defaultValueId: "value-id-new-checkout-on",
                  },
                },
              }),
            ),
          ),
        ),
      );
      const afterHookDetails: unknown[] = [];
      OpenFeature.addHooks({ after: (_hookContext, details) => void afterHookDetails.push(details) });
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      await OpenFeature.getClient().getBooleanValue("new-checkout", false);

      expect(afterHookDetails).toEqual([
        expect.objectContaining({ reason: "TARGETING_MATCH", variant: "value-id-new-checkout-on" }),
      ]);
    });

    test("runs an error hook that sees FLAG_NOT_FOUND for a config that does not exist", async () => {
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(fullBundle({ "new-checkout": configWithValue("new-checkout", "boolean", "true") })),
          ),
        ),
      );
      const errorHookErrors: unknown[] = [];
      OpenFeature.addHooks({ error: (_hookContext, error) => void errorHookErrors.push(error) });
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      const value = await OpenFeature.getClient().getBooleanValue("new-chekout", false);

      expect(value).toBe(false);
      expect(errorHookErrors).toEqual([expect.objectContaining({ code: "FLAG_NOT_FOUND" })]);
    });
  });

  describe("events", () => {
    test("notifies an OpenFeature client of one PROVIDER_READY and of PROVIDER_CONFIGURATION_CHANGED once the initial snapshot arrives within the connection timeout", async () => {
      server.use(
        sseHandler((controller) =>
          controller.enqueue(
            message(fullBundle({ greeting: configWithValue("greeting", "string", "Hello") })),
          ),
        ),
      );

      const client = OpenFeature.getClient();

      const readyEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Ready, (details: unknown) => readyEvents.push(details));
      const flagsChanged: (readonly string[] | undefined)[] = [];
      client.addHandler(ProviderEvents.ConfigurationChanged, (details: unknown) =>
        flagsChanged.push((details as { flagsChanged?: string[] } | undefined)?.flagsChanged),
      );

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      expect(readyEvents).toHaveLength(1);
      expect(flagsChanged).toEqual([["greeting"]]);
    });

    test("emits PROVIDER_CONFIGURATION_CHANGED for each config push received after the provider is ready", async () => {
      server.use(
        sseHandler((controller) => {
          controller.enqueue(
            message(fullBundle({ greeting: configWithValue("greeting", "string", "Hello") })),
          );
          setTimeout(() => {
            controller.enqueue(
              message(deltaBundle({ greeting: configWithValue("greeting", "string", "Updated") })),
            );
          }, 10);
        }),
      );

      const client = OpenFeature.getClient();
      const flagsChanged: (readonly string[] | undefined)[] = [];
      client.addHandler(ProviderEvents.ConfigurationChanged, (details: unknown) =>
        flagsChanged.push((details as { flagsChanged?: string[] } | undefined)?.flagsChanged),
      );

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      await vi.waitFor(() => expect(flagsChanged).toEqual([["greeting"], ["greeting"]]));
      expect(await client.getStringValue("greeting", "default")).toBe("Updated");
    });

    test("lists a flag removed by a full config push in PROVIDER_CONFIGURATION_CHANGED", async () => {
      server.use(
        sseHandler((controller) => {
          controller.enqueue(
            message(
              fullBundle({
                greeting: configWithValue("greeting", "string", "Hello"),
                farewell: configWithValue("farewell", "string", "Bye"),
              }),
            ),
          );
          setTimeout(() => {
            controller.enqueue(
              message(fullBundle({ greeting: configWithValue("greeting", "string", "Hello") })),
            );
          }, 10);
        }),
      );

      const client = OpenFeature.getClient();
      const flagsChanged: (readonly string[] | undefined)[] = [];
      client.addHandler(ProviderEvents.ConfigurationChanged, (details: unknown) =>
        flagsChanged.push((details as { flagsChanged?: string[] } | undefined)?.flagsChanged),
      );

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      await vi.waitFor(() => expect(flagsChanged).toHaveLength(2));
      expect(flagsChanged[1]).toEqual(["greeting", "farewell"]);
      expect(await client.getStringValue("farewell", "default")).toBe("default");
    });

    test("lists a flag in PROVIDER_CONFIGURATION_CHANGED when a config push carries only its prerequisite config", async () => {
      server.use(
        sseHandler((controller) => {
          controller.enqueue(
            message(fullBundle({ "new-checkout": newCheckoutForAna, "express-pay": expressPay })),
          );
          setTimeout(() => {
            controller.enqueue(message(deltaBundle({ "new-checkout": newCheckoutServing("true", []) })));
          }, 10);
        }),
      );
      const client = OpenFeature.getClient();
      const flagsChanged: (readonly string[] | undefined)[] = [];
      client.addHandler(ProviderEvents.ConfigurationChanged, (details: unknown) =>
        flagsChanged.push((details as { flagsChanged?: string[] } | undefined)?.flagsChanged),
      );

      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      await vi.waitFor(() => expect(flagsChanged).toHaveLength(2));
      expect([...(flagsChanged[1] ?? [])].sort()).toEqual(["express-pay", "new-checkout"]);
      expect(await client.getBooleanValue("express-pay", false, { targetingKey: "cleo" })).toBe(true);
    });
  });

  describe("when no config arrives during initialization", () => {
    test("rejects initialization with PROVIDER_NOT_READY after the connection timeout, reports the ERROR status once, and serves the in-code default value", async () => {
      server.use(http.post(SSE_URL, () => new HttpResponse(null, { status: 503 })));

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
      expect(await client.getBooleanDetails("dark-mode", false)).toEqual({
        flagKey: "dark-mode",
        flagMetadata: {},
        value: false,
        reason: "ERROR",
        errorCode: "PROVIDER_NOT_READY",
        errorMessage: expect.stringMatching(/\S/),
      });
    });

    test("reports ready once when config arrives after initialization failed", async () => {
      server.use(
        sseHandler((controller) => {
          setTimeout(() => {
            controller.enqueue(
              message(fullBundle({ "dark-mode": configWithValue("dark-mode", "boolean", "true") })),
            );
          }, 400);
        }),
      );

      const client = OpenFeature.getClient();
      const readyEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Ready, (details: unknown) => readyEvents.push(details));
      await OpenFeature.setProviderAndWait(
        new ConfigDirectorProvider("sdk-key", { logger, connection: { timeout: 100 } }),
      ).catch(() => undefined);

      await vi.waitFor(async () => expect(await client.getBooleanValue("dark-mode", false)).toBe(true), {
        timeout: 2_000,
      });

      expect(readyEvents).toHaveLength(1);
      expect(client.providerStatus).toBe(ProviderStatus.READY);
    });

    test("rejects initialization when ConfigDirector rejects the SDK key", async () => {
      server.use(http.post(SSE_URL, () => new HttpResponse(null, { status: 401 })));

      await expect(
        OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger })),
      ).rejects.toThrow(ProviderNotReadyError);

      expect(OpenFeature.getClient().providerStatus).toBe(ProviderStatus.ERROR);
    });

    test("reports ready once when a retry is accepted after ConfigDirector rejected the SDK key", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      let connectionAttempts = 0;
      const acceptedConnection = () =>
        buildResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                message(fullBundle({ "dark-mode": configWithValue("dark-mode", "boolean", "true") })),
              );
            },
          }),
        );
      server.use(
        http.post(SSE_URL, () => {
          connectionAttempts++;
          return connectionAttempts === 1 ? new HttpResponse(null, { status: 401 }) : acceptedConnection();
        }),
      );
      const client = OpenFeature.getClient();
      const readyEvents: unknown[] = [];
      client.addHandler(ProviderEvents.Ready, (details: unknown) => readyEvents.push(details));

      vi.useFakeTimers();
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger })).catch(
        () => undefined,
      );
      expect(client.providerStatus).toBe(ProviderStatus.ERROR);
      await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();

      await vi.waitFor(async () => expect(await client.getBooleanValue("dark-mode", false)).toBe(true), {
        timeout: 2_000,
      });
      expect(readyEvents).toHaveLength(1);
      expect(client.providerStatus).toBe(ProviderStatus.READY);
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
    type TelemetryReport = { discreteEvents: { trackedEvents: TrackedEventEntry[] } };

    let reports: TelemetryReport[];

    beforeEach(() => {
      reports = [];
      server.use(
        sseHandler((controller) => controller.enqueue(message(fullBundle()))),
        http.post(TELEMETRY_URL, async ({ request }) => {
          reports.push((await request.json()) as TelemetryReport);
          return new Response(null, { status: 204 });
        }),
      );
    });

    afterEach(() => vi.useRealTimers());

    const trackedEventsSentOnClose = async (): Promise<TrackedEventEntry[]> => {
      await OpenFeature.close();
      return vi.waitFor(() => {
        const [report] = reports;
        if (!report) {
          throw new Error("No telemetry report was sent yet");
        }
        return report.discreteEvents.trackedEvents;
      });
    };

    test("reports a tracked event to ConfigDirector with its value, its other details and the evaluation context", async () => {
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      vi.setSystemTime(new Date("2026-11-05T10:00:05.000Z"));

      OpenFeature.getClient().track(
        "checkout-completed",
        { targetingKey: "acme", kind: "organization" },
        { value: 49.9, plan: "pro", seats: 3 },
      );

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

    test("reports an event tracked without details or an evaluation context with its name alone", async () => {
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      vi.setSystemTime(new Date("2026-11-05T10:00:05.000Z"));

      OpenFeature.getClient().track("nightly-import-finished");

      expect(await trackedEventsSentOnClose()).toEqual([
        { name: "nightly-import-finished", happenedAt: "2026-11-05T10:00:05.000Z" },
      ]);
    });

    test("reports an event tracked with a value alone without details", async () => {
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      OpenFeature.getClient().track("checkout-completed", { targetingKey: "user-1" }, { value: 49.9 });

      const [entry] = await trackedEventsSentOnClose();
      expect(entry?.value).toBe(49.9);
      expect(entry).not.toHaveProperty("details");
    });

    test("reports a date in the details as an ISO 8601 string", async () => {
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));

      OpenFeature.getClient().track(
        "trial-started",
        { targetingKey: "user-1" },
        { endsOn: new Date("2026-12-01T00:00:00.000Z") },
      );

      const [entry] = await trackedEventsSentOnClose();
      expect(entry?.details).toEqual({ endsOn: "2026-12-01T00:00:00.000Z" });
    });

    test("reports an event for the context set on the OpenFeature client", async () => {
      await OpenFeature.setProviderAndWait(new ConfigDirectorProvider("sdk-key", { logger }));
      const client = OpenFeature.getClient();
      client.setContext({ targetingKey: "user-7" });

      client.track("checkout-completed");

      const [entry] = await trackedEventsSentOnClose();
      expect(entry?.contextIdentifier).toBe("user-7");
    });
  });

  test("throws a validation error when the telemetry event queue limit is 99", () => {
    const createConfiguredProvider = () =>
      new ConfigDirectorProvider("sdk-key", { logger, telemetry: { eventQueueLimit: 99 } });

    expect(createConfiguredProvider).toThrow(ConfigDirectorValidationError);
    expect(createConfiguredProvider).toThrow(
      "Invalid telemetry event queue limit '99'. It must be a whole number between 100 and 100000.",
    );
  });
});
