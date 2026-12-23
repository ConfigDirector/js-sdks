---
"@configdirector/config-evaluator-internal": minor
---

Added prerequisites. A config's `target` can carry `prerequisites`, a list of `{ configId, operator, targetValues }` with the operator `is one of` or `is NOT one of`, and the not-met value as `prerequisitesNotMetValue`, `prerequisitesNotMetValueId` and `prerequisitesNotMetVariationId`. `ConfigEvaluator.evaluate` and `ConfigEvaluator.explain` take the configs a prerequisite can name as a fourth argument, `configsById`, a map keyed by config id.

The prerequisites are checked in list order before any rule. Checking one evaluates the config it names for the same context, its own prerequisites first, and compares the value served with the target values by exact text. At the first prerequisite that is not met the not-met value is served, with its value ID and variation and no rollout share, and no rule runs. A prerequisite is also not met when `configsById` does not hold its config, when checking it would evaluate a sixth config of a chain, and when its config serves no value. A config without prerequisites evaluates as before.

`explain` reports it: the new `reason` is `prerequisite-not-met`, `servedBy` is `{ kind: "not-met-value" }`, and every rule reads `not-evaluated`. `EvaluationExplanation` gains `prerequisites`, one entry per prerequisite with its `configId` and `outcome`: `met` or `not-met` with the `configKey` and the `configExplanation` of the config it tests, `config-not-found`, `chain-too-long`, or `not-evaluated` for the prerequisites after the first one that is not met. It is an empty list for a config without prerequisites. New types: `Prerequisite`, `PrerequisiteOperator`, `PrerequisiteExplanation`, `PrerequisiteOutcome`, `ConfigsById`, and the `PrerequisiteOperatorList` constant.
