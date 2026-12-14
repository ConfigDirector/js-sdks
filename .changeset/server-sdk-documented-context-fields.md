---
"@configdirector/server-sdk": patch
---

A telemetry report now carries only the `id`, `kind`, `name` and `traits` of each context the SDK captures. Until now the SDK sent the whole object it was given, so an object with more properties passed as the context, such as your application's own user record, sent every one of them to ConfigDirector, which ignored them. Evaluation is unchanged.
