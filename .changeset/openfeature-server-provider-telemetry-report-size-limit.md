---
"@configdirector/openfeature-server-provider": minor
---

A telemetry report is now at most 10,485,760 bytes, the most ConfigDirector accepts, so a report is no longer refused whole for its size. A report fills up with the tracked events first, then the evaluations, then the captured contexts, and what does not fit is dropped at that flush and counted in the report's dropped counts; the provider logs one warning per report that drops entries this way, naming how many evaluations and captured contexts were left out. A report under the limit is sent exactly as before. The provider also no longer sends a captured context whose identifier or name has more than 256 characters or whose traits are more than 64 KB of JSON: the config is still evaluated with the context, and the report counts an invalid context submission with the reason, as ConfigDirector counted it on arrival until now.
