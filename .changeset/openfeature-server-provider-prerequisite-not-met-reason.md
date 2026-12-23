---
"@configdirector/openfeature-server-provider": minor
---

Configs can now have prerequisites. A config with prerequisites runs its targeting rules only for a context that meets every one of them: each prerequisite names another config and the values it has to serve that context, or must not serve it. The provider's bundled server SDK checks them locally, before any targeting rule. A context that fails a prerequisite resolves to the config's not-met value with the OpenFeature reason `DEFAULT`, as a skipped percentage rollout does, and with the not-met value's `variant`: its variation's name, or its value ID for an unnamed variation or a config without variations. A prerequisite is also not met when its config is not among the configs the SDK was sent, or when checking it would evaluate a sixth config of a chain of prerequisites. Checking a prerequisite is not an evaluation of the config it names, and ConfigDirector counts no evaluation of it.

`PROVIDER_CONFIGURATION_CHANGED` now lists in `flagsChanged` the flags that depend on a config an update carried: every config that has it as a prerequisite, directly or through a chain, beside the configs the update included. The same holds when an update carries a segment that the targeting rules of a prerequisite config use.

ConfigDirector sends a config's prerequisites only to SDK versions that evaluate them. An earlier version is sent the config with no targeting rules and the not-met value as its default targeting rule value, so it serves every context the not-met value: upgrading is what makes the config's targeting rules apply to the contexts that meet its prerequisites.
