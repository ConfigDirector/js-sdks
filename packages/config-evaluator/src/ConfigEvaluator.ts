import { ConditionEvaluator } from "./ConditionEvaluator";
import { SegmentEvaluator } from "./SegmentEvaluator";
import { assignPercentage } from "./percent-hashing";
import { effectiveContextKind } from "./context-kind";
import type {
  Condition,
  ConditionExplanation,
  ConditionalRule,
  Config,
  ConfigsById,
  EvaluationContext,
  ConfigState,
  Percentage,
  Prerequisite,
  PrerequisiteExplanation,
  Rule,
  ConfigDirectorLogger,
  EvaluationExplanation,
  RolloutShare,
  RuleExplanation,
  RuleOutcome,
  Segments,
  ServingReason,
  Share,
} from "./types";

type ServedValue = {
  value: string;
  valueId: string | undefined;
  variationId: string | undefined;
  rolloutShare: RolloutShare | undefined;
};

type RuleServing =
  | { kind: "served"; ruleId: string; servedValue: ServedValue }
  | { kind: "not-matched" }
  | { kind: "rollout-skipped-no-identifier" };

const NOT_MATCHED: RuleServing = { kind: "not-matched" };

const outcomeByServingKind: { [K in RuleServing["kind"]]: RuleOutcome } = {
  served: "matched",
  "not-matched": "not-matched",
  "rollout-skipped-no-identifier": "rollout-skipped-no-identifier",
};

type WalkedRule = {
  explanation: RuleExplanation;
  serving: RuleServing;
};

const notEvaluatedRuleExplanation = (rule: Rule): RuleExplanation => ({
  ruleId: rule.id,
  outcome: "not-evaluated",
  conditions: [],
  bucket: undefined,
});

type CheckedPrerequisites = {
  everyPrerequisiteIsMet: boolean;
  explanations: PrerequisiteExplanation[];
};

const LONGEST_PREREQUISITE_CHAIN = 5;
const FIRST_CHAIN_POSITION = 1;

const servedValueMeets = (prerequisite: Prerequisite, servedValue: string | undefined): boolean => {
  if (servedValue == null) {
    return false;
  }
  const servedValueIsListed = prerequisite.targetValues.includes(servedValue);
  switch (prerequisite.operator.toLowerCase()) {
    case "is one of":
      return servedValueIsListed;
    case "is not one of":
      return !servedValueIsListed;
    default:
      return false;
  }
};

const servedVariation = (config: Config, variationId: string | undefined): ConfigState["variation"] => {
  if (variationId === undefined) {
    return undefined;
  }
  const variation = (config.variations ?? []).find((candidate) => candidate.id === variationId);
  return variation ? { id: variationId, name: variation.name } : undefined;
};

export const servedConfigState = (config: Config, explanation: EvaluationExplanation): ConfigState => ({
  id: config.id,
  key: config.key,
  type: config.type,
  value: explanation.value,
  valueId: explanation.valueId,
  variation: servedVariation(config, explanation.variationId),
  ...explanation.rolloutShare,
});

export class ConfigEvaluator {
  private readonly conditionEvaluator = new ConditionEvaluator();
  private readonly segmentEvaluator = new SegmentEvaluator(this.conditionEvaluator);

  constructor(private readonly logger: ConfigDirectorLogger) {
    if (!logger || !logger.warn || !logger.error || !logger.info) {
      throw new TypeError("The provided logger is not a valid 'ConfigDirectorLogger'");
    }

    this.logger = logger;
  }

  public evaluate(
    config: Config,
    context?: EvaluationContext,
    segments?: Segments,
    configsById?: ConfigsById,
  ): ConfigState {
    return servedConfigState(config, this.explain(config, context, segments, configsById));
  }

  /**
   * Evaluate a config for a context and record how the value was reached: every rule in the
   * order it was walked with its outcome, the conditions that were checked with what they
   * resolved to, and the share a rollout assigned the context to. A rollout reached by a context
   * without an identifier is skipped and the walk goes on to the next rule; when no later rule
   * applies, the default targeting rule value is served with the reason
   * `rollout-skipped-no-identifier`. `evaluate` is this walk with only
   * the value, its value ID, its variation and the rollout share that served it kept, so the two
   * cannot disagree. `segments` is the payload's segments map, which a segment condition looks
   * its segment up in; a segment it does not hold never matches.
   *
   * A config's prerequisites are checked in list order before any of its rules. Checking one
   * evaluates the config it names, found in `configsById`, for the same context, its own
   * prerequisites first, and compares the value served with the prerequisite's target values by
   * exact text. At the first prerequisite that is not met the config's not-met value is served
   * with the reason `prerequisite-not-met`, every rule reads `not-evaluated`, and the
   * prerequisites after it read `not-evaluated` too. A prerequisite is also not met when
   * `configsById` does not hold its config (`config-not-found`), when checking it would evaluate
   * a sixth config of a chain that starts at the config being explained (`chain-too-long`), or
   * when its config serves no value. `prerequisites` reports each one with the key of its config
   * and that config's own explanation: the value it served, what served it, and its prerequisites
   * in turn.
   */
  public explain(
    config: Config,
    context?: EvaluationContext,
    segments?: Segments,
    configsById?: ConfigsById,
  ): EvaluationExplanation {
    return this.explainAtChainPosition(config, context, segments, configsById, FIRST_CHAIN_POSITION);
  }

  private explainAtChainPosition(
    config: Config,
    context: EvaluationContext | undefined,
    segments: Segments | undefined,
    configsById: ConfigsById | undefined,
    chainPosition: number,
  ): EvaluationExplanation {
    const rules = [...(config.target?.rules ?? [])].sort(
      (rule, otherRule) =>
        (rule.order ?? Number.MAX_SAFE_INTEGER) - (otherRule.order ?? Number.MAX_SAFE_INTEGER),
    );
    const checkedPrerequisites = this.checkPrerequisites(
      config,
      context,
      segments,
      configsById,
      chainPosition,
    );
    if (!checkedPrerequisites.everyPrerequisiteIsMet) {
      return {
        value: config.target?.prerequisitesNotMetValue,
        valueId: config.target?.prerequisitesNotMetValueId,
        variationId: config.target?.prerequisitesNotMetVariationId,
        rolloutShare: undefined,
        reason: "prerequisite-not-met",
        servedBy: { kind: "not-met-value" },
        prerequisites: checkedPrerequisites.explanations,
        rules: rules.map(notEvaluatedRuleExplanation),
      };
    }

    const walkedRules: WalkedRule[] = [];
    for (const rule of rules) {
      const walkedRule = this.explainRule(rule, config, context, segments);
      walkedRules.push(walkedRule);
      if (walkedRule.serving.kind === "served") {
        break;
      }
    }
    const ruleExplanations: RuleExplanation[] = [
      ...walkedRules.map((walkedRule) => walkedRule.explanation),
      ...rules.slice(walkedRules.length).map(notEvaluatedRuleExplanation),
    ];
    const defaultTargetingRuleValue = (reason: ServingReason): EvaluationExplanation => ({
      value: config.target?.defaultValue,
      valueId: config.target?.defaultValueId,
      variationId: config.target?.defaultVariationId,
      rolloutShare: undefined,
      reason,
      servedBy: { kind: "default" },
      prerequisites: checkedPrerequisites.explanations,
      rules: ruleExplanations,
    });

    const lastServing = walkedRules[walkedRules.length - 1]?.serving ?? NOT_MATCHED;
    if (lastServing.kind === "served") {
      return {
        ...lastServing.servedValue,
        reason: "found-match",
        servedBy: { kind: "rule", ruleId: lastServing.ruleId },
        prerequisites: checkedPrerequisites.explanations,
        rules: ruleExplanations,
      };
    }
    const aRolloutWasSkipped = walkedRules.some(
      (walkedRule) => walkedRule.serving.kind === "rollout-skipped-no-identifier",
    );
    return defaultTargetingRuleValue(aRolloutWasSkipped ? "rollout-skipped-no-identifier" : "found-match");
  }

  private checkPrerequisites(
    config: Config,
    context: EvaluationContext | undefined,
    segments: Segments | undefined,
    configsById: ConfigsById | undefined,
    chainPosition: number,
  ): CheckedPrerequisites {
    const explanations: PrerequisiteExplanation[] = [];
    let everyPrerequisiteIsMet = true;
    for (const prerequisite of config.target?.prerequisites ?? []) {
      if (!everyPrerequisiteIsMet) {
        explanations.push({ configId: prerequisite.configId, outcome: "not-evaluated" });
        continue;
      }
      const explanation = this.explainPrerequisite(
        prerequisite,
        context,
        segments,
        configsById,
        chainPosition,
      );
      explanations.push(explanation);
      everyPrerequisiteIsMet = explanation.outcome === "met";
    }
    return { everyPrerequisiteIsMet, explanations };
  }

  private explainPrerequisite(
    prerequisite: Prerequisite,
    context: EvaluationContext | undefined,
    segments: Segments | undefined,
    configsById: ConfigsById | undefined,
    dependentConfigChainPosition: number,
  ): PrerequisiteExplanation {
    const prerequisiteConfig = configsById?.get(prerequisite.configId);
    if (prerequisiteConfig === undefined) {
      return { configId: prerequisite.configId, outcome: "config-not-found" };
    }
    if (dependentConfigChainPosition === LONGEST_PREREQUISITE_CHAIN) {
      return { configId: prerequisite.configId, outcome: "chain-too-long" };
    }
    const configExplanation = this.explainAtChainPosition(
      prerequisiteConfig,
      context,
      segments,
      configsById,
      dependentConfigChainPosition + 1,
    );
    return {
      configId: prerequisite.configId,
      outcome: servedValueMeets(prerequisite, configExplanation.value) ? "met" : "not-met",
      configKey: prerequisiteConfig.key,
      configExplanation,
    };
  }

  private explainRule(
    rule: Rule,
    config: Config,
    context: EvaluationContext | undefined,
    segments: Segments | undefined,
  ): WalkedRule {
    const explanation: RuleExplanation = {
      ruleId: rule.id,
      outcome: "not-matched",
      conditions: [],
      bucket: undefined,
    };
    try {
      let serving = NOT_MATCHED;
      if (rule.type == "percentage") {
        serving = this.explainRollout(rule, config, context, explanation);
      } else if (rule.type == "conditional") {
        serving = this.explainConditionalRule(rule, config, context, segments, explanation);
      }
      explanation.outcome = outcomeByServingKind[serving.kind];
      return { explanation, serving };
    } catch (error) {
      this.logger.warn(
        `There was an error while evaluating a targeting rule '${rule?.id}' for '${config?.key}'. The rule will be disregarded.`,
        {
          error,
          configKey: config?.key,
          ruleId: rule?.id,
        },
      );
      return {
        explanation: { ruleId: rule.id, outcome: "errored", conditions: [], bucket: undefined },
        serving: NOT_MATCHED,
      };
    }
  }

  private explainRollout(
    rule: Rule,
    config: Config,
    context: EvaluationContext | undefined,
    explanation: RuleExplanation,
  ): RuleServing {
    if (rule.percentages == null) {
      return NOT_MATCHED;
    }
    const identifier = context?.context?.id ?? undefined;
    if (identifier === undefined) {
      return { kind: "rollout-skipped-no-identifier" };
    }
    const assignedPercentage = assignPercentage({
      configId: config.id,
      contextIdentifier: identifier,
      contextKind: effectiveContextKind(context),
    });
    const shares: Share[] = [];
    let shareStart = 0.0;
    let selectedPercentage: Percentage | undefined = undefined;
    // A bucket spans [shareStart, shareEnd). Strict, so a context landing exactly on a boundary
    // belongs to the bucket that starts there -- which is what keeps a 0% bucket unreachable and
    // each bucket's share exact. See SEMANTICS.md §7.1 in targeting-rules-contract.
    for (const percentage of rule.percentages) {
      const shareEnd = shareStart + percentage.percentage;
      shares.push({
        percentageId: percentage.id,
        from: shareStart,
        to: shareEnd,
        value: percentage.value?.toString(),
      });
      if (selectedPercentage === undefined && assignedPercentage < shareEnd) {
        selectedPercentage = percentage;
      }
      shareStart = shareEnd;
    }

    explanation.bucket = {
      identifier,
      assignedPercentage,
      shares,
      selectedPercentageId: selectedPercentage?.id,
    };
    if (selectedPercentage?.value == null) {
      return NOT_MATCHED;
    }
    return {
      kind: "served",
      ruleId: rule.id,
      servedValue: {
        value: selectedPercentage.value.toString(),
        valueId: selectedPercentage.valueId,
        variationId: selectedPercentage.variationId,
        rolloutShare: { ruleId: rule.id, shareId: selectedPercentage.id },
      },
    };
  }

  private explainConditionalRule(
    rule: ConditionalRule,
    config: Config,
    context: EvaluationContext | undefined,
    segments: Segments | undefined,
    explanation: RuleExplanation,
  ): RuleServing {
    let aConditionDidNotMatch = false;
    for (const condition of rule.conditions ?? []) {
      if (aConditionDidNotMatch) {
        explanation.conditions.push({ conditionId: condition.id, outcome: "not-evaluated" });
        continue;
      }
      const checked = this.explainCondition(condition, context, segments);
      explanation.conditions.push(checked);
      aConditionDidNotMatch = checked.outcome !== "matched";
    }

    if (aConditionDidNotMatch) {
      return NOT_MATCHED;
    }
    if (rule.target == "value") {
      if (rule.value == null) {
        return NOT_MATCHED;
      }
      return {
        kind: "served",
        ruleId: rule.id,
        servedValue: {
          value: rule.value.toString(),
          valueId: rule.valueId,
          variationId: rule.variationId,
          rolloutShare: undefined,
        },
      };
    }
    if (rule.target == "percentage") {
      return this.explainRollout(rule, config, context, explanation);
    }
    return NOT_MATCHED;
  }

  private explainCondition(
    condition: Condition,
    context: EvaluationContext | undefined,
    segments: Segments | undefined,
  ): ConditionExplanation {
    if (condition.kind === "segment") {
      const check = this.segmentEvaluator.explain(condition, segments, context);
      return {
        conditionId: condition.id,
        kind: "segment",
        outcome: check.matched ? "matched" : "not-matched",
        segmentId: condition.segmentId,
        segmentFound: check.segmentFound,
        matchedGroupIndex: check.matchedGroupIndex,
      };
    }
    const check = this.conditionEvaluator.explain(condition, context);
    return {
      conditionId: condition.id,
      kind: "attribute",
      outcome: check.matched ? "matched" : "not-matched",
      resolvedValue: check.resolvedValue,
      resolvedType: check.resolvedType,
    };
  }
}
