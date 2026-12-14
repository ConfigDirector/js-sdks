---
"@configdirector/nextjs-sdk": patch
---

The SDK now sends ConfigDirector only the documented fields of a context. On your server, a telemetry report carries only the `id`, `kind`, `name` and `traits` of each context the server client captures; in the browser, the client sends only the `id`, `kind`, `name`, `traits` and `anonymous` of its context when it connects, at each poll and in each telemetry report. Until now both sent the whole object they were given, so an object with more properties passed as the context, such as your application's own user record, sent every one of them to ConfigDirector, which ignored them. Evaluation is unchanged, and so is the context the browser client keeps and returns to your code.
