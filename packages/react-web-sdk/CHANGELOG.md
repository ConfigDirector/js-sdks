# @configdirector/react-web-sdk

## 1.14.0

### Minor Changes

- The `EvaluationReason` type gains `prerequisite-not-met`: a config's not-met value was returned because the context does not meet the config's prerequisites. Only server SDKs report it, and this SDK reports `found-match` for every value ConfigDirector evaluated for it, but code that handles every reason exhaustively needs a case for it.

## 1.13.0

### Minor Changes

- A streaming connection or a poll that ConfigDirector rejects, meaning it answers with a 4xx status other than 429 such as a 401 for a client SDK key it does not accept or a 404, no longer ends the connection for the life of the client. The client now keeps retrying on a rejection schedule whose steps are 1, 2, 4, 8, 16 and 32 minutes, then 60 minutes every time, counted by the rejections in a row, and it starts over at the first step once a connection or a poll succeeds. In polling mode the next poll after a rejected one waits the longer of the polling interval and the rejection wait, and polling returns to its interval once a poll is accepted. When a retry is accepted the client becomes ready and `clientReady` fires, so an application recovers without a restart once the cause is repaired.

  The first rejection in a row is reported as before: `initialize` returns at once with the client not ready, `isInitializing` turns `false`, an error is logged and `connectionError` fires. The error message now names the status and the next wait, for example 'Connection failed with status: 401. The client will try again in 45 seconds.', where it said the error was unrecoverable. In polling mode the message still carries ConfigDirector's answer in parentheses, no longer starts with 'Connection failed with error: ConfigDirectorConnectionError:', and the error now has its `status`. Each later rejection in a row logs one warning naming the next wait and fires no event; a rejection that follows a successful connection is reported in full again. Calling `initialize` again, updating the context or resuming the network tries at once, and a rejection of that attempt is reported in full and counts as the next rejection in a row.

  While streaming, a rejected `initialize` or `updateContext` takes its context on before `connectionError` fires, as a call that timed out already takes it on: `context` returns the new context, `contextUpdated` fires, and the retries carry it.

  Every wait before a new streaming connection attempt, after a rejection or after any other failure, is now a random length between half its step and the whole step, so clients that lost their connection together do not all come back together: the first reconnect after a network failure comes after 1 to 2 seconds where it came after exactly 2.

  A telemetry report that ConfigDirector rejects, meaning it answers with a 4xx status other than 413 and 429, no longer ends telemetry for the life of the client. The client now pauses telemetry for the wait of the same schedule, counted by the rejected reports in a row: it discards the telemetry it holds, collects and sends nothing during the pause, then collects again and reports at its next flush. The count starts over once a report is accepted. Evaluations and tracked events during a pause are not reported and are not counted as dropped. Each rejected report logs one warning naming the pause, for example 'A telemetry report was rejected with status 401. Telemetry is paused for 45 seconds.' A report rejected while the client is closing logs the warning without a pause. In the browser a report whose request fails with a `TypeError` or a `NotAllowedError`, as it does for an answer without CORS headers or a lost network, pauses telemetry the same way where it ended it, and the warning names the error in place of a status.

- The SDK now computes the ids it reports to ConfigDirector for in-code default values, and the digest of the client SDK key it keeps with the values on the device, with SHA-384 instead of SHA-256. The `localStorage` key the values are kept under by default changes with the digest. The entry kept under the former key is neither read nor removed, so a browser that cannot connect on its first start after the upgrade serves in-code default values until it connects once; an entry kept by a `caching.provider` of your own carries the former digest and is removed as unreadable, with the same effect. ConfigDirector resolves ids reported under either algorithm, so nothing changes in what you call or in the values served.
- A telemetry report is now bounded at 10,485,760 bytes, the most ConfigDirector accepts, the same way the server SDK bounds its reports: a report fills up with the tracked events first, then the evaluations, and the evaluations that do not fit are dropped at that flush and counted in the report's dropped counts, with one warning per report naming how many were left out. A report of this SDK holds at most 1,000 tracked events and 1,000 evaluations, so it stays well under the limit and is sent exactly as before; the bound is a safeguard shared with the server SDK.

### Patch Changes

- The SDK now sends ConfigDirector only the `id`, `kind`, `name`, `traits` and `anonymous` of your context: when it connects, at each poll and in each telemetry report. Until now it sent the whole object it was given, so an object with more properties passed as the context, such as your application's own user record, sent every one of them from the browser to ConfigDirector, which ignored them. The context the client keeps, evaluates with and returns to your code is still the object you gave it.

## 1.12.0

### Minor Changes

- 985d1e7: A context over the context size limits is now ignored before it is sent: an `id` or a `name` longer than 256 characters, or `traits` over 64 KB once written as JSON (65,536 bytes in UTF-8). It is ignored as a context with an invalid kind is: the call completes and connects as if no context had been supplied, so flags evaluate for no context, `context` reads as none, and `contextUpdated` reports none. The SDK logs one error that names the limit, and ConfigDirector receives a count of these calls by limit, never the context's identifier, name or traits. ConfigDirector already ignores such a context when it arrives, so the values served do not change; the client now stops sending it. This applies to the `context` prop of `ConfigDirectorProvider` and to `useContext().updateContext`. The test client records such a call as an empty context in `contextUpdates`.

## 1.11.2

### Patch Changes

- 497e79a: In polling mode, a response that arrives after a later `updateContext`, `pauseNetwork` or `close()` is now ignored, and polling always sends the latest context. Before, when the context changed before the first response arrived, for example when a user signed in during a slow start, the late response could switch the client back to the previous context: `context`, the values, `contextUpdated` and every poll used it again. After `pauseNetwork`, including when a React Native app went to the background, the late response made the client ready and it polled while paused. After `close()` or `dispose()`, it applied its values and kept polling. Now the call that was waiting for that response returns once its timeout runs out, or as soon as the client is ready again after `resumeNetwork`. In polling and streaming mode alike, an `initialize` or `updateContext` that a later call replaced no longer sets `context` or fires `contextUpdated`; it returns once the later call's values arrive, or at its own timeout. A call that was waiting for its first values when `pauseNetwork` or a later call came no longer waits forever.

## 1.11.1

### Patch Changes

- cc89cc4: The SDK now keeps reporting telemetry after ConfigDirector refuses a report as too large. That report is discarded with a warning and the next one is still sent. Before, the refusal stopped telemetry until the page reloaded.

## 1.11.0

### Minor Changes

- a49fc51: The client from `useClient()` has a new `track(eventName, options?)` method that reports to ConfigDirector that something happened for the current context, such as a completed checkout, so ConfigDirector can show it on the live feed and count it for each variation of a running experiment. `options` takes a `value`, a number of any kind such as an amount of money, a count or a duration, and `details`, an object whose values are strings, numbers, booleans, or nested objects and arrays. The new `TrackOptions`, `TrackedEventDetails` and `TrackedEventDetailValue` types are exported.

  An event counts for an experiment only when the client's context has an `id`, the one the experiment's config was evaluated for. Before the client has a context, or for a context without an `id`, the event is still reported. The `id` of a context marked `anonymous` is not sent.

  Tracked events are sent with the next telemetry batch, at most 1,000 per batch; events beyond that are not reported. An event whose name does not have 1 to 150 characters is not reported. Details with more than 20 top-level keys or larger than 1 KB as JSON, and a `value` that is not a finite number, are left out and the event is still reported. Each of these logs one warning per telemetry batch. `track` never throws, and does nothing in `offline` mode.

  The test client from `@configdirector/react-web-sdk/testing` records the events the code under test tracked in `testClient.trackedEvents`, in call order, as `{ name, context?, value?, details? }`. An event whose name the SDK would not report is not recorded, and a value or details the SDK would leave out are missing from the record. The limit of 1,000 events per telemetry batch does not apply to the record. The new `TrackedEvent` type is exported from the testing entry point.

  A telemetry report larger than 32 KB is now sent as an ordinary request instead of a `keepalive` one. Browsers refuse `keepalive` requests beyond 64 KB, and a refused report used to stop the SDK's reporting for the rest of the page's life. A report that large may not complete if the page closes while it is being sent.

- d427395: The client's `evaluate` and `configEvaluated` event now carry `variation`: the `id` and `name` of the variation that was served. It is `undefined` when the config has no variations or the in-code default value is returned, and an unnamed variation has no `name`. The new `Variation` type is exported.

  The evaluation counts the SDK sends to ConfigDirector now say which variation was served, and which percentage rollout and share served it, so ConfigDirector can count the contexts each variation of an experiment reached. This holds for values kept on the device as well.

  The `EvaluationReason` type gains `rollout-skipped-no-identifier`. Only server SDKs report it, but code that handles every reason exhaustively needs a case for it.

## 1.10.1

### Patch Changes

- c11f5d0: In polling mode, `updateContext` now gets the values for the new context, and `resumeNetwork` makes the client ready again. Before, when no config had changed since the client's last values, `updateContext` kept serving the previous context's values, and the client stayed not ready and logged a timeout warning until a config changed. In React Native, the same happened after the app came back to the foreground or got its connection back. Each `initialize`, `updateContext` and `resumeNetwork` in polling mode now downloads the full set of values.

## 1.10.0

### Minor Changes

- 7a328c3: Added `evaluate(key, defaultValue)`, which returns the value together with the reason it was served and its value ID, the same evaluation that `configEvaluated` reports. The `ConfigEvaluation` and `EvaluationReason` types are exported.

### Patch Changes

- f305d86: A JSON config read with an object as its in-code default value now gives the config's value only when that value is a JSON object, and one read with an array as its in-code default value only when the value is a JSON array. Before, a JSON array reached a read with an object, and a JSON object a read with an array. Such a read now gives the in-code default value with the reason `type-mismatch`, or the error code `TYPE_MISMATCH` through the OpenFeature providers. It is reported to ConfigDirector, so the dashboard shows the Config type mismatch alert for the config, as it does for other mismatches.
- 399ee39: The values kept on the device, in `localStorage` or in a `CachingProvider` of your own, no longer include the client SDK key, only its SHA-256 digest. Values kept by an earlier version are removed on the first launch after the upgrade, so that launch serves the in-code default values until live values arrive. On a page without `crypto.subtle`, such as a plain `http` page on a host other than `localhost`, a `CachingProvider` of your own is no longer called and nothing is kept, as the default store already kept nothing there.

## 1.9.1

### Patch Changes

- 7dab866: The SDK now sends its instance ID with telemetry, the same ID it connects with, so ConfigDirector can tell which browser the telemetry came from.

## 1.9.0

### Minor Changes

- a8456cf: The instance ID the SDK stores in the browser's `localStorage` now lasts until the site's data is cleared, instead of being replaced six hours after it was created, so an anonymous visitor counts as one monthly active user a month. An instance ID stored by an earlier version of the SDK is kept.
- e80c752: The provider's client keeps the last values it received from ConfigDirector in the browser's `localStorage` and serves them on the next launch of the same context until live values arrive, so an application opened without a network shows the values ConfigDirector last sent instead of the in-code default values. Every evaluation served this way carries the new evaluation reason `cached`, with `isDefaultValue` false. The client is not ready while it serves them: the status stays `loading` and then `default` as before, the provider's initialization still waits for live values or its timeout, and `clientReady` fires when live values arrive; a new `cachedValuesLoaded` event, with a matching hook, fires when the kept values are loaded, together with `configsUpdated`. The new `caching` prop of `ConfigDirectorProvider` and option of `withProvider` turns this off with `enabled: false` or replaces the store with a `CachingProvider` of your own (`read`, `write`, `remove` and `sizeLimit` in bytes), both exported as types; the default store keeps the entry under a key derived from the client SDK key with a size limit of 256 KB, above which nothing is kept. Nothing is kept in `offline` mode.

## 1.8.0

### Minor Changes

- a0702a0: `ConfigDirectorProvider` and `withProvider` accept `mode="offline"`, a mode in which the client never connects to ConfigDirector and sends nothing, and a new `values` prop. In offline mode the client serves `values`, one value per config key, to every context, with the config type of each value decided by the value itself, or the in-code default values when no `values` are given. A change to the `context` prop stores the new context, keeps the values, and returns the status to `ready`. `sdkKey` is now optional: `<ConfigDirectorProvider mode="offline" values={{ "new-checkout": true }}>` needs no key, while every other mode still fails without one as before. A value such as `null`, or `values` given in `streaming` or `polling` mode, keeps the client from becoming ready: every config returns its in-code default value, the provider's status stays `loading` and reports a `ConfigDirectorInitializationError` as an unhandled promise rejection, and `withProvider` rejects with it. The `OfflineValues` and `OfflineValue` types describe the values.

## 1.7.0

### Minor Changes

- 7ea20eb: `ConfigDirectorContext` has a new optional `kind` field that says what kind of entity the context represents, such as `device`, `organization` or `tenant`; leaving it out means `user`. A kind has 1 to 64 characters, using only lowercase letters, digits, `-` and `_`, and is used exactly as given. Targeting rules and segments can match on a context's kind, and percentage rollouts give contexts of other kinds their own assignments while `user` contexts keep the ones they have today. A context with an invalid kind never makes the client throw: `initialize` and `updateContext` log an error, stop using the previous context, and connect as if no context had been supplied, so flags evaluate for no context, `context` reads as none, and `contextUpdated` reports none. ConfigDirector receives a count of these calls with a sample of each invalid kind, never the context's identifier, name or traits. This applies to the `context` prop of `ConfigDirectorProvider` and to `useContext().updateContext`. The test client records such a call as an empty context in `contextUpdates`.

## 1.6.1

### Patch Changes

- 11bd406: A telemetry failure while recording a context update or while closing the client is now logged as a warning instead of surfacing as an unhandled promise rejection.
- 11bd406: When Web Workers are unavailable, the browser client now turns telemetry off and logs a single warning saying why, instead of leaving an unhandled promise rejection (`ReferenceError: Worker is not defined`) after its first successful connection. This happens in DOM test environments such as jsdom and happy-dom, where the rejection failed Vitest runs even when every test passed, and wherever constructing the worker throws. The client otherwise behaves as before: `initialize` resolves, the client becomes ready, and configs are served normally.

## 1.6.0

### Minor Changes

- 0cd0087: The client-side polling interval for `connection.mode: "polling"` now defaults to 60 seconds (previously 5 minutes) and has a minimum of 30 seconds (previously 60 seconds). A configured `pollingInterval` below the minimum is raised to the minimum and a single warning is logged when the client is created; the interval is never rejected. In `streaming` mode the interval has no effect and nothing is logged.
- eeef332: A config whose served value is an empty string now evaluates to the default value with the `value-missing` reason, for every config type and every requested type, as the other ConfigDirector SDKs already do. Previously a string, JSON, or enum config holding an empty string was served as `""` when read as a string, and other reads reported `invalid-number`, `invalid-boolean`, or `invalid-json`. An application that relied on receiving `""` should read the config with `""` as its default value.
- eeef332: `isInitializing` now means the client is trying to get its very first payload. It becomes `true` when `initialize` is called on a client that has never received a payload, stays `true` through timeouts and retries, and becomes `false` when the first payload arrives, when a fatal connection error stops the retries, or on `close`. Previously it stayed `true` forever after a fatal connection error, which kept the Vue plugin from initializing that client again, and it was also set by an `initialize` call on a client that already had a payload. `updateContext` and `resumeNetwork` never set it.
- 0cd0087: The connection `mode` (`streaming` or `polling`) and `pollingInterval` (in seconds) options of the underlying client SDK can now be set from the framework wrappers. The React, Vue, React Native and Next.js client providers accept them as `mode` and `pollingInterval` next to `url` and `timeout`. The Nuxt module reads them for the browser client from `runtimeConfig.public.configdirector.connection` (`mode`, `pollingInterval` and `timeout`), which can also be set through the `NUXT_PUBLIC_CONFIGDIRECTOR_CONNECTION_MODE`, `NUXT_PUBLIC_CONFIGDIRECTOR_CONNECTION_POLLING_INTERVAL` and `NUXT_PUBLIC_CONFIGDIRECTOR_CONNECTION_TIMEOUT` environment variables, mirroring the existing server-side `runtimeConfig.configdirector.connection` keys.
- 2e68259: `ConfigDirectorProvider` accepts a `client` prop, an existing `ConfigDirectorClient` to provide instead of building one from `sdkKey`; its props are now `ConfigDirectorProviderProps`, the union of `ConfigDirectorProviderOptions` and `ConfigDirectorProviderClientProps`, and the package exports these types along with `ConfigDirectorClient` and `ConfigDirectorContext`. A provider never disposes a client it was given, only one it built. It does not initialize a given client that is ready or initializing, updates the context only when the `context` prop is given and differs from the client's context, and reports the ready status on its first render when the client is already ready. `hooks` given with a `client` are registered on it while the provider is mounted. Every handler the provider registers is removed when it unmounts. The `context` prop is compared by deep equality, so a new object with the same contents no longer reconnects. A changed `client` prop after mount is ignored with a warning.

  Added the `@configdirector/react-web-sdk/testing` entry point with `createTestClient({ values })` and `installTestClient(testClient)`, which makes every provider mounted without a `client` prop, and every `withProvider` wrapper, use the test client's client until it is uninstalled. The entry also exports `ConfigDirectorValidationError` and `ConfigDirectorConnectionError` at runtime, and the package now ships every file under `dist` with a `typesVersions` mapping for the new subpath.

- 67cdcf6: The client now reports configs that a full update from the server no longer includes. The `configsUpdated` event has a new `removedKeys` property listing them, and `keys` still lists only the configs the update included. The `watch` callbacks of a removed config are called with their default value. Previously a removed config silently stopped being served, and its watchers kept acting on the last value they were sent. The OpenFeature providers include removed keys in the `flagsChanged` list of `PROVIDER_CONFIGURATION_CHANGED`.
- eeef332: Client telemetry now starts with the client's first connection instead of when the client is constructed. In the browser the telemetry worker is created on the first successful `initialize`, and in React Native the flush timer starts then. A client that is only constructed and never initialized, such as the discarded instance React StrictMode creates, holds no worker or timer. Evaluations recorded before the first connection are kept, up to the telemetry queue limit, and reported once telemetry starts.

### Patch Changes

- eeef332: `ConfigDirectorProvider` builds a new client when React mounts it again after it disposed its own, which React StrictMode does in development. Previously the remounted provider initialized the disposed client again, which reconnected but had lost its telemetry and the `hooks` given to the provider.

## 1.5.1

### Patch Changes

- Fixed telemetry reporter to include appName and appVersion with telemetry data to support activity graphs.

## 1.5.0

### Minor Changes

- A boolean, integer, or float config requested as a string now evaluates to the default value with the `type-mismatch` reason, instead of the value's text with `found-match`, so the mistake reaches ConfigDirector's type-mismatch alert. Reading a JSON config as a string still returns its raw document.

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
- 190156b: Fixed the provider returned by `withProvider` registering new `configsUpdated`/`clientReady` listeners on the client on every render without ever removing them, causing unbounded listener growth and redundant re-renders. Listeners are now registered once on mount and removed on unmount, and a client that is already ready when the provider mounts is reflected in the ready status immediately.
- a70b839: Fixed closing the browser client potentially hanging forever waiting for the telemetry web worker to acknowledge shutdown. Closing now times out after 6 seconds and the worker is always terminated — both after a graceful acknowledgment and on timeout — so a crashed or unresponsive worker can no longer leak or stall shutdown.
- 90baebc: Hardened the telemetry web worker integration: closing the client no longer throws in environments without a DOM `document`; and the worker ignores a duplicate initialization message instead of silently starting a second event collector, which split telemetry into separate reports and leaked the first collector's flush timer.

## 1.0.0

Initial public release.
