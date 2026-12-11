---
"@configdirector/openfeature-web-provider": minor
---

A telemetry report is now bounded at 10,485,760 bytes, the most ConfigDirector accepts, the same way the server SDK bounds its reports: a report fills up with the tracked events first, then the evaluations, and the evaluations that do not fit are dropped at that flush and counted in the report's dropped counts, with one warning per report naming how many were left out. A report of this SDK holds at most 1,000 tracked events and 1,000 evaluations, so it stays well under the limit and is sent exactly as before; the bound is a safeguard shared with the server SDK.
