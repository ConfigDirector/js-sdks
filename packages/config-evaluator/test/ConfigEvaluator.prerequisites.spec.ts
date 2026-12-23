import { describe, test, expect } from "vitest";
import type { Config, ConfigsById, EvaluationContext, Prerequisite, Segments } from "../src/types";
import { ConfigEvaluator } from "../src/ConfigEvaluator";
import { createStubbedLogger } from "./helpers";

const NEW_CHECKOUT_ID = "11111111-1111-4111-8111-111111111111";
const EXPRESS_PAY_ID = "22222222-2222-4222-8222-222222222222";
const BETA_TESTERS = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INTERNAL_STAFF = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const segments: Segments = {
  [BETA_TESTERS]: {
    groups: [
      [
        {
          id: "beta-testers-g0c0",
          kind: "attribute",
          attribute: "traits",
          trait: "/betaTester",
          operator: "is one of",
          targetType: "text",
          targetValues: ["true"],
        },
      ],
    ],
  },
  [INTERNAL_STAFF]: {
    groups: [
      [
        {
          id: "internal-staff-g0c0",
          kind: "attribute",
          attribute: "traits",
          trait: "/email",
          operator: "ends with any of",
          targetType: "text",
          targetValues: ["@storefront.example"],
        },
      ],
    ],
  },
};

const newCheckout: Config = {
  id: NEW_CHECKOUT_ID,
  key: "new-checkout",
  type: "boolean",
  variations: [],
  target: {
    defaultValue: "false",
    defaultValueId: "id-of-false",
    rules: [
      {
        id: "new-checkout-r0",
        order: 0,
        type: "conditional",
        target: "value",
        value: "true",
        valueId: "id-of-true",
        percentages: [],
        conditions: [{ id: "new-checkout-r0c0", kind: "segment", operator: "in", segmentId: BETA_TESTERS }],
      },
      {
        id: "new-checkout-r1",
        order: 1,
        type: "percentage",
        target: "percentage",
        percentages: [{ id: "new-checkout-r1s0", percentage: 50, value: "true", valueId: "id-of-true" }],
      },
    ],
  },
};

const expressPay: Config = {
  id: EXPRESS_PAY_ID,
  key: "express-pay",
  type: "boolean",
  variations: [],
  target: {
    defaultValue: "false",
    defaultValueId: "id-of-false",
    prerequisites: [{ configId: NEW_CHECKOUT_ID, operator: "is one of", targetValues: ["true"] }],
    prerequisitesNotMetValue: "false",
    prerequisitesNotMetValueId: "id-of-not-met-false",
    rules: [
      {
        id: "express-pay-r0",
        order: 0,
        type: "conditional",
        target: "value",
        value: "true",
        valueId: "id-of-true",
        percentages: [],
        conditions: [
          {
            id: "express-pay-r0c0",
            kind: "attribute",
            attribute: "traits",
            trait: "/plan",
            operator: "is one of",
            targetType: "text",
            targetValues: ["team"],
          },
        ],
      },
      {
        id: "express-pay-r1",
        order: 1,
        type: "conditional",
        target: "value",
        value: "true",
        valueId: "id-of-true",
        percentages: [],
        conditions: [{ id: "express-pay-r1c0", kind: "segment", operator: "in", segmentId: INTERNAL_STAFF }],
      },
    ],
  },
};

const GATE_ID = "33333333-3333-4333-8333-333333333333";
const SECOND_GATE_ID = "44444444-4444-4444-8444-444444444444";
const DEPENDENT_ID = "55555555-5555-4555-8555-555555555555";
const EXPERIMENT_ID = "77777777-7777-4777-8777-777777777777";

const flagServing = (id: string, key: string, defaultValue: string): Config => ({
  id,
  key,
  type: "boolean",
  variations: [],
  target: { defaultValue, defaultValueId: `id-of-${defaultValue}`, rules: [] },
});

const prerequisiteOn = (
  configId: string,
  operator: Prerequisite["operator"],
  ...targetValues: string[]
): Prerequisite => ({ configId, operator, targetValues });

const dependentOn = (...prerequisites: Prerequisite[]): Config => ({
  id: DEPENDENT_ID,
  key: "dependent",
  type: "string",
  variations: [],
  target: {
    defaultValue: "default",
    defaultValueId: "id-of-default",
    prerequisites,
    prerequisitesNotMetValue: "not-met",
    prerequisitesNotMetValueId: "id-of-not-met",
    rules: [],
  },
});

const chainConfigId = (position: number) => `c${position}000000-0000-4000-8000-000000000000`;

const chainOf = (length: number): Config[] =>
  Array.from({ length }, (_, index): Config => {
    const position = index + 1;
    const targetWithoutPrerequisites = { defaultValue: "open", defaultValueId: "id-of-open", rules: [] };
    const targetRequiringTheNextConfig = {
      ...targetWithoutPrerequisites,
      prerequisites: [prerequisiteOn(chainConfigId(position + 1), "is one of", "open")],
      prerequisitesNotMetValue: "closed",
      prerequisitesNotMetValueId: "id-of-closed",
    };
    return {
      id: chainConfigId(position),
      key: `chain-${position}`,
      type: "string",
      variations: [],
      target: position === length ? targetWithoutPrerequisites : targetRequiringTheNextConfig,
    };
  });

const configsByIdOf = (...configs: Config[]): ConfigsById =>
  new Map(configs.map((config) => [config.id, config]));

const ana: EvaluationContext = { context: { id: "ana", traits: { betaTester: true, plan: "team" } } };
const ben: EvaluationContext = { context: { id: "ben", traits: { plan: "free" } } };
const cleo: EvaluationContext = { context: { id: "cleo", traits: { plan: "team" } } };
const dev: EvaluationContext = {
  context: { id: "dev", traits: { email: "dev@storefront.example", plan: "free" } },
};

describe("ConfigEvaluator with prerequisites", () => {
  const evaluator = new ConfigEvaluator(createStubbedLogger());

  describe("evaluate", () => {
    test("serves the not-met value with its value ID to a context the prerequisite config serves a value outside the list", () => {
      const served = evaluator.evaluate(expressPay, cleo, segments, configsByIdOf(newCheckout, expressPay));

      expect(served).toEqual({
        id: EXPRESS_PAY_ID,
        key: "express-pay",
        type: "boolean",
        value: "false",
        valueId: "id-of-not-met-false",
        variation: undefined,
      });
    });

    test("serves the not-met value to a context in a segment of the config's own rules that fails the prerequisite", () => {
      const served = evaluator.evaluate(expressPay, dev, segments, configsByIdOf(newCheckout, expressPay));

      expect(served.value).toEqual("false");
      expect(served.valueId).toEqual("id-of-not-met-false");
    });

    test("runs the config's rules for a context that meets the prerequisite, and serves the rule that matches", () => {
      const served = evaluator.evaluate(expressPay, ana, segments, configsByIdOf(newCheckout, expressPay));

      expect(served.value).toEqual("true");
      expect(served.valueId).toEqual("id-of-true");
    });

    test("serves the default targeting rule value to a context that meets the prerequisite and matches no rule", () => {
      const served = evaluator.evaluate(expressPay, ben, segments, configsByIdOf(newCheckout, expressPay));

      expect(served.value).toEqual("false");
      expect(served.valueId).toEqual("id-of-false");
    });

    test("serves the not-met value's variation, and no rule or share of the config's own rollout", () => {
      const experiment: Config = {
        id: EXPERIMENT_ID,
        key: "checkout-experiment",
        type: "string",
        variations: [
          { id: "variation-control", name: "Control", value: "control" },
          { id: "variation-treatment", name: "Treatment", value: "treatment" },
        ],
        target: {
          defaultValue: "treatment",
          defaultValueId: "id-of-treatment",
          defaultVariationId: "variation-treatment",
          prerequisites: [prerequisiteOn(GATE_ID, "is one of", "true")],
          prerequisitesNotMetValue: "control",
          prerequisitesNotMetValueId: "id-of-control",
          prerequisitesNotMetVariationId: "variation-control",
          rules: [
            {
              id: "checkout-experiment-r0",
              order: 0,
              type: "percentage",
              target: "percentage",
              percentages: [
                {
                  id: "checkout-experiment-r0s0",
                  percentage: 100,
                  value: "treatment",
                  valueId: "id-of-treatment",
                  variationId: "variation-treatment",
                },
              ],
            },
          ],
        },
      };

      const served = evaluator.evaluate(
        experiment,
        { context: { id: "u1" } },
        {},
        configsByIdOf(flagServing(GATE_ID, "gate", "false"), experiment),
      );

      expect(served).toEqual({
        id: EXPERIMENT_ID,
        key: "checkout-experiment",
        type: "string",
        value: "control",
        valueId: "id-of-control",
        variation: { id: "variation-control", name: "Control" },
      });
    });

    test("serves the not-met value when no configs are given to look the prerequisite config up in", () => {
      const served = evaluator.evaluate(dependentOn(prerequisiteOn(GATE_ID, "is one of", "true")), {
        context: { id: "u1" },
      });

      expect(served.value).toEqual("not-met");
    });

    test("runs the rules of a config whose prerequisites list is empty", () => {
      const served = evaluator.evaluate(dependentOn(), { context: { id: "u1" } }, {}, configsByIdOf());

      expect(served.value).toEqual("default");
    });

    test("meets a chain of 5 configs", () => {
      const chain = chainOf(5);

      const served = evaluator.evaluate(
        chain[0] as Config,
        { context: { id: "u1" } },
        {},
        configsByIdOf(...chain),
      );

      expect(served.value).toEqual("open");
    });

    test("meets a chain of 6 configs when it is evaluated from its second config", () => {
      const chain = chainOf(6);

      const served = evaluator.evaluate(
        chain[1] as Config,
        { context: { id: "u1" } },
        {},
        configsByIdOf(...chain),
      );

      expect(served.value).toEqual("open");
    });

    test("serves the not-met value of a config that is its own prerequisite", () => {
      const selfDependent = dependentOn(prerequisiteOn(DEPENDENT_ID, "is one of", "default"));

      const served = evaluator.evaluate(
        selfDependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(selfDependent),
      );

      expect(served.value).toEqual("not-met");
    });
  });

  describe("explain", () => {
    test("names the prerequisite config, the value it served, what served it and that it was not met, and reads every rule as not evaluated", () => {
      const explanation = evaluator.explain(
        expressPay,
        cleo,
        segments,
        configsByIdOf(newCheckout, expressPay),
      );

      expect(explanation.value).toEqual("false");
      expect(explanation.valueId).toEqual("id-of-not-met-false");
      expect(explanation.reason).toEqual("prerequisite-not-met");
      expect(explanation.servedBy).toEqual({ kind: "not-met-value" });
      expect(explanation.rolloutShare).toBeUndefined();
      expect(explanation.prerequisites).toHaveLength(1);
      expect(explanation.prerequisites[0]).toMatchObject({
        configId: NEW_CHECKOUT_ID,
        outcome: "not-met",
        configKey: "new-checkout",
        configExplanation: { value: "false", reason: "found-match", servedBy: { kind: "default" } },
      });
      expect(explanation.rules).toEqual([
        { ruleId: "express-pay-r0", outcome: "not-evaluated", conditions: [], bucket: undefined },
        { ruleId: "express-pay-r1", outcome: "not-evaluated", conditions: [], bucket: undefined },
      ]);
    });

    test("names the rule of the prerequisite config that served a context who meets the prerequisite, and explains the config's own rules", () => {
      const explanation = evaluator.explain(
        expressPay,
        ana,
        segments,
        configsByIdOf(newCheckout, expressPay),
      );

      expect(explanation.value).toEqual("true");
      expect(explanation.reason).toEqual("found-match");
      expect(explanation.servedBy).toEqual({ kind: "rule", ruleId: "express-pay-r0" });
      expect(explanation.prerequisites).toHaveLength(1);
      expect(explanation.prerequisites[0]).toMatchObject({
        configId: NEW_CHECKOUT_ID,
        outcome: "met",
        configKey: "new-checkout",
        configExplanation: { value: "true", servedBy: { kind: "rule", ruleId: "new-checkout-r0" } },
      });
      expect(explanation.rules.map((rule) => rule.outcome)).toEqual(["matched", "not-evaluated"]);
    });

    test("reports no prerequisites for a config that has none", () => {
      const explanation = evaluator.explain(
        newCheckout,
        cleo,
        segments,
        configsByIdOf(newCheckout, expressPay),
      );

      expect(explanation.prerequisites).toEqual([]);
      expect(explanation.reason).toEqual("found-match");
    });

    test("meets 'is NOT one of' when the prerequisite config serves a value outside the list", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is NOT one of", "true"));

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(flagServing(GATE_ID, "gate", "false"), dependent),
      );

      expect(explanation.value).toEqual("default");
      expect(explanation.reason).toEqual("found-match");
      expect(explanation.prerequisites[0]?.outcome).toEqual("met");
    });

    test("does not meet 'is NOT one of' when the prerequisite config serves a listed value", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is NOT one of", "true"));

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(flagServing(GATE_ID, "gate", "true"), dependent),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.reason).toEqual("prerequisite-not-met");
      expect(explanation.prerequisites[0]?.outcome).toEqual("not-met");
    });

    test("matches the operator without regard to case", () => {
      const dependent = dependentOn(
        prerequisiteOn(GATE_ID, "IS NOT ONE OF" as Prerequisite["operator"], "true"),
      );

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(flagServing(GATE_ID, "gate", "false"), dependent),
      );

      expect(explanation.value).toEqual("default");
      expect(explanation.prerequisites[0]?.outcome).toEqual("met");
    });

    test("does not meet a prerequisite whose operator it does not know", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "equals" as Prerequisite["operator"], "true"));

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(flagServing(GATE_ID, "gate", "true"), dependent),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.prerequisites[0]?.outcome).toEqual("not-met");
    });

    test("compares the served value by exact text", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is one of", "pro", "10.0"));

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf({ ...flagServing(GATE_ID, "plan", "Pro"), type: "string" }, dependent),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.prerequisites[0]?.outcome).toEqual("not-met");
    });

    test("does not meet 'is one of' when the prerequisite config is not among the configs given", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is one of", "true"));

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(dependent),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.reason).toEqual("prerequisite-not-met");
      expect(explanation.prerequisites).toEqual([{ configId: GATE_ID, outcome: "config-not-found" }]);
    });

    test("does not meet 'is NOT one of' when the prerequisite config is not among the configs given", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is NOT one of", "true"));

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(dependent),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.prerequisites).toEqual([{ configId: GATE_ID, outcome: "config-not-found" }]);
    });

    test("meets 'is NOT one of' when the prerequisite config serves no value, which no list holds", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is NOT one of", "true"));
      const gateWithoutAValue = {
        ...flagServing(GATE_ID, "gate", "false"),
        target: { rules: [] },
      } as unknown as Config;

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(gateWithoutAValue, dependent),
      );

      expect(explanation.value).toEqual("default");
      expect(explanation.prerequisites[0]?.outcome).toEqual("met");
    });

    test("does not meet 'is one of' when the prerequisite config serves no value", () => {
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is one of", "true"));
      const gateWithoutAValue = {
        ...flagServing(GATE_ID, "gate", "false"),
        target: { rules: [] },
      } as unknown as Config;

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(gateWithoutAValue, dependent),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.prerequisites[0]?.outcome).toEqual("not-met");
    });

    test("stops at the first prerequisite that is not met and reads the ones after it as not evaluated", () => {
      const dependent = dependentOn(
        prerequisiteOn(GATE_ID, "is one of", "true"),
        prerequisiteOn(SECOND_GATE_ID, "is one of", "true"),
      );

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(
          flagServing(GATE_ID, "gate", "false"),
          flagServing(SECOND_GATE_ID, "second-gate", "true"),
          dependent,
        ),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.prerequisites.map((prerequisite) => prerequisite.outcome)).toEqual([
        "not-met",
        "not-evaluated",
      ]);
    });

    test("serves the not-met value when only the second of two prerequisites is not met", () => {
      const dependent = dependentOn(
        prerequisiteOn(GATE_ID, "is one of", "true"),
        prerequisiteOn(SECOND_GATE_ID, "is one of", "true"),
      );

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(
          flagServing(GATE_ID, "gate", "true"),
          flagServing(SECOND_GATE_ID, "second-gate", "false"),
          dependent,
        ),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.prerequisites.map((prerequisite) => prerequisite.outcome)).toEqual([
        "met",
        "not-met",
      ]);
    });

    test("runs the rules when both of two prerequisites are met", () => {
      const dependent = dependentOn(
        prerequisiteOn(GATE_ID, "is one of", "true"),
        prerequisiteOn(SECOND_GATE_ID, "is one of", "true"),
      );

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(
          flagServing(GATE_ID, "gate", "true"),
          flagServing(SECOND_GATE_ID, "second-gate", "true"),
          dependent,
        ),
      );

      expect(explanation.value).toEqual("default");
      expect(explanation.prerequisites.map((prerequisite) => prerequisite.outcome)).toEqual(["met", "met"]);
    });

    test("compares a prerequisite config that fails its own prerequisites by its not-met value, and says its not-met value served it", () => {
      const gate: Config = {
        ...flagServing(GATE_ID, "gate", "true"),
        target: {
          defaultValue: "true",
          defaultValueId: "id-of-true",
          prerequisites: [prerequisiteOn(SECOND_GATE_ID, "is one of", "true")],
          prerequisitesNotMetValue: "false",
          prerequisitesNotMetValueId: "id-of-false",
          rules: [],
        },
      };
      const dependent = dependentOn(prerequisiteOn(GATE_ID, "is one of", "true"));

      const explanation = evaluator.explain(
        dependent,
        { context: { id: "u1" } },
        {},
        configsByIdOf(gate, flagServing(SECOND_GATE_ID, "second-gate", "false"), dependent),
      );

      expect(explanation.value).toEqual("not-met");
      expect(explanation.prerequisites[0]).toMatchObject({
        configId: GATE_ID,
        outcome: "not-met",
        configKey: "gate",
        configExplanation: {
          value: "false",
          reason: "prerequisite-not-met",
          servedBy: { kind: "not-met-value" },
          prerequisites: [{ configId: SECOND_GATE_ID, outcome: "not-met", configKey: "second-gate" }],
        },
      });
    });

    test("does not evaluate the sixth config of a chain, so the fifth serves its not-met value and the chain is not met", () => {
      const chain = chainOf(6);

      const explanation = evaluator.explain(
        chain[0] as Config,
        { context: { id: "u1" } },
        {},
        configsByIdOf(...chain),
      );

      expect(explanation.value).toEqual("closed");
      expect(explanation.reason).toEqual("prerequisite-not-met");
      expect(explanation.prerequisites).toMatchObject([
        {
          configId: chainConfigId(2),
          outcome: "not-met",
          configExplanation: {
            prerequisites: [
              {
                configId: chainConfigId(3),
                outcome: "not-met",
                configExplanation: {
                  prerequisites: [
                    {
                      configId: chainConfigId(4),
                      outcome: "not-met",
                      configExplanation: {
                        prerequisites: [
                          {
                            configId: chainConfigId(5),
                            outcome: "not-met",
                            configExplanation: {
                              value: "closed",
                              servedBy: { kind: "not-met-value" },
                              prerequisites: [{ configId: chainConfigId(6), outcome: "chain-too-long" }],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ]);
    });
  });
});
