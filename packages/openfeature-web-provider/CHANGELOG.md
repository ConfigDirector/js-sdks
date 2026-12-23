# @configdirector/openfeature-web-provider

## 1.14.0

### Minor Changes

- The provider knows the evaluation reason `prerequisite-not-met`, which returns a config's not-met value because the context does not meet the config's prerequisites, and resolves it with the OpenFeature reason `DEFAULT`. Only server SDKs report that reason: in the browser a not-met value still resolves with `TARGETING_MATCH`, as every value ConfigDirector evaluated does.

## 1.13.0

### Minor Changes

- A streaming connection or a poll that ConfigDirector rejects, meaning it answers with a 4xx status other than 429 such as a 401 for a client SDK key it does not accept or a 404, no longer ends the connection for the life of the client. The provider now keeps retrying on a rejection schedule whose steps are 1, 2, 4, 8, 16 and 32 minutes, then 60 minutes every time, counted by the rejections in a row, and it starts over at the first step once a connection or a poll succeeds. In polling mode the next poll after a rejected one waits the longer of the polling interval and the rejection wait, and polling returns to its interval once a poll is accepted. When a retry is accepted the provider emits `PROVIDER_READY` and serves the configs' values, so an application recovers without a restart once the cause is repaired.

  The first rejection in a row is reported as before: registering the provider fails with `PROVIDER_NOT_READY`, the provider reports the `ERROR` status and an error is logged. The logged message now names the status and the next wait, for example 'Connection failed with status: 401. The client will try again in 45 seconds.', where it said the error was unrecoverable. In polling mode the message still carries ConfigDirector's answer in parentheses, no longer starts with 'Connection failed with error: ConfigDirectorConnectionError:', and the error now has its `status`. Each later rejection in a row logs one warning naming the next wait.

  Every wait before a new streaming connection attempt, after a rejection or after any other failure, is now a random length between half its step and the whole step, so clients that lost their connection together do not all come back together: the first reconnect after a network failure comes after 1 to 2 seconds where it came after exactly 2.

  A telemetry report that ConfigDirector rejects, meaning it answers with a 4xx status other than 413 and 429, no longer ends telemetry for the life of the provider. The provider now pauses telemetry for the wait of the same schedule, counted by the rejected reports in a row: it discards the telemetry it holds, collects and sends nothing during the pause, then collects again and reports at its next flush. The count starts over once a report is accepted. Evaluations and tracked events during a pause are not reported and are not counted as dropped. Each rejected report logs one warning naming the pause, for example 'A telemetry report was rejected with status 401. Telemetry is paused for 45 seconds.' A report rejected while the provider is closing logs the warning without a pause. In the browser a report whose request fails with a `TypeError` or a `NotAllowedError`, as it does for an answer without CORS headers or a lost network, pauses telemetry the same way where it ended it, and the warning names the error in place of a status.

- The provider now computes the ids it reports to ConfigDirector for in-code default values, and the digest of the client SDK key it keeps with the values on the device, with SHA-384 instead of SHA-256. The `localStorage` key the values are kept under by default changes with the digest. The entry kept under the former key is neither read nor removed, so a browser that cannot connect on its first start after the upgrade serves in-code default values until it connects once; an entry kept by a `caching.provider` of your own carries the former digest and is removed as unreadable, with the same effect. ConfigDirector resolves ids reported under either algorithm, so nothing changes in what you call or in the values served.
- A telemetry report is now bounded at 10,485,760 bytes, the most ConfigDirector accepts, the same way the server SDK bounds its reports: a report fills up with the tracked events first, then the evaluations, and the evaluations that do not fit are dropped at that flush and counted in the report's dropped counts, with one warning per report naming how many were left out. A report of this SDK holds at most 1,000 tracked events and 1,000 evaluations, so it stays well under the limit and is sent exactly as before; the bound is a safeguard shared with the server SDK.

## 1.12.0

### Minor Changes

- 985d1e7: An evaluation context over the context size limits is now ignored before it is sent: an `id` or a `name` longer than 256 characters, or `traits` over 64 KB once written as JSON (65,536 bytes in UTF-8). Initialization and context changes still succeed, flags resolve to the values for no context, and the SDK logs an error that names the limit. ConfigDirector receives a count of these context changes by limit, never the context's identifier, name or traits. ConfigDirector already ignores such a context when it arrives, so the values served do not change; the provider now stops sending it.

## 1.11.2

### Patch Changes

- 497e79a: In polling mode, a response that arrives after a later `updateContext`, `pauseNetwork` or `close()` is now ignored, and polling always sends the latest context. Before, when the context changed before the first response arrived, for example when a user signed in during a slow start, the late response could switch the client back to the previous context: `context`, the values, `contextUpdated` and every poll used it again. After `pauseNetwork`, including when a React Native app went to the background, the late response made the client ready and it polled while paused. After `close()` or `dispose()`, it applied its values and kept polling. Now the call that was waiting for that response returns once its timeout runs out, or as soon as the client is ready again after `resumeNetwork`. In polling and streaming mode alike, an `initialize` or `updateContext` that a later call replaced no longer sets `context` or fires `contextUpdated`; it returns once the later call's values arrive, or at its own timeout. A call that was waiting for its first values when `pauseNetwork` or a later call came no longer waits forever.

## 1.11.1

### Patch Changes

- cc89cc4: The provider now keeps reporting telemetry after ConfigDirector refuses a report as too large. That report is discarded with a warning and the next one is still sent. Before, the refusal stopped telemetry until the page reloaded.

## 1.11.0

### Minor Changes

- a49fc51: The provider now implements OpenFeature's tracking. `client.track(eventName, details?)` reports to ConfigDirector that something happened, such as a completed checkout, so ConfigDirector can show it on the live feed and count it for each variation of a running experiment. Before, a `track` call did nothing. `details.value` is sent as the event's value and the other keys of `details` as the event's details. The event is reported for the context the provider last received from OpenFeature, with its `targetingKey` (or `id`) and `kind`.

  An event counts for an experiment only when that context has the `targetingKey` the experiment's flag was evaluated with. Without one, the event is still reported. The `targetingKey` of a context marked `anonymous` is not sent.

  Tracked events are sent with the next telemetry batch, at most 1,000 per batch; events beyond that are not reported. An event whose name does not have 1 to 150 characters is not reported. Details with more than 20 top-level keys or larger than 1 KB as JSON, and a `value` that is not a finite number, are left out and the event is still reported. Each of these logs one warning per telemetry batch. `track` does nothing in `offline` mode.

  A telemetry report larger than 32 KB is now sent as an ordinary request instead of a `keepalive` one. Browsers refuse `keepalive` requests beyond 64 KB, and a refused report used to stop the SDK's reporting for the rest of the page's life. A report that large may not complete if the page closes while it is being sent.

- d427395: The `variant` in evaluation details is now the variation's name when the config has variations and the variation served has a name, such as `treatment`. Before, it was always the value ID. It stays the value ID for a config without variations and for an unnamed variation. If you send `variant` to an analytics tool, an experiment's evaluations now show up under the variation names.

  The evaluation counts the provider sends to ConfigDirector now say which variation was served, and which percentage rollout and share served it, so ConfigDirector can count the contexts each variation of an experiment reached. This holds for values kept on the device as well.

## 1.10.1

### Patch Changes

- c11f5d0: In polling mode, `updateContext` now gets the values for the new context, and `resumeNetwork` makes the client ready again. Before, when no config had changed since the client's last values, `updateContext` kept serving the previous context's values, and the client stayed not ready and logged a timeout warning until a config changed. In React Native, the same happened after the app came back to the foreground or got its connection back. Each `initialize`, `updateContext` and `resumeNetwork` in polling mode now downloads the full set of values.

## 1.10.0

### Minor Changes

- 7a328c3: Evaluation details now carry the reason, the variant, and an error code when an error made the provider serve the in-code default value: `FLAG_NOT_FOUND` for a config that does not exist, `TYPE_MISMATCH` for a value of another type, and `PROVIDER_NOT_READY` before values arrive. Values kept on the device report the `CACHED` reason. OpenFeature error hooks now run in these cases.

### Patch Changes

- f305d86: A JSON config read with an object as its in-code default value now gives the config's value only when that value is a JSON object, and one read with an array as its in-code default value only when the value is a JSON array. Before, a JSON array reached a read with an object, and a JSON object a read with an array. Such a read now gives the in-code default value with the reason `type-mismatch`, or the error code `TYPE_MISMATCH` through the OpenFeature providers. It is reported to ConfigDirector, so the dashboard shows the Config type mismatch alert for the config, as it does for other mismatches.
- 399ee39: The values kept on the device, in `localStorage` or in a `CachingProvider` of your own, no longer include the client SDK key, only its SHA-256 digest. Values kept by an earlier version are removed on the first launch after the upgrade, so that launch resolves flags to the default values passed to the OpenFeature client until live values arrive. On a page without `crypto.subtle`, such as a plain `http` page on a host other than `localhost`, a `CachingProvider` of your own is no longer called and nothing is kept, as the default store already kept nothing there.
- 437fc57: OpenFeature events, hooks and logs now show the provider's name, `ConfigDirectorProvider`, where they showed a minified name such as `r`: the `providerName` of provider events, `providerMetadata.name` in a hook's context, and OpenFeature's own log messages.

## 1.9.1

### Patch Changes

- 7dab866: The SDK now sends its instance ID with telemetry, the same ID it connects with, so ConfigDirector can tell which browser the telemetry came from.

## 1.9.0

### Minor Changes

- a8456cf: The instance ID the SDK stores in the browser's `localStorage` now lasts until the site's data is cleared, instead of being replaced six hours after it was created, so an anonymous visitor counts as one monthly active user a month. An instance ID stored by an earlier version of the SDK is kept.
- e80c752: The provider keeps the last values it received from ConfigDirector in the browser's `localStorage` and serves them on the next launch of the same context until live values arrive, so an application opened without a network resolves flags to the values ConfigDirector last sent instead of the default values passed to the OpenFeature client. `setProviderAndWait` still rejects with `ProviderNotReadyError` on a timeout; the provider then reports the `STALE` status, with a `Stale` event, while it serves the kept values, and `READY` once live values arrive. A context change that cannot connect reports an error and then `STALE` again. Resolution details still carry no reason. The new `caching` option of the provider's constructor turns this off with `enabled: false` or replaces the store with a `CachingProvider` of your own (`read`, `write`, `remove` and `sizeLimit` in bytes), both exported as types; the default store keeps the entry under a key derived from the client SDK key with a size limit of 256 KB, above which nothing is kept. Nothing is kept in `offline` mode.

## 1.8.0

### Minor Changes

- 9affaaa: The provider runs in `offline` mode through the client options it already takes: `connection: { mode: "offline", values }` serves those values to every evaluation without connecting to ConfigDirector or sending anything. An offline provider needs no client SDK key, so `new ConfigDirectorProvider({ connection: { mode: "offline", values } })` takes the options alone. Registering an offline provider whose values cannot be loaded fails with a `ConfigDirectorInitializationError`, which the package exports along with the `OfflineValues`, `OfflineValue` and `OfflineClientOptions` types.

## 1.7.0

### Minor Changes

- 7ea20eb: The provider reads a top-level `kind` field from the evaluation context, beside `targetingKey`, as the ConfigDirector context kind, for example `{ targetingKey: "42", kind: "device" }`; leaving it out means `user`. A `kind` inside `traits` stays an ordinary trait. A kind must have 1 to 64 characters, using only lowercase letters, digits, `-` and `_`. With any other kind, including one that is not a string, the whole context is ignored: initialization and context changes still succeed, flags resolve to the values for no context, and the SDK logs an error.

## 1.6.1

### Patch Changes

- 11bd406: A telemetry failure while recording a context update or while closing the client is now logged as a warning instead of surfacing as an unhandled promise rejection.
- 11bd406: When Web Workers are unavailable, the browser client now turns telemetry off and logs a single warning saying why, instead of leaving an unhandled promise rejection (`ReferenceError: Worker is not defined`) after its first successful connection. This happens in DOM test environments such as jsdom and happy-dom, where the rejection failed Vitest runs even when every test passed, and wherever constructing the worker throws. The client otherwise behaves as before: `initialize` resolves, the client becomes ready, and configs are served normally.

## 1.6.0

### Minor Changes

- 0cd0087: The client-side polling interval for `connection.mode: "polling"` now defaults to 60 seconds (previously 5 minutes) and has a minimum of 30 seconds (previously 60 seconds). A configured `pollingInterval` below the minimum is raised to the minimum and a single warning is logged when the client is created; the interval is never rejected. In `streaming` mode the interval has no effect and nothing is logged.
- eeef332: A config whose served value is an empty string now evaluates to the default value with the `value-missing` reason, for every config type and every requested type, as the other ConfigDirector SDKs already do. Previously a string, JSON, or enum config holding an empty string was served as `""` when read as a string, and other reads reported `invalid-number`, `invalid-boolean`, or `invalid-json`. An application that relied on receiving `""` should read the config with `""` as its default value.
- eeef332: `isInitializing` now means the client is trying to get its very first payload. It becomes `true` when `initialize` is called on a client that has never received a payload, stays `true` through timeouts and retries, and becomes `false` when the first payload arrives, when a fatal connection error stops the retries, or on `close`. Previously it stayed `true` forever after a fatal connection error, which kept the Vue plugin from initializing that client again, and it was also set by an `initialize` call on a client that already had a payload. `updateContext` and `resumeNetwork` never set it.
- 67cdcf6: The client now reports configs that a full update from the server no longer includes. The `configsUpdated` event has a new `removedKeys` property listing them, and `keys` still lists only the configs the update included. The `watch` callbacks of a removed config are called with their default value. Previously a removed config silently stopped being served, and its watchers kept acting on the last value they were sent. The OpenFeature providers include removed keys in the `flagsChanged` list of `PROVIDER_CONFIGURATION_CHANGED`.
- eeef332: Client telemetry now starts with the client's first connection instead of when the client is constructed. In the browser the telemetry worker is created on the first successful `initialize`, and in React Native the flush timer starts then. A client that is only constructed and never initialized, such as the discarded instance React StrictMode creates, holds no worker or timer. Evaluations recorded before the first connection are kept, up to the telemetry queue limit, and reported once telemetry starts.

### Patch Changes

- 94866bf: A context change no longer emits `PROVIDER_STALE`. The OpenFeature web SDK already puts the provider in the `RECONCILING` status and emits `PROVIDER_RECONCILING` while the provider's context change handler runs, as the OpenFeature specification expects, so handlers for `PROVIDER_STALE` are no longer called on `setContext`.

## 1.5.1

### Patch Changes

- Fixed telemetry reporter to include appName and appVersion with telemetry data to support activity graphs.

## 1.5.0

### Minor Changes

- A boolean, integer, or float config requested as a string now evaluates to the default value with the `type-mismatch` reason, instead of the value's text with `found-match`, so the mistake reaches ConfigDirector's type-mismatch alert. Reading a JSON config as a string still returns its raw document.

## 1.4.1

### Patch Changes

- 3d3ff18: The provider now reports when ConfigDirector could not be reached in time. When no config state arrives within `connection.timeout`, `initialize` rejects with a `ProviderNotReadyError`, so `OpenFeature.setProviderAndWait` rejects and the provider's status is `ERROR` instead of `READY`; a context change that times out sets the same status. The underlying client keeps trying to connect, and the provider emits `PROVIDER_READY` as soon as config state arrives. Until then flags resolve to the config state received earlier, or to their default values when there is none. Previously the provider reported `READY` while serving default values. A successful context change no longer emits a redundant `PROVIDER_READY` after the SDK's own `PROVIDER_CONTEXT_CHANGED`.

## 1.4.0

### Minor Changes

- Retry 429 response codes. The SDK server may return a 429 when the account capacity is reached, but the clients must continue to retry in order to reconnect once the limit is cleared.

## 1.3.0

### Minor Changes

- 4f7db37: Changed the default polling interval for `connection.mode: "polling"` from 60 seconds to 5 minutes, and enforced a minimum polling interval of 60 seconds. A configured `pollingInterval` below 60 seconds is raised to 60 seconds and a warning is logged.

## 1.2.0

### Minor Changes

- 41e6f0e: Added a `connectionError` client event and hook that fires when the connection to ConfigDirector fails with an unrecoverable error (for example a revoked SDK key), including when the failure happens after the client was already connected and serving configs. Previously such a post-connection fatal error was silent: the transport stopped reconnecting, the client kept reporting ready, and configs quietly went stale with no way to observe it. The error is now also logged at error level.

### Patch Changes

- 03c1287: Fixed closing the client before it received its first payload leaving `isReady` reporting `true` and firing a spurious `clientReady` event on the closed client. `close()` now also clears the initializing state.
- badf8ae: Fixed a config whose value is legitimately the empty string being treated as missing. `getValue` with a string default now returns `""` (reason `found-match`) instead of falling back to the default with reason `value-missing`. When an empty string cannot satisfy the requested type, the evaluation reason now reflects the actual failure (`invalid-number`, `invalid-boolean`, or `invalid-json`) rather than `value-missing`.
- 48c169c: Fixed the `polling` connection mode leaving its interval timer running after an unrecoverable (4xx) response to a scheduled poll. The transport now closes itself, stopping the useless poll attempts and the repeated warning logs, and `isConnected` correctly reports `false`.
- 556a40e: Fixed the `polling` and `one-time` connection modes permanently stopping after a transient network failure. A thrown network error (device offline, DNS failure, connection reset) is now treated as retryable and polling resumes on the next interval, matching how streaming mode already behaved. Only 4xx responses and permission errors remain unrecoverable.
- 18a02e4: Fixed numeric config value parsing in `getValue` accepting malformed values: trailing garbage (`"42abc"` returned 42), surrounding whitespace, hexadecimal notation, and multi-dot strings (`"1.2.3"` returned 1.2) are now rejected and return the provided default with the evaluation reason `invalid-number`, matching the strict parsing already used by targeting-rule evaluation. Exponent notation on integer configs now parses to its full value (`"1e3"` is 1000, previously 1). Valid values, including fractional values on integer configs (still truncated), are unaffected.
- 2dc8410: Hardened the telemetry flush loop: an unexpected error thrown during a flush no longer kills telemetry collection permanently with an unhandled promise rejection — it is logged and the next flush is scheduled as usual. A flush already in flight when the client is closed no longer re-arms the flush timer after close, and concurrent flush triggers no longer stack multiple parallel flush timers. Closing the client now always completes cleanup even if the final flush attempt fails.
- 7b57427: Fixed `getValue` returning a raw string of the wrong runtime type when the requested type and the config's declared type are incompatible (for example a boolean default against an integer config, or an object default against a string config). Such mismatches now return the provided default value with the evaluation reason `type-mismatch`. A JSON config whose parsed value does not match the requested type (including a literal `null` requested as an object) also returns the default with `type-mismatch` instead of the wrong-typed value. Enum configs requested as a boolean now parse `"true"`/`"false"` values instead of returning the raw string. String defaults continue to accept any config type as-is, and enum values that cast to a consumer-defined string or numeric enum continue to be returned unchanged.
- 30bf04f: Fixed telemetry breaking on insecure origins (plain HTTP), where the browser does not expose `crypto.subtle`. Value-id generation now degrades gracefully by omitting the value id instead of failing, so telemetry events for JSON and long config values are still reported on non-HTTPS deployments such as intranet or local test environments.
- a70b839: Fixed closing the browser client potentially hanging forever waiting for the telemetry web worker to acknowledge shutdown. Closing now times out after 6 seconds and the worker is always terminated — both after a graceful acknowledgment and on timeout — so a crashed or unresponsive worker can no longer leak or stall shutdown.
- 90baebc: Hardened the telemetry web worker integration: closing the client no longer throws in environments without a DOM `document`; and the worker ignores a duplicate initialization message instead of silently starting a second event collector, which split telemetry into separate reports and leaked the first collector's flush timer.

## 1.0.0

Initial public release.
