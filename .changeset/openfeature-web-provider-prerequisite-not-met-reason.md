---
"@configdirector/openfeature-web-provider": minor
---

The provider knows the evaluation reason `prerequisite-not-met`, which returns a config's not-met value because the context does not meet the config's prerequisites, and resolves it with the OpenFeature reason `DEFAULT`. Only server SDKs report that reason: in the browser a not-met value still resolves with `TARGETING_MATCH`, as every value ConfigDirector evaluated does.
