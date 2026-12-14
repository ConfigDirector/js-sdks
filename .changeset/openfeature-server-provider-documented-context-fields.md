---
"@configdirector/openfeature-server-provider": patch
---

A telemetry report now carries only the `id`, `kind`, `name` and `traits` of each context the provider captures, as the server SDK does. The provider already builds its contexts from those attributes of an OpenFeature evaluation context and its `anonymous` attribute, so the one difference in a report is that a captured context no longer carries `anonymous: false`, which ConfigDirector read as absent. Evaluation is unchanged.
