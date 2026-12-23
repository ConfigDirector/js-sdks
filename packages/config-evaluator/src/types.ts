import type { ConfigType, ConfigDirectorContext, ConfigDirectorMetaContext } from "@shared/types";
export type { ConfigState, ConfigDirectorLogger } from "@shared/types";

export const TextOperatorList = [
  "equals",
  "does NOT equal",
  "is one of",
  "is NOT one of",
  "starts with any of",
  "does NOT start with any of",
  "ends with any of",
  "does NOT end with any of",
] as const;
export const NumberOperatorList = ["=", "!=", ">", ">=", "<", "<="] as const;
export const SemverOperatorList = ["is one of", "is NOT one of", ">", ">=", "<", "<="] as const;
export const DatetimeOperatorList = ["is before", "is after"] as const;
export const ArrayOperatorList = ["contains any of", "does NOT contain any of"] as const;

export type TextOperator = (typeof TextOperatorList)[number];
export type NumberOperator = (typeof NumberOperatorList)[number];
export type SemverOperator = (typeof SemverOperatorList)[number];
export type DatetimeOperator = (typeof DatetimeOperatorList)[number];
export type ArrayOperator = (typeof ArrayOperatorList)[number];

export type Operator = TextOperator | NumberOperator | SemverOperator | DatetimeOperator | ArrayOperator;

export type Target = "value" | "percentage";

export const TargetTypeList = ["text", "number", "semver", "datetime", "array"] as const;
export type TargetType = (typeof TargetTypeList)[number];

export const SegmentOperatorList = ["in", "not in"] as const;
export type SegmentOperator = (typeof SegmentOperatorList)[number];

export type AttributeCondition = {
  id: string;
  kind?: "attribute" | undefined;
  attribute: string;
  trait?: string | undefined;
  operator: Operator;
  targetType: TargetType;
  targetValues: string[];
};
export type SegmentCondition = {
  id: string;
  kind: "segment";
  operator: SegmentOperator;
  segmentId: string;
};
export type Condition = AttributeCondition | SegmentCondition;

export type ConditionGroup = AttributeCondition[];
export type Segment = {
  groups: ConditionGroup[];
};
export type Segments = Record<string, Segment>;
export type ConditionalRule = {
  id: string;
  type: "conditional";
  order: number;
  conditions: Condition[];
  target: Target;
  value: string | number | boolean | undefined;
  valueId?: string | undefined;
  variationId?: string | undefined;
  percentages: Percentage[];
};
export type Percentage = {
  id: string;
  percentage: number;
  value: string | number | boolean | undefined;
  valueId?: string | undefined;
  variationId?: string | undefined;
};
export type PercentageRule = {
  id: string;
  type: "percentage";
  target: "percentage";
  order: number;
  percentages: Percentage[];
};

export type Rule = ConditionalRule | PercentageRule;

export const PrerequisiteOperatorList = ["is one of", "is NOT one of"] as const;
export type PrerequisiteOperator = (typeof PrerequisiteOperatorList)[number];

export type Prerequisite = {
  configId: string;
  operator: PrerequisiteOperator;
  targetValues: string[];
};

export type TargetingRules = {
  defaultValue: string;
  defaultValueId?: string | undefined;
  defaultVariationId?: string | undefined;
  rules: Rule[];
  prerequisites?: Prerequisite[] | undefined;
  prerequisitesNotMetValue?: string | undefined;
  prerequisitesNotMetValueId?: string | undefined;
  prerequisitesNotMetVariationId?: string | undefined;
};

export type Variation = {
  id?: string | undefined;
  name: string | null | undefined;
  value: string | number | boolean;
};

export type NumericTypeConstraints = {
  min?:
    | {
        relation: ">" | ">=";
        value: number;
      }
    | undefined;
  max?:
    | {
        relation: "<" | "<=";
        value: number;
      }
    | undefined;
};

export type EnumTypeConstraints = {
  valueType: "string" | "number";
  values: string[];
};

export type Config = {
  id: string;
  key: string;
  type: ConfigType;
  typeConstraints?: NumericTypeConstraints | EnumTypeConstraints | null | undefined;
  variations: Variation[];
  target: TargetingRules;
};

export type ConfigsById = ReadonlyMap<string, Config>;

export type EvaluationContext = {
  context?: ConfigDirectorContext;
  metadata?: ConfigDirectorMetaContext;
};

export type ResolvedType = "absent" | "scalar" | "array" | "object" | "unknown-attribute";

export type ConditionCheck = {
  matched: boolean;
  resolvedValue: unknown;
  resolvedType: ResolvedType;
};

export type SegmentCheck = {
  matched: boolean;
  segmentFound: boolean;
  matchedGroupIndex: number | undefined;
};

export type ConditionExplanation =
  | { conditionId: string; outcome: "not-evaluated" }
  | {
      conditionId: string;
      kind: "attribute";
      outcome: "matched" | "not-matched";
      resolvedValue: unknown;
      resolvedType: ResolvedType;
    }
  | {
      conditionId: string;
      kind: "segment";
      outcome: "matched" | "not-matched";
      segmentId: string;
      segmentFound: boolean;
      matchedGroupIndex: number | undefined;
    };

export type Share = {
  percentageId: string;
  from: number;
  to: number;
  value: string | undefined;
};

export type BucketExplanation = {
  identifier: string;
  assignedPercentage: number;
  shares: Share[];
  selectedPercentageId: string | undefined;
};

export type RuleOutcome =
  | "matched"
  | "not-matched"
  | "not-evaluated"
  | "errored"
  | "rollout-skipped-no-identifier";

export type RuleExplanation = {
  ruleId: string;
  outcome: RuleOutcome;
  conditions: ConditionExplanation[];
  bucket: BucketExplanation | undefined;
};

export type ServedBy = { kind: "rule"; ruleId: string } | { kind: "default" } | { kind: "not-met-value" };

export type PrerequisiteExplanation =
  | {
      configId: string;
      outcome: "met" | "not-met";
      configKey: string;
      configExplanation: EvaluationExplanation;
    }
  | { configId: string; outcome: "config-not-found" | "chain-too-long" | "not-evaluated" };

export type PrerequisiteOutcome = PrerequisiteExplanation["outcome"];

export type RolloutShare = { ruleId: string; shareId: string };

export type ServingReason = "found-match" | "rollout-skipped-no-identifier" | "prerequisite-not-met";

export type EvaluationExplanation = {
  value: string | undefined;
  valueId: string | undefined;
  variationId: string | undefined;
  rolloutShare: RolloutShare | undefined;
  reason: ServingReason;
  servedBy: ServedBy;
  prerequisites: PrerequisiteExplanation[];
  rules: RuleExplanation[];
};
