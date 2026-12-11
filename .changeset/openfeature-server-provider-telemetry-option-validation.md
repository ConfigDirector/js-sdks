---
"@configdirector/openfeature-server-provider": patch
---

`new ConfigDirectorProvider(...)` now throws a `ConfigDirectorValidationError` when `telemetry.eventQueueLimit` is not a whole number between 100 and 100,000, or when `telemetry.flushInterval` is not a positive, finite number of milliseconds, such as 0, a negative number, `NaN` or `Infinity`. A number given as a string, such as `"5000"` read straight from an environment variable, is refused as well. This applies in every connection mode, `offline` included. Until now these values were accepted: an `eventQueueLimit` outside the documented range sized the telemetry queues anyway, an unusable `flushInterval` made the provider send a telemetry report about every millisecond while events kept coming, and a number given as a string was used as that number. Leaving either option out still gives its default, 5,000 events and 30,000 milliseconds.
