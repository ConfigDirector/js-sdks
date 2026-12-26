# @configdirector/openfeature-server-provider

## 1.15.0

### Minor Changes

- Configs can now have prerequisites. A config with prerequisites runs its targeting rules only for a context that meets every one of them: each prerequisite names another config and the values it has to serve that context, or must not serve it. The provider's bundled server SDK checks them locally, before any targeting rule. A context that fails a prerequisite resolves to the config's not-met value with the OpenFeature reason `DEFAULT`, as a skipped percentage rollout does, and with the not-met value's `variant`: its variation's name, or its value ID for an unnamed variation or a config without variations. A prerequisite is also not met when its config is not among the configs the SDK was sent, or when checking it would evaluate a sixth config of a chain of prerequisites. A prerequisite on a renamed config is checked against the newest definition the SDK was sent for that config, under its current key or an old one. Checking a prerequisite is not an evaluation of the config it names, and ConfigDirector counts no evaluation of it.

  `PROVIDER_CONFIGURATION_CHANGED` now lists in `flagsChanged` the flags that depend on a config an update carried: every config that has it as a prerequisite, directly or through a chain, beside the configs the update included. The same holds when an update carries a segment that the targeting rules of a prerequisite config use, and when an update gives a prerequisite config's key to another config.

  ConfigDirector sends a config's prerequisites only to SDK versions that evaluate them. An earlier version is sent the config with no targeting rules and the not-met value as its default targeting rule value, so it serves every context the not-met value: upgrading is what makes the config's targeting rules apply to the contexts that meet its prerequisites.

## 1.14.0

### Minor Changes

- A streaming connection or a poll that ConfigDirector rejects, meaning it answers with a 4xx status other than 429 such as a 401 for a server SDK key it does not accept or a 404, no longer ends the connection for the life of the client. The provider now keeps retrying on a rejection schedule whose steps are 1, 2, 4, 8, 16 and 32 minutes, then 60 minutes every time, counted by the rejections in a row, and it starts over at the first step once a connection or a poll succeeds. In polling mode the next poll after a rejected one waits the longer of the polling interval and the rejection wait, and polling returns to its interval once a poll is accepted. When a retry is accepted the provider emits `PROVIDER_READY` and serves the configs' values, so an application recovers without a restart once the cause is repaired.

  The first rejection in a row is reported as before: registering the provider fails with `PROVIDER_NOT_READY`, the provider reports the `ERROR` status and an error is logged. The logged message now names the status and the next wait, for example 'Connection failed with status: 401. The client will try again in 45 seconds.', where it said the error was unrecoverable. In polling mode the message still carries ConfigDirector's answer in parentheses, no longer starts with 'Connection failed with error: ConfigDirectorConnectionError:', and the error now has its `status`. Each later rejection in a row logs one warning naming the next wait.

  While it waits to retry, the provider holds a timer that keeps a Node.js process running, as it already did after a network failure, so a script that used to exit after a rejected key now keeps running until it closes the provider.

  Every wait before a new streaming connection attempt, after a rejection or after any other failure, is now a random length between half its step and the whole step, so clients that lost their connection together do not all come back together: the first reconnect after a network failure comes after 1 to 2 seconds where it came after exactly 2.

  A telemetry report that ConfigDirector rejects, meaning it answers with a 4xx status other than 413 and 429, no longer ends telemetry for the life of the provider. The provider now pauses telemetry for the wait of the same schedule, counted by the rejected reports in a row: it discards the telemetry it holds, collects and sends nothing during the pause, then collects again and reports at its next flush. The count starts over once a report is accepted. Evaluations and tracked events during a pause are not reported and are not counted as dropped. Each rejected report logs one warning naming the pause, for example 'A telemetry report was rejected with status 401. Telemetry is paused for 45 seconds.' A report rejected while the provider is closing logs the warning without a pause. While telemetry is paused, the error for a context with an invalid kind is logged once per kind for the pause, and again after it; it was logged once for the rest of the process after telemetry ended.

- The provider now computes the ids it reports to ConfigDirector for in-code default values with SHA-384 instead of SHA-256. ConfigDirector resolves ids reported under either algorithm, so nothing changes in what you call or in the values served.
- A telemetry report is now at most 10,485,760 bytes, the most ConfigDirector accepts, so a report is no longer refused whole for its size. A report fills up with the tracked events first, then the evaluations, then the captured contexts, and what does not fit is dropped at that flush and counted in the report's dropped counts; the provider logs one warning per report that drops entries this way, naming how many evaluations and captured contexts were left out. A report under the limit is sent exactly as before. The provider also no longer sends a captured context whose identifier or name has more than 256 characters or whose traits are more than 64 KB of JSON: the config is still evaluated with the context, and the report counts an invalid context submission with the reason, as ConfigDirector counted it on arrival until now.

### Patch Changes

- A telemetry report now carries only the `id`, `kind`, `name` and `traits` of each context the provider captures, as the server SDK does. The provider already builds its contexts from those attributes of an OpenFeature evaluation context and its `anonymous` attribute, so the one difference in a report is that a captured context no longer carries `anonymous: false`, which ConfigDirector read as absent. Evaluation is unchanged.
- `new ConfigDirectorProvider(...)` now throws a `ConfigDirectorValidationError` when `telemetry.eventQueueLimit` is not a whole number between 100 and 100,000, or when `telemetry.flushInterval` is not a positive, finite number of milliseconds, such as 0, a negative number, `NaN` or `Infinity`. A number given as a string, such as `"5000"` read straight from an environment variable, is refused as well. This applies in every connection mode, `offline` included. Until now these values were accepted: an `eventQueueLimit` outside the documented range sized the telemetry queues anyway, an unusable `flushInterval` made the provider send a telemetry report about every millisecond while events kept coming, and a number given as a string was used as that number. Leaving either option out still gives its default, 5,000 events and 30,000 milliseconds.

## 1.13.2

### Patch Changes

- 073bbdc: An evaluation context with neither a `targetingKey` nor an `id` that skips a percentage rollout is now resolved by the targeting rules after it, as it is after a conditional rule it does not match. Since 1.13.0 the skipped rollout ended the evaluation and the flag resolved to the default targeting rule value, even when a later rule matched the context. A later rule that applies resolves with the reason `TARGETING_MATCH`; `DEFAULT` stays for a context resolved to the default targeting rule value after a skipped rollout.

## 1.13.1

### Patch Changes

- cc89cc4: The provider now keeps reporting telemetry after ConfigDirector refuses a report as too large. That report is discarded with a warning and the next one is still sent. Before, the refusal stopped telemetry until the process restarted.

## 1.13.0

### Minor Changes

- 237c380: The `variant` in evaluation details is now the variation's name when the config has variations and the variation served has a name, such as `treatment`. Before, it was always the value ID. It stays the value ID for a config without variations and for an unnamed variation. If you send `variant` to an analytics tool, an experiment's evaluations now show up under the variation names.

  An evaluation context with neither a `targetingKey` nor an `id` now skips percentage rollouts. The flag resolves to the default targeting rule value with the reason `DEFAULT`, and the targeting rules after the rollout are not tried. Before, every such context was served the rollout's first share. Give an anonymous context a stable `targetingKey`, such as a session ID, to keep it in a rollout. A rule that serves a single value still applies to a context without one.

  The evaluation counts the provider sends to ConfigDirector now say which variation was served, and which percentage rollout and share served it, so ConfigDirector can count the contexts each variation of an experiment reached.

- a49fc51: The provider now implements OpenFeature's tracking. `client.track(eventName, context?, details?)` reports to ConfigDirector that something happened, such as a completed checkout, so ConfigDirector can show it on the live feed and count it for each variation of a running experiment. Before, a `track` call did nothing. `details.value` is sent as the event's value, the other keys of `details` as the event's details, and the `targetingKey` (or `id`) and `kind` of the merged evaluation context as the context the event happened for.

  An event counts for an experiment only when its evaluation context has the `targetingKey` the experiment's flag was evaluated with. Without one, the event is still reported. The `targetingKey` of a context marked `anonymous` is not sent.

  Tracked events are sent with the next telemetry batch, at most 1,000 per batch; events beyond that are not reported. An event whose name does not have 1 to 150 characters is not reported. Details with more than 20 top-level keys or larger than 1 KB as JSON, and a `value` that is not a finite number, are left out and the event is still reported. Each of these logs one warning per telemetry batch. `track` does nothing in `offline` mode.

## 1.12.0

### Minor Changes

- 7a328c3: Evaluation details now carry the reason, the variant, and an error code when an error made the provider serve the in-code default value: `FLAG_NOT_FOUND` for a config that does not exist, `TYPE_MISMATCH` for a value of another type, and `PROVIDER_NOT_READY` before values arrive. OpenFeature error hooks now run in these cases.
- 1ff7a02: When no config arrives within the connection timeout, initialization now fails: `setProviderAndWait` rejects, and the provider reports the `ERROR` status until config arrives, then `READY`. Before, it reported `READY` while serving in-code default values, then `READY` again once config arrived. To start without waiting for ConfigDirector, call `setProvider` instead, or catch the rejection.

### Patch Changes

- f305d86: A JSON config read with an object as its in-code default value now gives the config's value only when that value is a JSON object, and one read with an array as its in-code default value only when the value is a JSON array. Before, a JSON array reached a read with an object, and a JSON object a read with an array. Such a read now gives the in-code default value with the reason `type-mismatch`, or the error code `TYPE_MISMATCH` through the OpenFeature providers. It is reported to ConfigDirector, so the dashboard shows the Config type mismatch alert for the config, as it does for other mismatches.
- 437fc57: OpenFeature events, hooks and logs now show the provider's name, `ConfigDirectorProvider`, where they showed a minified name such as `e`: the `providerName` of provider events, `providerMetadata.name` in a hook's context, and OpenFeature's own log messages.

## 1.11.1

### Patch Changes

- The `reason` of the evaluation carried by the `configEvaluated` hook of the client options is typed with the same values as in the client SDKs, which now include `cached`. The provider never reports `cached`: client SDKs report it for the values they keep on the device. Code with an exhaustive `switch` over the reason needs a case for it.

## 1.11.0

### Minor Changes

- d0ef5ba: The provider runs in `offline` mode through the client options it already takes: `connection: { mode: "offline", file }` or `connection: { mode: "offline", values }` serves those values to every evaluation without connecting to ConfigDirector or sending anything. An offline provider needs no server SDK key, so `new ConfigDirectorProvider({ connection: { mode: "offline", values } })` takes the options alone. Registering an offline provider whose values cannot be loaded fails with a `ConfigDirectorInitializationError`, which the package exports along with the `OfflineValues`, `OfflineValue` and `OfflineClientOptions` types.

## 1.10.0

### Minor Changes

- 248d226: The provider reads a top-level `kind` field from the evaluation context, beside `targetingKey`, as the ConfigDirector context kind, for example `{ targetingKey: "42", kind: "device" }`; leaving it out means `user`. A `kind` inside `traits` stays an ordinary trait. A kind must have 1 to 64 characters, using only lowercase letters, digits, `-` and `_`. With any other kind, including one that is not a string, the whole context is ignored: the evaluation still resolves successfully, to the value for no context, and the SDK logs an error.

## 1.9.1

### Patch Changes

- 672b190: A segment change now reaches watchers. When an update from the server carries a segment, the `watch` callbacks of every config whose targeting rules use that segment are called with the newly evaluated value, and the `configsUpdated` event lists those configs in `keys` beside the configs the update included. Previously, editing a segment or one of its environment overrides changed the values served without calling any watcher, and `configsUpdated` reported no keys. The OpenFeature provider lists the same configs in the `flagsChanged` list of `PROVIDER_CONFIGURATION_CHANGED`.

## 1.9.0

### Minor Changes

- Targeting rules can now use segments. The provider's bundled server SDK reads the `segments` section of the server payload and evaluates segment conditions (`in` / `not in` a segment) locally, combined by AND with the rule's other conditions as every condition already is. Segments received in a full update replace the ones held, and a delta adds to them. ConfigDirector only sends rules with segment conditions to SDK versions that evaluate them, so upgrading is what makes rules that use segments apply to this application.

## 1.8.0

### Minor Changes

- eeef332: A config whose served value is an empty string now evaluates to the default value with the `value-missing` reason, for every config type and every requested type, as the other ConfigDirector SDKs already do. Previously a string, JSON, or enum config holding an empty string was served as `""` when read as a string, and other reads reported `invalid-number`, `invalid-boolean`, or `invalid-json`. An application that relied on receiving `""` should read the config with `""` as its default value.
- 67cdcf6: The client now reports configs that a full update from the server no longer includes. The `configsUpdated` event has a new `removedKeys` property listing them, and `keys` still lists only the configs the update included. The `watch` callbacks of a removed config are called with their default value. Previously a removed config silently stopped being served, and its watchers kept acting on the last value they were sent. The OpenFeature providers include removed keys in the `flagsChanged` list of `PROVIDER_CONFIGURATION_CHANGED`.
- 0cd0087: The server-side polling interval for `connection.mode: "polling"` keeps its default of 300 seconds (5 minutes) and now has a minimum of 60 seconds. A configured `pollingInterval` below the minimum is raised to the minimum and a single warning is logged when the client is created; the interval is never rejected. In `streaming` mode the interval has no effect and nothing is logged. The `pollingInterval` option documentation, which wrongly stated a default of 60 seconds, now states the actual default and the minimum.

### Patch Changes

- 3794556: Trait pointers in targeting rules now follow RFC 6901 exactly. A pointer that does not start with `/` no longer resolves by dropping its first character, and a pointer with an escape other than `~0` or `~1` no longer resolves to a member named with the literal text; both now resolve to a missing trait. The SDKs no longer depend on `@jsonjoy.com/json-pointer`, whose packages require `tslib` without declaring it as a dependency, so the SDKs failed to load with `Cannot find module 'tslib'` in Yarn projects that did not otherwise install it.

## 1.7.0

### Minor Changes

- Default percentage rollouts to the first bucket when there is no context identifier on server evaluations.

## 1.6.1

### Patch Changes

- Fixed telemetry reporter to include appName and appVersion with telemetry data to support activity graphs.

## 1.6.0

### Minor Changes

- A boolean, integer, or float config requested as a string now evaluates to the default value with the `type-mismatch` reason, instead of the value's text with `found-match`, so the mistake reaches ConfigDirector's type-mismatch alert. Reading a JSON config as a string still returns its raw document.

## 1.5.0

### Minor Changes

- Fix bug in conditional rule evaluation incorrectly evaluating multiple conditions in an OR instead of AND

## 1.4.0

### Minor Changes

- Retry 429 response codes. The SDK server may return a 429 when the account capacity is reached, but the clients must continue to retry in order to reconnect once the limit is cleared.

## 1.2.0

### Minor Changes

- 41e6f0e: Added a `connectionError` client event and hook that fires when the connection to ConfigDirector fails with an unrecoverable error (for example a revoked SDK key), including when the failure happens after the client was already connected and serving configs. Previously such a post-connection fatal error was silent: the transport stopped reconnecting, the client kept reporting ready, and configs quietly went stale with no way to observe it. The error is now also logged at error level.

### Patch Changes

- badf8ae: Fixed a config whose value is legitimately the empty string being treated as missing. `getValue` with a string default now returns `""` (reason `found-match`) instead of falling back to the default with reason `value-missing`. When an empty string cannot satisfy the requested type, the evaluation reason now reflects the actual failure (`invalid-number`, `invalid-boolean`, or `invalid-json`) rather than `value-missing`.
- 48c169c: Fixed the `polling` connection mode leaving its interval timer running after an unrecoverable (4xx) response to a scheduled poll. The transport now closes itself, stopping the useless poll attempts and the repeated warning logs, and `isConnected` correctly reports `false`.
- 556a40e: Fixed the `polling` and `one-time` connection modes permanently stopping after a transient network failure. A thrown network error (device offline, DNS failure, connection reset) is now treated as retryable and polling resumes on the next interval, matching how streaming mode already behaved. Only 4xx responses and permission errors remain unrecoverable.
- 428823f: Fixed `dispose()` on the server client leaving the telemetry flush timer running, which kept the Node.js event loop alive indefinitely and prevented graceful process shutdown. Disposing the client now stops telemetry collection and flushes any pending telemetry events in the background.
- 18a02e4: Fixed numeric config value parsing in `getValue` accepting malformed values: trailing garbage (`"42abc"` returned 42), surrounding whitespace, hexadecimal notation, and multi-dot strings (`"1.2.3"` returned 1.2) are now rejected and return the provided default with the evaluation reason `invalid-number`, matching the strict parsing already used by targeting-rule evaluation. Exponent notation on integer configs now parses to its full value (`"1e3"` is 1000, previously 1). Valid values, including fractional values on integer configs (still truncated), are unaffected.
- 2dc8410: Hardened the telemetry flush loop: an unexpected error thrown during a flush no longer kills telemetry collection permanently with an unhandled promise rejection — it is logged and the next flush is scheduled as usual. A flush already in flight when the client is closed no longer re-arms the flush timer after close, and concurrent flush triggers no longer stack multiple parallel flush timers. Closing the client now always completes cleanup even if the final flush attempt fails.
- 7b57427: Fixed `getValue` returning a raw string of the wrong runtime type when the requested type and the config's declared type are incompatible (for example a boolean default against an integer config, or an object default against a string config). Such mismatches now return the provided default value with the evaluation reason `type-mismatch`. A JSON config whose parsed value does not match the requested type (including a literal `null` requested as an object) also returns the default with `type-mismatch` instead of the wrong-typed value. Enum configs requested as a boolean now parse `"true"`/`"false"` values instead of returning the raw string. String defaults continue to accept any config type as-is, and enum values that cast to a consumer-defined string or numeric enum continue to be returned unchanged.

## 1.0.0

Initial public release.
