import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { setupServer } from "msw/node";
import { http } from "msw";
import { createClient } from "../src";
import type { ConfigEvaluation } from "../src";
import { createStubbedLogger, sleep, SSE_URL, TELEMETRY_URL } from "./helpers";

const buildResponse = (stream: ReadableStream) =>
  new Response(stream, {
    headers: { connection: "keep-alive", "content-type": "text/event-stream", "cache-control": "no-cache" },
  });

const message = (data: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);

type EvaluationEntry = { count: number; event: Record<string, unknown> };
type TelemetryReport = { aggregatedEvents: { evaluatedConfig: EvaluationEntry[] } };
type ConfigsUpdate = { keys: string[]; removedKeys: string[] };
type ConfigFixture = { id: string; key: string; type: string; variations: unknown[]; target: object };

const ENVIRONMENT_ID = "10000000-0000-0000-0000-000000000000";
const NEW_CHECKOUT_ID = "11111111-1111-4111-8111-111111111111";
const EXPRESS_PAY_ID = "22222222-2222-4222-8222-222222222222";
const CHECKOUT_CTA_COPY_ID = "33333333-3333-4333-8333-333333333333";
const BETA_TESTERS = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INTERNAL_STAFF = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONTROL_ID = "77777777-7777-4777-8777-777777777777";
const TREATMENT_ID = "88888888-8888-4888-8888-888888888888";
const HOLDOUT_ID = "99999999-9999-4999-8999-99999999999a";
const ROLLOUT_RULE_ID = "44444444-4444-4444-8444-444444444444";
const TREATMENT_SHARE_ID = "66666666-6666-4666-8666-666666666666";

const traitCondition = (id: string, trait: string, operator: string, targetValue: string) => ({
  id,
  kind: "attribute",
  attribute: "traits",
  trait,
  operator,
  targetType: "text",
  targetValues: [targetValue],
});

const inSegment = (id: string, segmentId: string) => ({ id, kind: "segment", operator: "in", segmentId });

const betaTesters = {
  [BETA_TESTERS]: { groups: [[traitCondition("beta-testers-g0c0", "/betaTester", "is one of", "true")]] },
};
const storefrontSegments = {
  ...betaTesters,
  [INTERNAL_STAFF]: {
    groups: [[traitCondition("internal-staff-g0c0", "/email", "ends with any of", "@storefront.example")]],
  },
};

const newCheckout: ConfigFixture = {
  id: NEW_CHECKOUT_ID,
  key: "new-checkout",
  type: "boolean",
  variations: [],
  target: {
    environmentId: ENVIRONMENT_ID,
    defaultValue: "false",
    defaultValueId: "value-id-new-checkout-disabled",
    rules: [
      {
        id: "new-checkout-rule-1",
        order: 0,
        type: "conditional",
        target: "value",
        value: "true",
        valueId: "value-id-new-checkout-enabled",
        conditions: [inSegment("new-checkout-rule-1-condition", BETA_TESTERS)],
      },
      {
        id: "new-checkout-rule-2",
        order: 1,
        type: "percentage",
        target: "percentage",
        percentages: [
          {
            id: "new-checkout-rule-2-share",
            percentage: 50,
            value: "true",
            valueId: "value-id-new-checkout-enabled",
          },
        ],
      },
    ],
  },
};

const newCheckoutForEveryone: ConfigFixture = {
  ...newCheckout,
  target: {
    environmentId: ENVIRONMENT_ID,
    defaultValue: "true",
    defaultValueId: "value-id-new-checkout-enabled",
    rules: [],
  },
};

const newCheckoutEnabledPrerequisite = {
  configId: NEW_CHECKOUT_ID,
  operator: "is one of",
  targetValues: ["true"],
};

const expressPay: ConfigFixture = {
  id: EXPRESS_PAY_ID,
  key: "express-pay",
  type: "boolean",
  variations: [],
  target: {
    environmentId: ENVIRONMENT_ID,
    defaultValue: "false",
    defaultValueId: "value-id-express-pay-disabled",
    prerequisites: [newCheckoutEnabledPrerequisite],
    prerequisitesNotMetValue: "false",
    prerequisitesNotMetValueId: "value-id-express-pay-not-met",
    rules: [
      {
        id: "express-pay-rule-1",
        order: 0,
        type: "conditional",
        target: "value",
        value: "true",
        valueId: "value-id-express-pay-enabled",
        conditions: [traitCondition("express-pay-rule-1-condition", "/plan", "is one of", "team")],
      },
      {
        id: "express-pay-rule-2",
        order: 1,
        type: "conditional",
        target: "value",
        value: "true",
        valueId: "value-id-express-pay-enabled",
        conditions: [inSegment("express-pay-rule-2-condition", INTERNAL_STAFF)],
      },
    ],
  },
};

const checkoutCtaCopy: ConfigFixture = {
  id: CHECKOUT_CTA_COPY_ID,
  key: "checkout-cta-copy",
  type: "string",
  variations: [
    { id: CONTROL_ID, name: "control", value: "Start free trial" },
    { id: TREATMENT_ID, name: "treatment", value: "Try it free" },
    { id: HOLDOUT_ID, name: "holdout", value: "Check out" },
  ],
  target: {
    environmentId: ENVIRONMENT_ID,
    defaultValue: "Start free trial",
    defaultValueId: "value-id-control",
    defaultVariationId: CONTROL_ID,
    prerequisites: [newCheckoutEnabledPrerequisite],
    prerequisitesNotMetValue: "Check out",
    prerequisitesNotMetValueId: "value-id-holdout",
    prerequisitesNotMetVariationId: HOLDOUT_ID,
    rules: [
      {
        id: ROLLOUT_RULE_ID,
        order: 0,
        type: "percentage",
        target: "percentage",
        percentages: [
          {
            id: TREATMENT_SHARE_ID,
            percentage: 100,
            value: "Try it free",
            valueId: "value-id-treatment",
            variationId: TREATMENT_ID,
          },
        ],
      },
    ],
  },
};

const chainConfigId = (position: number) => `c${position}000000-0000-4000-8000-000000000000`;

const chainConfigServing = (position: number, defaultValue: string): ConfigFixture => ({
  id: chainConfigId(position),
  key: `chain-${position}`,
  type: "string",
  variations: [],
  target: {
    environmentId: ENVIRONMENT_ID,
    defaultValue,
    defaultValueId: `value-id-${defaultValue}`,
    rules: [],
  },
});

const chainConfigRequiring = (position: number, prerequisiteConfigPosition: number): ConfigFixture => ({
  ...chainConfigServing(position, "open"),
  target: {
    environmentId: ENVIRONMENT_ID,
    defaultValue: "open",
    defaultValueId: "value-id-open",
    prerequisites: [
      { configId: chainConfigId(prerequisiteConfigPosition), operator: "is one of", targetValues: ["open"] },
    ],
    prerequisitesNotMetValue: "closed",
    prerequisitesNotMetValueId: "value-id-closed",
    rules: [],
  },
});

const underItsOldKey = (config: ConfigFixture): ConfigFixture => ({ ...config, key: `old-${config.key}` });

const chainOfFive = [
  chainConfigRequiring(1, 2),
  chainConfigRequiring(2, 3),
  chainConfigRequiring(3, 4),
  chainConfigRequiring(4, 5),
  chainConfigServing(5, "open"),
];
const chainOfSix = [
  chainConfigRequiring(1, 2),
  chainConfigRequiring(2, 3),
  chainConfigRequiring(3, 4),
  chainConfigRequiring(4, 5),
  chainConfigRequiring(5, 6),
  chainConfigServing(6, "open"),
];

const ana = { id: "ana", traits: { betaTester: true, plan: "team" } };
const ben = { id: "ben", traits: { plan: "free" } };
const cleo = { id: "cleo", traits: { plan: "team" } };
const dev = { id: "dev", traits: { email: "dev@storefront.example", plan: "free" } };

const bundle = (kind: "full" | "delta", configs: ConfigFixture[], segments?: object) => ({
  environmentId: ENVIRONMENT_ID,
  projectId: "20000000-0000-0000-0000-000000000000",
  kind,
  configs: Object.fromEntries(configs.map((config) => [config.key, config])),
  segments,
});

const storefront = bundle("full", [newCheckout, expressPay], storefrontSegments);

const server = setupServer();
const logger = createStubbedLogger();

describe("prerequisites", () => {
  let reports: TelemetryReport[];

  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  beforeEach(() => {
    server.resetHandlers();
    reports = [];
    server.use(
      http.post(TELEMETRY_URL, async ({ request }) => {
        reports.push((await request.json()) as TelemetryReport);
        return new Response(null, { status: 204 });
      }),
    );
  });
  afterAll(() => server.close());

  const streaming = (...bundles: object[]) =>
    server.use(
      http.post(SSE_URL, () =>
        buildResponse(
          new ReadableStream({
            start(controller) {
              bundles.forEach((sentBundle) => controller.enqueue(message(sentBundle)));
            },
          }),
        ),
      ),
    );

  const evaluationEntriesSentOnDispose = async (client: { dispose(): void }): Promise<EvaluationEntry[]> => {
    client.dispose();
    return vi.waitFor(() => {
      const [report] = reports;
      if (!report) {
        throw new Error("No telemetry report was sent yet");
      }
      return report.aggregatedEvents.evaluatedConfig;
    });
  };

  describe("evaluate", () => {
    test("serves a context that meets the prerequisite the value of the rule it matches, with reason 'found-match'", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("express-pay", false, ana);

      expect(evaluation).toEqual({
        key: "express-pay",
        value: true,
        valueId: "value-id-express-pay-enabled",
        isDefaultValue: false,
        reason: "found-match",
        context: ana,
      });
      client.dispose();
    });

    test("serves a context that meets the prerequisite and matches no rule the default targeting rule value, with reason 'found-match'", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("express-pay", true, ben);

      expect(evaluation).toEqual({
        key: "express-pay",
        value: false,
        valueId: "value-id-express-pay-disabled",
        isDefaultValue: false,
        reason: "found-match",
        context: ben,
      });
      client.dispose();
    });

    test("serves a context that fails the prerequisite the not-met value and its value ID, with reason 'prerequisite-not-met' and isDefaultValue false", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("express-pay", true, cleo);

      expect(evaluation).toEqual({
        key: "express-pay",
        value: false,
        valueId: "value-id-express-pay-not-met",
        isDefaultValue: false,
        reason: "prerequisite-not-met",
        context: cleo,
      });
      client.dispose();
    });

    test("serves a context in a segment of the config's own rules that fails the prerequisite the not-met value", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("express-pay", true, dev);

      expect(evaluation).toEqual({
        key: "express-pay",
        value: false,
        valueId: "value-id-express-pay-not-met",
        isDefaultValue: false,
        reason: "prerequisite-not-met",
        context: dev,
      });
      client.dispose();
    });

    test("returns the not-met value from getValue for a context that fails the prerequisite", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const value = client.getValue("express-pay", true, cleo);

      expect(value).toBe(false);
      client.dispose();
    });

    test("returns the value the targeting rules serve from getValue for a context that meets the prerequisite", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const value = client.getValue("express-pay", false, ana);

      expect(value).toBe(true);
      client.dispose();
    });

    test("returns the not-met value's variation", async () => {
      streaming(bundle("full", [newCheckout, checkoutCtaCopy], betaTesters));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("checkout-cta-copy", "in-code default", cleo);

      expect(evaluation).toEqual({
        key: "checkout-cta-copy",
        value: "Check out",
        valueId: "value-id-holdout",
        variation: { id: HOLDOUT_ID, name: "holdout" },
        isDefaultValue: false,
        reason: "prerequisite-not-met",
        context: cleo,
      });
      client.dispose();
    });

    test("serves the not-met value when the payload does not hold the prerequisite config", async () => {
      streaming(bundle("full", [expressPay], storefrontSegments));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("express-pay", true, ana);

      expect(evaluation).toEqual({
        key: "express-pay",
        value: false,
        valueId: "value-id-express-pay-not-met",
        isDefaultValue: false,
        reason: "prerequisite-not-met",
        context: ana,
      });
      client.dispose();
    });

    test("meets the prerequisites of a chain of 5 configs", async () => {
      streaming(bundle("full", chainOfFive));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("chain-1", "in-code default", cleo);

      expect(evaluation).toEqual({
        key: "chain-1",
        value: "open",
        valueId: "value-id-open",
        isDefaultValue: false,
        reason: "found-match",
        context: cleo,
      });
      client.dispose();
    });

    test("serves the not-met value when checking a prerequisite would evaluate the sixth config of a chain", async () => {
      streaming(bundle("full", chainOfSix));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("chain-1", "in-code default", cleo);

      expect(evaluation).toEqual({
        key: "chain-1",
        value: "closed",
        valueId: "value-id-closed",
        isDefaultValue: false,
        reason: "prerequisite-not-met",
        context: cleo,
      });
      client.dispose();
    });

    test("returns the in-code default value with reason 'type-mismatch' when the not-met value cannot be read as the requested type", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const evaluation = client.evaluate("express-pay", "in-code default", cleo);

      expect(evaluation).toEqual({
        key: "express-pay",
        value: "in-code default",
        isDefaultValue: true,
        reason: "type-mismatch",
        context: cleo,
      });
      client.dispose();
    });
  });

  describe("the configEvaluated hook", () => {
    test("fires once for the config that was read, with the not-met value and its reason, and not for the prerequisite config", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();
      const evaluations: ConfigEvaluation[] = [];
      client.on("configEvaluated", (event) => evaluations.push(event.evaluation));

      client.getValue("express-pay", true, cleo);

      await vi.waitFor(() => expect(evaluations).toHaveLength(1));
      await sleep(10);
      expect(evaluations).toEqual([
        {
          key: "express-pay",
          value: false,
          valueId: "value-id-express-pay-not-met",
          isDefaultValue: false,
          reason: "prerequisite-not-met",
          context: cleo,
        },
      ]);
      client.dispose();
    });
  });

  describe("evaluation events", () => {
    test("report one evaluation, of the config that was read, with the not-met value and its reason, and none of the prerequisite config", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      client.getValue("express-pay", true, cleo);

      const entries = await evaluationEntriesSentOnDispose(client);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        count: 1,
        event: {
          key: "express-pay",
          contextId: "cleo",
          evaluatedValue: { value: "false" },
          usedDefault: false,
          evaluationReason: "prerequisite-not-met",
        },
      });
      expect(entries[0]?.event).not.toHaveProperty("ruleId");
      expect(entries[0]?.event).not.toHaveProperty("shareId");
    });

    test("report the not-met value's variation, and no rule or share of a rollout the context never reached", async () => {
      streaming(bundle("full", [newCheckout, checkoutCtaCopy], betaTesters));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      client.getValue("checkout-cta-copy", "in-code default", cleo);

      const entries = await evaluationEntriesSentOnDispose(client);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.event).toMatchObject({
        key: "checkout-cta-copy",
        evaluatedValue: { value: "Check out" },
        usedDefault: false,
        evaluationReason: "prerequisite-not-met",
        variationId: HOLDOUT_ID,
      });
      expect(entries[0]?.event).not.toHaveProperty("ruleId");
      expect(entries[0]?.event).not.toHaveProperty("shareId");
    });

    test("report the rule, share and variation of the rollout that served a context who meets the prerequisite", async () => {
      streaming(bundle("full", [newCheckout, checkoutCtaCopy], betaTesters));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      client.getValue("checkout-cta-copy", "in-code default", ana);

      const entries = await evaluationEntriesSentOnDispose(client);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.event).toMatchObject({
        key: "checkout-cta-copy",
        evaluatedValue: { value: "Try it free" },
        usedDefault: false,
        evaluationReason: "found-match",
        ruleId: ROLLOUT_RULE_ID,
        shareId: TREATMENT_SHARE_ID,
        variationId: TREATMENT_ID,
      });
    });
  });

  describe("getAllConfigs", () => {
    test("returns the not-met value and its value ID for a context that fails the prerequisite", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const configs = client.getAllConfigs({ context: cleo });

      expect(configs).toEqual({
        "new-checkout": {
          id: NEW_CHECKOUT_ID,
          key: "new-checkout",
          type: "boolean",
          value: "false",
          valueId: "value-id-new-checkout-disabled",
        },
        "express-pay": {
          id: EXPRESS_PAY_ID,
          key: "express-pay",
          type: "boolean",
          value: "false",
          valueId: "value-id-express-pay-not-met",
        },
      });
      client.dispose();
    });

    test("returns the not-met value's variation, and no rule or share", async () => {
      streaming(bundle("full", [newCheckout, checkoutCtaCopy], betaTesters));
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const configs = client.getAllConfigs({ context: cleo });

      expect(configs["checkout-cta-copy"]).toStrictEqual({
        id: CHECKOUT_CTA_COPY_ID,
        key: "checkout-cta-copy",
        type: "string",
        value: "Check out",
        valueId: "value-id-holdout",
        variation: { id: HOLDOUT_ID, name: "holdout" },
      });
      client.dispose();
    });

    test("checks a prerequisite config that the requested config keys leave out", async () => {
      streaming(storefront);
      const client = createClient("sdk-key", { logger });
      await client.initialize();

      const configs = client.getAllConfigs({ context: ana, configKeys: ["express-pay"] });

      expect(configs).toEqual({
        "express-pay": {
          id: EXPRESS_PAY_ID,
          key: "express-pay",
          type: "boolean",
          value: "true",
          valueId: "value-id-express-pay-enabled",
        },
      });
      client.dispose();
    });
  });

  describe("config updates", () => {
    const unrelatedFlag: ConfigFixture = {
      id: "99999999-9999-4999-8999-999999999999",
      key: "dark-mode",
      type: "boolean",
      variations: [],
      target: {
        environmentId: ENVIRONMENT_ID,
        defaultValue: "true",
        defaultValueId: "value-id-on",
        rules: [],
      },
    };

    test("call the watchers of a dependent config, and list it in configsUpdated, when a delta carries only its prerequisite config", async () => {
      streaming(
        bundle("full", [newCheckout, expressPay, unrelatedFlag], storefrontSegments),
        bundle("delta", [newCheckoutForEveryone]),
      );
      const updates: ConfigsUpdate[] = [];
      const expressPayValues: boolean[] = [];
      const darkModeValues: boolean[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("express-pay", false, (value: boolean) => expressPayValues.push(value), cleo);
      client.watch("dark-mode", false, (value: boolean) => darkModeValues.push(value), cleo);
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect([...(updates[1]?.keys ?? [])].sort()).toEqual(["express-pay", "new-checkout"]);
      expect(updates[1]?.removedKeys).toEqual([]);
      expect(expressPayValues).toEqual([false, true]);
      expect(darkModeValues).toEqual([true]);
      client.dispose();
    });

    test("call the watchers of every config that depends on the carried config through a chain", async () => {
      streaming(
        bundle("full", [
          chainConfigRequiring(1, 2),
          chainConfigRequiring(2, 3),
          chainConfigServing(3, "open"),
        ]),
        bundle("delta", [chainConfigServing(3, "shut")]),
      );
      const updates: ConfigsUpdate[] = [];
      const firstConfigValues: string[] = [];
      const secondConfigValues: string[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("chain-1", "in-code default", (value: string) => firstConfigValues.push(value));
      client.watch("chain-2", "in-code default", (value: string) => secondConfigValues.push(value));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect([...(updates[1]?.keys ?? [])].sort()).toEqual(["chain-1", "chain-2", "chain-3"]);
      expect(firstConfigValues).toEqual(["open", "closed"]);
      expect(secondConfigValues).toEqual(["open", "closed"]);
      client.dispose();
    });

    test("call the watchers of a dependent config when a delta carries only a segment its prerequisite config's rules use", async () => {
      const teamPlanIsBetaTesting = {
        [BETA_TESTERS]: { groups: [[traitCondition("beta-testers-g0c0", "/plan", "is one of", "team")]] },
      };
      streaming(storefront, bundle("delta", [], teamPlanIsBetaTesting));
      const updates: ConfigsUpdate[] = [];
      const expressPayValues: boolean[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("express-pay", false, (value: boolean) => expressPayValues.push(value), cleo);
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect([...(updates[1]?.keys ?? [])].sort()).toEqual(["express-pay", "new-checkout"]);
      expect(expressPayValues).toEqual([false, true]);
      client.dispose();
    });

    test("call the watchers of a config whose second prerequisite is on the carried config", async () => {
      const requiringBothGates: ConfigFixture = {
        ...chainConfigRequiring(1, 2),
        target: {
          environmentId: ENVIRONMENT_ID,
          defaultValue: "open",
          defaultValueId: "value-id-open",
          prerequisites: [
            { configId: chainConfigId(2), operator: "is one of", targetValues: ["open"] },
            { configId: chainConfigId(3), operator: "is one of", targetValues: ["open"] },
          ],
          prerequisitesNotMetValue: "closed",
          prerequisitesNotMetValueId: "value-id-closed",
          rules: [],
        },
      };
      streaming(
        bundle("full", [requiringBothGates, chainConfigServing(2, "open"), chainConfigServing(3, "open")]),
        bundle("delta", [chainConfigServing(3, "shut")]),
      );
      const updates: ConfigsUpdate[] = [];
      const dependentConfigValues: string[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("chain-1", "in-code default", (value: string) => dependentConfigValues.push(value));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect([...(updates[1]?.keys ?? [])].sort()).toEqual(["chain-1", "chain-3"]);
      expect(dependentConfigValues).toEqual(["open", "closed"]);
      client.dispose();
    });

    test("keep checking a prerequisite config from an earlier payload after a delta that does not carry it", async () => {
      streaming(storefront, bundle("delta", [unrelatedFlag]));
      const updates: ConfigsUpdate[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();
      await vi.waitFor(() => expect(updates).toHaveLength(2));

      const evaluation = client.evaluate("express-pay", false, ana);

      expect(updates[1]).toEqual({ keys: ["dark-mode"], removedKeys: [] });
      expect(evaluation).toEqual({
        key: "express-pay",
        value: true,
        valueId: "value-id-express-pay-enabled",
        isDefaultValue: false,
        reason: "found-match",
        context: ana,
      });
      client.dispose();
    });

    test("list a dependent config once when a delta carries it together with its prerequisite config", async () => {
      streaming(storefront, bundle("delta", [newCheckoutForEveryone, expressPay]));
      const updates: ConfigsUpdate[] = [];
      const expressPayValues: boolean[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("express-pay", false, (value: boolean) => expressPayValues.push(value), cleo);
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect([...(updates[1]?.keys ?? [])].sort()).toEqual(["express-pay", "new-checkout"]);
      expect(expressPayValues).toEqual([false, true]);
      client.dispose();
    });

    test("list each of two configs that are each other's prerequisite once", async () => {
      streaming(
        bundle("full", [chainConfigRequiring(1, 2), chainConfigRequiring(2, 1)]),
        bundle("delta", [chainConfigRequiring(1, 2)]),
      );
      const updates: ConfigsUpdate[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect([...(updates[1]?.keys ?? [])].sort()).toEqual(["chain-1", "chain-2"]);
      client.dispose();
    });

    test("check a prerequisite on a renamed config against the update that carried only its current key", async () => {
      streaming(
        bundle("full", [chainConfigRequiring(1, 2), chainConfigServing(2, "shut"), underItsOldKey(chainConfigServing(2, "shut"))]),
        bundle("delta", [chainConfigServing(2, "open")]),
      );
      const updates: ConfigsUpdate[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(client.getValue("chain-2", "in-code default")).toEqual("open");
      expect(client.getValue("chain-1", "in-code default")).toEqual("open");
      client.dispose();
    });

    test("keep checking a prerequisite on a renamed config against its newest definition after an update of another config", async () => {
      streaming(
        bundle("full", [chainConfigRequiring(1, 2), chainConfigServing(2, "shut"), underItsOldKey(chainConfigServing(2, "shut"))]),
        bundle("delta", [chainConfigServing(2, "open")]),
        bundle("delta", [chainConfigServing(3, "open")]),
      );
      const updates: ConfigsUpdate[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(3));
      expect(client.getValue("chain-1", "in-code default")).toEqual("open");
      client.dispose();
    });

    test("keep serving the old key of a renamed config after an update that carries only its new key", async () => {
      streaming(
        bundle("full", [underItsOldKey(chainConfigServing(2, "open"))]),
        bundle("delta", [chainConfigServing(2, "open")]),
      );
      const updates: ConfigsUpdate[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(client.getValue("chain-2", "in-code default")).toEqual("open");
      expect(client.getValue("old-chain-2", "in-code default")).toEqual("open");
      client.dispose();
    });

    test("stop meeting a prerequisite once its config's key belongs to a config with another ID", async () => {
      streaming(
        bundle("full", [chainConfigRequiring(1, 2), chainConfigServing(2, "open")]),
        bundle("delta", [{ ...chainConfigServing(2, "open"), id: chainConfigId(3) }]),
      );
      const updates: ConfigsUpdate[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(client.getValue("chain-2", "in-code default")).toEqual("open");
      expect(client.getValue("chain-1", "in-code default")).toEqual("closed");
      client.dispose();
    });

    test("call the watchers of a dependent config, and list it in configsUpdated, when a delta gives its prerequisite config's key to a config with another ID", async () => {
      streaming(
        bundle("full", [chainConfigRequiring(1, 2), chainConfigServing(2, "open")]),
        bundle("delta", [{ ...chainConfigServing(2, "open"), id: chainConfigId(3) }]),
      );
      const updates: ConfigsUpdate[] = [];
      const dependentConfigValues: string[] = [];
      const client = createClient("sdk-key", { logger });
      client.on("configsUpdated", (update) => updates.push(update));
      client.watch("chain-1", "in-code default", (value: string) => dependentConfigValues.push(value));
      await client.initialize();

      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect([...(updates[1]?.keys ?? [])].sort()).toEqual(["chain-1", "chain-2"]);
      expect(updates[1]?.removedKeys).toEqual([]);
      expect(dependentConfigValues).toEqual(["open", "closed"]);
      client.dispose();
    });
  });
});
