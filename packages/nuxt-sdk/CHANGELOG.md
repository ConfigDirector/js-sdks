# @configdirector/nuxt-sdk

## 1.17.0

### Minor Changes

- On the server, configs can now have prerequisites. A config with prerequisites runs its targeting rules only for a context that meets every one of them: each prerequisite names another config and the values it has to serve that context, or must not serve it. A context that fails a prerequisite is served the config's not-met value: server-side rendering and the Nitro server client serve it with its value ID and variation, and on the server `evaluate` and the `configEvaluated` hook report it with the new reason `prerequisite-not-met` and `isDefaultValue: false`. A prerequisite is also not met when its config is not among the configs the SDK was sent, or when checking it would evaluate a sixth config of a chain of prerequisites. A prerequisite on a renamed config is checked against the newest definition the SDK was sent for that config, under its current key or an old one. Checking a prerequisite is not an evaluation of the config it names: no `configEvaluated` hook fires for that config, and ConfigDirector counts no evaluation of it.

  When an update from the server carries a config, the Nitro server client's `watch` callbacks of every config that has it as a prerequisite, directly or through a chain, are called with the newly evaluated value, and the `configsUpdated` hook lists those configs in `keys` beside the configs the update included. The same holds when an update carries a segment that the targeting rules of a prerequisite config use, and when an update gives a prerequisite config's key to another config.

  The `EvaluationReason` type gains `prerequisite-not-met`. The browser never reports it and keeps reporting `found-match` for every value ConfigDirector evaluated for it, but code that handles every `EvaluationReason` exhaustively needs a case for it. ConfigDirector sends a config's prerequisites only to SDK versions that evaluate them. An earlier version is sent the config with no targeting rules and the not-met value as its default targeting rule value, so it serves every context the not-met value: upgrading is what makes the config's targeting rules apply to the contexts that meet its prerequisites.

## 1.16.0

### Minor Changes

- A streaming connection or a poll that ConfigDirector rejects, meaning it answers with a 4xx status other than 429 such as a 401 for an SDK key it does not accept or a 404, no longer ends the connection for the life of the client, on the server and in the browser. The client now keeps retrying on a rejection schedule whose steps are 1, 2, 4, 8, 16 and 32 minutes, then 60 minutes every time, counted by the rejections in a row, and it starts over at the first step once a connection or a poll succeeds. In polling mode the next poll after a rejected one waits the longer of the polling interval and the rejection wait, and polling returns to its interval once a poll is accepted. When a retry is accepted the client becomes ready and `clientReady` fires, so an application recovers without a restart once the cause is repaired.

  The first rejection in a row is reported as before: `initialize` returns at once with the client not ready, in the browser `isInitializing` turns `false`, an error is logged and `connectionError` fires. The error message now names the status and the next wait, for example 'Connection failed with status: 401. The client will try again in 45 seconds.', where it said the error was unrecoverable. In polling mode the message still carries ConfigDirector's answer in parentheses, no longer starts with 'Connection failed with error: ConfigDirectorConnectionError:', and the error now has its `status`. Each later rejection in a row logs one warning naming the next wait and fires no event; a rejection that follows a successful connection is reported in full again. Calling `initialize` again, and in the browser updating the context or resuming the network, tries at once, and a rejection of that attempt is reported in full and counts as the next rejection in a row.

  On the server, while it waits to retry, the client holds a timer that keeps a Node.js process running, as it already did after a network failure.

  In the browser, while streaming, a rejected `initialize` or `updateContext` takes its context on before `connectionError` fires, as a call that timed out already takes it on: `context` returns the new context, `contextUpdated` fires, the retries carry it, and `useConfigDirectorContext` shows it.

  Every wait before a new streaming connection attempt, after a rejection or after any other failure, is now a random length between half its step and the whole step, so clients that lost their connection together do not all come back together: the first reconnect after a network failure comes after 1 to 2 seconds where it came after exactly 2.

  A telemetry report that ConfigDirector rejects, meaning it answers with a 4xx status other than 413 and 429, no longer ends telemetry for the life of the client. The client now pauses telemetry for the wait of the same schedule, counted by the rejected reports in a row: it discards the telemetry it holds, collects and sends nothing during the pause, then collects again and reports at its next flush. The count starts over once a report is accepted. Evaluations and tracked events during a pause are not reported and are not counted as dropped. Each rejected report logs one warning naming the pause, for example 'A telemetry report was rejected with status 401. Telemetry is paused for 45 seconds.' A report rejected while the client is closing logs the warning without a pause. On the server, while telemetry is paused, the error for a context with an invalid kind is logged once per kind for the pause, and again after it; it was logged once for the rest of the process after telemetry ended. In the browser a report whose request fails with a `TypeError` or a `NotAllowedError`, as it does for an answer without CORS headers or a lost network, pauses telemetry the same way where it ended it, and the warning names the error in place of a status.

- The SDK now computes the ids it reports to ConfigDirector for in-code default values with SHA-384 instead of SHA-256, on the server and in the browser. In the browser it also keeps the digest of the client SDK key with the values on the device with SHA-384, so the `localStorage` key the values are kept under changes with the digest. The entry kept under the former key is neither read nor removed, so a browser that cannot connect on its first start after the upgrade serves in-code default values until it connects once. ConfigDirector resolves ids reported under either algorithm, so nothing changes in what you call or in the values served.
- A telemetry report is now bounded at 10,485,760 bytes, the most ConfigDirector accepts, the same way the server SDK bounds its reports: a report fills up with the tracked events first, then the evaluations, and the evaluations that do not fit are dropped at that flush and counted in the report's dropped counts, with one warning per report naming how many were left out. A report of this SDK holds at most 1,000 tracked events and 1,000 evaluations, so it stays well under the limit and is sent exactly as before; the bound is a safeguard shared with the server SDK.

### Patch Changes

- The SDK now sends ConfigDirector only the documented fields of a context. On your server, a telemetry report carries only the `id`, `kind`, `name` and `traits` of each context the server client captures; in the browser, the client sends only the `id`, `kind`, `name`, `traits` and `anonymous` of its context when it connects, at each poll and in each telemetry report. Until now both sent the whole object they were given, so an object with more properties passed as the context, such as your application's own user record, sent every one of them to ConfigDirector, which ignored them. Evaluation is unchanged, and so is the context the browser client keeps and returns to your code.

## 1.15.0

### Minor Changes

- 985d1e7: In the browser, a context over the context size limits is now ignored before it is sent: an `id` or a `name` longer than 256 characters, or `traits` over 64 KB once written as JSON (65,536 bytes in UTF-8). It is ignored as a context with an invalid kind is: the call completes and connects as if no context had been supplied, so flags evaluate for no context, `context` reads as none, and `contextUpdated` reports none. The SDK logs one error that names the limit, and ConfigDirector receives a count of these calls by limit, never the context's identifier, name or traits. ConfigDirector already ignores such a context when it arrives, so the values served do not change; the client now stops sending it. `useConfigDirectorContext().context` keeps showing the context as given, on the server and in the browser. The test client records such a call as an empty context in `contextUpdates`. On the server, server-side rendering and the Nitro server client still evaluate a context of any size, as before.

### Patch Changes

- 6174c65: In the browser, `useConfigDirectorStatus().readyStatus` now reads `"default"` after a context update through `useConfigDirectorContext().updateContext` that leaves the client not ready, such as one the server refused, and returns to `"ready"` when the client next becomes ready. It used to stay `"ready"`. After a context update the server refused, `useConfigDirectorContext().context` now goes back to the context the client holds, the one from before the update, so the refused context can be submitted again. It used to keep showing the refused context, and submitting it again did nothing. An accepted context update behaves as before.

## 1.14.3

### Patch Changes

- 497e79a: In polling mode, a response that arrives after a later `updateContext`, `pauseNetwork` or `close()` is now ignored, and polling always sends the latest context. Before, when the context changed before the first response arrived, for example when a user signed in during a slow start, the late response could switch the client back to the previous context: `context`, the values, `contextUpdated` and every poll used it again. After `pauseNetwork`, including when a React Native app went to the background, the late response made the client ready and it polled while paused. After `close()` or `dispose()`, it applied its values and kept polling. Now the call that was waiting for that response returns once its timeout runs out, or as soon as the client is ready again after `resumeNetwork`. In polling and streaming mode alike, an `initialize` or `updateContext` that a later call replaced no longer sets `context` or fires `contextUpdated`; it returns once the later call's values arrive, or at its own timeout. A call that was waiting for its first values when `pauseNetwork` or a later call came no longer waits forever.

## 1.14.2

### Patch Changes

- 073bbdc: On the server, a context without an `id` that skips a percentage rollout is now served by the targeting rules after it, as it is after a conditional rule it does not match. Since 1.14.0 the skipped rollout ended the evaluation and the default targeting rule value was served, even when a later rule matched the context. Server-side rendering and the Nitro server client serve the later rule's value; the reason `rollout-skipped-no-identifier` stays for a context served the default targeting rule value after a skipped rollout.

## 1.14.1

### Patch Changes

- cc89cc4: The SDK now keeps reporting telemetry after ConfigDirector refuses a report as too large. That report is discarded with a warning and the next one is still sent. Before, the refusal stopped telemetry until the server process restarted or, in the browser, until the page reloaded.

## 1.14.0

### Minor Changes

- 237c380: On the server, a context without an `id` now skips percentage rollouts. Server-side rendering and the Nitro server client serve it the default targeting rule value, and the targeting rules after the rollout are not tried. On the server, `evaluate` and the `configEvaluated` hook report it with the new reason `rollout-skipped-no-identifier` and `isDefaultValue: false`. Before, every context without an `id` was served the rollout's first share. Give an anonymous context a stable `id`, such as a session ID, to keep it in a rollout. In the browser this stays as it was: a context without an `id` keeps its place in a rollout.

  On the server, `evaluate` and the `configEvaluated` hook now carry `variation`: the `id` and `name` of the variation that was served. It is `undefined` when the config has no variations or the in-code default value is returned, and an unnamed variation has no `name`. The new `Variation` type is exported.

  The evaluation counts the server sends to ConfigDirector now say which variation was served, and which percentage rollout and share served it, so ConfigDirector can count the contexts each variation of an experiment reached.

  In the browser, `evaluate` and the `configEvaluated` hook carry `variation` too. The evaluation counts the browser sends to ConfigDirector say which variation was served, and which percentage rollout and share served it, for values kept on the device as well. The browser never reports the reason `rollout-skipped-no-identifier`, but code that handles every `EvaluationReason` exhaustively needs a case for it.

- a49fc51: On the server, the client from `useConfigDirectorServerClient()` has a new `track(eventName, context?, options?)` method that reports to ConfigDirector that something happened, such as a completed checkout, so ConfigDirector can show it on the live feed and count it for each variation of a running experiment. `options` takes a `value`, a number of any kind such as an amount of money, a count or a duration, and `details`, an object whose values are strings, numbers, booleans, or nested objects and arrays. The new `TrackOptions`, `TrackedEventDetails` and `TrackedEventDetailValue` types are exported.

  An event counts for an experiment only when it is tracked for a context with an `id`, the one the experiment's config was evaluated for. Without a context, or for a context without an `id`, the event is still reported. The `id` of a context marked `anonymous` is not sent.

  Tracked events are sent with the next telemetry batch, at most 1,000 per batch; events beyond that are not reported. An event whose name does not have 1 to 150 characters is not reported. Details with more than 20 top-level keys or larger than 1 KB as JSON, and a `value` that is not a finite number, are left out and the event is still reported. Each of these logs one warning per telemetry batch. `track` never throws, and does nothing in `offline` mode.

  In the app, the client from `useConfigDirectorClient()` has a new `track(eventName, options?)` method that reports the event for the client's current context, with the same `options`, limits and warnings. An event counts for an experiment only when that context has an `id`; before the client has a context, or for a context without an `id`, the event is still reported. During server rendering the same call reports the event through the server client for the request's context, so code that tracks while rendering reports once on the server and once more in the browser.

  The test client from `@configdirector/nuxt-sdk/testing` records the events the code under test tracked in `testClient.trackedEvents`, in call order, as `{ name, context?, value?, details? }`. An event whose name the SDK would not report is not recorded, and a value or details the SDK would leave out are missing from the record. The limit of 1,000 events per telemetry batch does not apply to the record. The new `TrackedEvent` type is exported from the testing entry point.

  In the browser, a telemetry report larger than 32 KB is now sent as an ordinary request instead of a `keepalive` one. Browsers refuse `keepalive` requests beyond 64 KB, and a refused report used to stop the SDK's reporting for the rest of the page's life. A report that large may not complete if the page closes while it is being sent.

## 1.13.2

### Patch Changes

- 53d6aa7: The server now sends the `appName` and `appVersion` set in `runtimeConfig.public.configdirector`, as the browser does. Before, a targeting rule on the app name or app version never matched during SSR, in server routes or in the server composables, even with both set. The server's connection now also reports the app name and version, so the ConfigDirector live feed shows the server under your app's name instead of `nuxt-sdk`.

## 1.13.1

### Patch Changes

- c11f5d0: In polling mode, `updateContext` now gets the values for the new context, and `resumeNetwork` makes the client ready again. Before, when no config had changed since the client's last values, `updateContext` kept serving the previous context's values, and the client stayed not ready and logged a timeout warning until a config changed. In React Native, the same happened after the app came back to the foreground or got its connection back. Each `initialize`, `updateContext` and `resumeNetwork` in polling mode now downloads the full set of values.

## 1.13.0

### Minor Changes

- 7a328c3: Added `evaluate(key, defaultValue)`, which returns the value together with the reason it was served and its value ID, the same evaluation that `configEvaluated` reports. The `ConfigEvaluation` and `EvaluationReason` types are exported.

  Added `evaluate(key, defaultValue, context)`, which returns the value together with the reason it was served and its value ID, the same evaluation that `configEvaluated` reports. The `ConfigEvaluation` and `EvaluationReason` types are exported. Evaluations now carry the value ID ConfigDirector assigned to the value served.

### Patch Changes

- f305d86: A JSON config read with an object as its in-code default value now gives the config's value only when that value is a JSON object, and one read with an array as its in-code default value only when the value is a JSON array. Before, a JSON array reached a read with an object, and a JSON object a read with an array. Such a read now gives the in-code default value with the reason `type-mismatch`, or the error code `TYPE_MISMATCH` through the OpenFeature providers. It is reported to ConfigDirector, so the dashboard shows the Config type mismatch alert for the config, as it does for other mismatches.
- 399ee39: The values the browser client keeps in `localStorage` no longer include the client SDK key, only its SHA-256 digest. Values kept by an earlier version are removed on the first page load after the upgrade, so a hydration that times out on that load renders the in-code default values instead of the last live values.

## 1.12.1

### Patch Changes

- 7dab866: The SDK now sends its instance ID with telemetry, the same ID it connects with, so ConfigDirector can tell which browser the telemetry came from.

## 1.12.0

### Minor Changes

- a8456cf: The instance ID the SDK stores in the browser's `localStorage` now lasts until the site's data is cleared, instead of being replaced six hours after it was created, so an anonymous visitor counts as one monthly active user a month. An instance ID stored by an earlier version of the SDK is kept.
- 713d598: The new `deferInitialization` option of the public runtime config (`runtimeConfig.public.configdirector.deferInitialization`, or `NUXT_PUBLIC_CONFIGDIRECTOR_DEFER_INITIALIZATION=true`) makes the browser client wait for its first context instead of connecting when the app is created. With it on, nothing connects and nothing is sent, `useConfigDirectorStatus` reports `loading` and configs return their in-code default values until the app calls `updateContext` from `useConfigDirectorContext`; that first call starts the client with the context it was given, so an app that knows its context only after startup, such as one with `ssr: false`, opens one connection carrying the context instead of a first connection with no context, whose visitor counts as a monthly active user on its own. The values kept on the device for that context are served until live values arrive, and the status becomes `ready`, or `default` when the connection timeout passes without values. A context set during server-side rendering still starts the client when the app is created, the option has no effect in `offline` mode, and an installed test client follows the same rules. It defaults to `false`, with no change to apps that leave it off.
- e80c752: The browser client keeps the last values it received from ConfigDirector in `localStorage` and serves them on the next page load of the same context until live values arrive, with the new evaluation reason `cached`, so a hydration that times out renders the last live values instead of the in-code default values. The entry lives under a key derived from the client SDK key with a size limit of 256 KB, and nothing is kept in `offline` mode. The module takes no option to turn this off yet.

## 1.11.1

### Patch Changes

- b9e1cf2: `useConfigDirectorServerClient()` and `useConfigDirectorServerHooks()` throw an `Error` with the message "The ConfigDirector Nitro plugin was not initialized" when the ConfigDirector Nitro plugin has not run. Before, `useConfigDirectorServerClient()` threw a plain string, so code that read `error.message` got `undefined`.

## 1.11.0

### Minor Changes

- 0833aa7: The server and the browser run from one offline source. `runtimeConfig.configdirector.connection.mode` accepts `offline`, a mode in which the Nitro server client never connects to ConfigDirector and sends nothing, and serves the values of a JSON file named by the new `connection.file` option (also set with `NUXT_CONFIGDIRECTOR_CONNECTION_FILE`, resolved against the server's working directory) or given inline in the new `connection.values` option, to every context, or the in-code default values when neither is given; `serverSdkKey` is not needed in that mode and is still required, with the same error as before, in every other mode. When the values cannot be loaded (a missing, unreadable or non-object file, a value such as `null`, `file` and `values` given together, or either given in `streaming` or `polling` mode) every request fails with a `ConfigDirectorInitializationError` instead of rendering in-code default values, whatever `waitForInitialization` says. When the server runs offline, the module serves `GET /_configdirector/offline-values` with every offline value decoded by config type (404 in every other mode), and the browser plugin fetches it once and runs the browser client in `offline` mode with those values unless `runtimeConfig.public.configdirector.connection` sets its own `mode` or `values`; the browser plugin is now asynchronous, so hydration waits for that response, with `useConfigDirectorStatus` reporting `loading` until it arrives and `ready` right after. The public `connection` accepts `mode: "offline"` and a new `values` option, `clientSdkKey` is not needed when the browser runs offline, and the public `connection.mode` now reads as empty instead of `streaming` when not set (the browser client still defaults to `streaming`). The module writes `runtimeConfig.public.configdirector.serverConnectionMode` on every request so the browser knows the server's mode; it is not an option. The package exports the `OfflineValues` and `OfflineValue` types.
- 7bfe4d8: Breaking: the Nitro composable that returns the server SDK client is now `useConfigDirectorServerClient()`, and `useConfigDirectorClient()` is no longer auto-imported in server code. Server routes, middleware and plugins that called `useConfigDirectorClient()` must call `useConfigDirectorServerClient()` instead, which behaves the same. The old server name was shared with the app composable `useConfigDirectorClient()`, so `nuxt typecheck` (`vue-tsc -b`) checked server routes that called it against the app composable's type and failed with "Property 'getValue' does not exist on type '{ client: ConfigDirectorClient; }'", although the routes ran correctly. The app composable `useConfigDirectorClient()`, which returns `{ client }` in components, is unchanged.

## 1.10.0

### Minor Changes

- 7ea20eb: In the browser, the client created by the Nuxt plugin evaluates targeting rules on the context's `kind`. A context with an invalid kind never makes the client throw: `initialize` and `updateContext` log an error, stop using the previous context, and connect as if no context had been supplied, so flags evaluate for no context, `context` reads as none, and `contextUpdated` reports none. ConfigDirector receives a count of these calls with a sample of each invalid kind, never the context's identifier, name or traits. `useConfigDirectorContext().context` reads as none after `updateContext` with an invalid kind, on the server and in the browser. The test client records such a call as an empty context in `contextUpdates`.
- 248d226: `ConfigDirectorContext` has a new optional `kind` field that says what kind of entity the context represents, such as `device`, `organization` or `tenant`; leaving it out means `user`. Server-side rendering and the Nitro server client evaluate targeting rules on it. A kind has 1 to 64 characters, using only lowercase letters, digits, `-` and `_`. With any other kind, server-side rendering evaluates exactly as if no context had been supplied, the SSR client's `context` reads as no context, and the server logs an error for each distinct invalid kind once per telemetry flush interval.

## 1.9.2

### Patch Changes

- 672b190: A segment change now reaches watchers. When an update from the server carries a segment, the `watch` callbacks of every config whose targeting rules use that segment are called with the newly evaluated value, and the `configsUpdated` event lists those configs in `keys` beside the configs the update included. Previously, editing a segment or one of its environment overrides changed the values served without calling any watcher, and `configsUpdated` reported no keys. The OpenFeature provider lists the same configs in the `flagsChanged` list of `PROVIDER_CONFIGURATION_CHANGED`.

## 1.9.1

### Patch Changes

- 11bd406: A telemetry failure while recording a context update or while closing the client is now logged as a warning instead of surfacing as an unhandled promise rejection.
- 11bd406: When Web Workers are unavailable, the browser client now turns telemetry off and logs a single warning saying why, instead of leaving an unhandled promise rejection (`ReferenceError: Worker is not defined`) after its first successful connection. This happens in DOM test environments such as jsdom and happy-dom, where the rejection failed Vitest runs even when every test passed, and wherever constructing the worker throws. The client otherwise behaves as before: `initialize` resolves, the client becomes ready, and configs are served normally.

## 1.9.0

### Minor Changes

- Targeting rules can now use segments. The server-side client reads the `segments` section of the server payload and evaluates segment conditions (`in` / `not in` a segment) locally, combined by AND with the rule's other conditions as every condition already is. Segments received in a full update replace the ones held, and a delta adds to them. ConfigDirector only sends rules with segment conditions to SDK versions that evaluate them, so upgrading is what makes rules that use segments apply to this application.

## 1.8.0

### Minor Changes

- 0cd0087: The client-side polling interval for `connection.mode: "polling"` now defaults to 60 seconds (previously 5 minutes) and has a minimum of 30 seconds (previously 60 seconds). A configured `pollingInterval` below the minimum is raised to the minimum and a single warning is logged when the client is created; the interval is never rejected. In `streaming` mode the interval has no effect and nothing is logged.
- eeef332: A config whose served value is an empty string now evaluates to the default value with the `value-missing` reason, for every config type and every requested type, as the other ConfigDirector SDKs already do. Previously a string, JSON, or enum config holding an empty string was served as `""` when read as a string, and other reads reported `invalid-number`, `invalid-boolean`, or `invalid-json`. An application that relied on receiving `""` should read the config with `""` as its default value.
- eeef332: `isInitializing` now means the client is trying to get its very first payload. It becomes `true` when `initialize` is called on a client that has never received a payload, stays `true` through timeouts and retries, and becomes `false` when the first payload arrives, when a fatal connection error stops the retries, or on `close`. Previously it stayed `true` forever after a fatal connection error, which kept the Vue plugin from initializing that client again, and it was also set by an `initialize` call on a client that already had a payload. `updateContext` and `resumeNetwork` never set it.
- df7f3d1: Added the `@configdirector/nuxt-sdk/testing` entry point with `createTestClient({ values })`, whose `client` is a real `ConfigDirectorClient` connected to an in-memory server that the test controls, and `installTestClient(testClient)`, which makes the ConfigDirector plugin provide that client to the Nuxt app instead of building one, for tests in the `nuxt` vitest environment of `@nuxt/test-utils` 4 (version 3 creates the app before the test file loads, so an installed client cannot reach the plugin there). While a test client is installed, the plugin does not require a `clientSdkKey` and ignores the public `configdirector` runtime config. The plugin now initializes the client only when it is neither ready nor initializing, and updates its context instead when the client is ready and the app's context differs. The entry also exports `ConfigDirectorValidationError` and `ConfigDirectorConnectionError` at runtime, and the package has a `typesVersions` mapping for the new subpath.
- 0cd0087: The connection `mode` (`streaming` or `polling`) and `pollingInterval` (in seconds) options of the underlying client SDK can now be set from the framework wrappers. The React, Vue, React Native and Next.js client providers accept them as `mode` and `pollingInterval` next to `url` and `timeout`. The Nuxt module reads them for the browser client from `runtimeConfig.public.configdirector.connection` (`mode`, `pollingInterval` and `timeout`), which can also be set through the `NUXT_PUBLIC_CONFIGDIRECTOR_CONNECTION_MODE`, `NUXT_PUBLIC_CONFIGDIRECTOR_CONNECTION_POLLING_INTERVAL` and `NUXT_PUBLIC_CONFIGDIRECTOR_CONNECTION_TIMEOUT` environment variables, mirroring the existing server-side `runtimeConfig.configdirector.connection` keys.
- 67cdcf6: The client now reports configs that a full update from the server no longer includes. The `configsUpdated` event has a new `removedKeys` property listing them, and `keys` still lists only the configs the update included. The `watch` callbacks of a removed config are called with their default value. Previously a removed config silently stopped being served, and its watchers kept acting on the last value they were sent. The OpenFeature providers include removed keys in the `flagsChanged` list of `PROVIDER_CONFIGURATION_CHANGED`.
- 0cd0087: The server-side polling interval for `connection.mode: "polling"` keeps its default of 300 seconds (5 minutes) and now has a minimum of 60 seconds. A configured `pollingInterval` below the minimum is raised to the minimum and a single warning is logged when the client is created; the interval is never rejected. In `streaming` mode the interval has no effect and nothing is logged. The `pollingInterval` option documentation, which wrongly stated a default of 60 seconds, now states the actual default and the minimum.
- eeef332: Client telemetry now starts with the client's first connection instead of when the client is constructed. In the browser the telemetry worker is created on the first successful `initialize`, and in React Native the flush timer starts then. A client that is only constructed and never initialized, such as the discarded instance React StrictMode creates, holds no worker or timer. Evaluations recorded before the first connection are kept, up to the telemetry queue limit, and reported once telemetry starts.

### Patch Changes

- 3794556: Trait pointers in targeting rules now follow RFC 6901 exactly. A pointer that does not start with `/` no longer resolves by dropping its first character, and a pointer with an escape other than `~0` or `~1` no longer resolves to a member named with the literal text; both now resolve to a missing trait. The SDKs no longer depend on `@jsonjoy.com/json-pointer`, whose packages require `tslib` without declaring it as a dependency, so the SDKs failed to load with `Cannot find module 'tslib'` in Yarn projects that did not otherwise install it.
- eeef332: The Node.js server SDK no longer keeps the event loop alive after it has stopped mattering. The timers that bound `initialize` and the streaming connection are cleared as soon as they settle, the telemetry flush timer starts with the first `initialize` instead of when the client is constructed, and the streaming heartbeat stops after a fatal connection error. `dispose()` now also ends a pending `initialize`, which resolves promptly without marking the client ready or emitting `clientReady`. The Nuxt module's `useConfigDirectorContext` clears the timer that bounds `updateContext` the same way.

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

## 1.3.0

### Minor Changes

- f7153c2: Fixed requests arriving before the server SDK client received its initial config payload (for example right after the Nuxt server starts) rendering with default values. Such requests are now held until the payload arrives, for up to the client's initialization timeout, after which they proceed with defaults as before. This can be disabled with the new `runtimeConfig.configdirector.waitForInitialization` option (or `NUXT_CONFIGDIRECTOR_WAIT_FOR_INITIALIZATION=false`). The server client's connection options are now configurable under `runtimeConfig.configdirector.connection` (`mode`, `pollingInterval`, `timeout`), including through the matching `NUXT_CONFIGDIRECTOR_CONNECTION_*` environment variables, and the Nitro app exposes the client's initialization promise as `configDirectorInitialization` for code running outside the request lifecycle.
- 4f7db37: Changed the default polling interval for `connection.mode: "polling"` from 60 seconds to 5 minutes, and enforced a minimum polling interval of 60 seconds. A configured `pollingInterval` below 60 seconds is raised to 60 seconds and a warning is logged.

## 1.2.0

### Minor Changes

- 41e6f0e: Added a `connectionError` client event and hook that fires when the connection to ConfigDirector fails with an unrecoverable error (for example a revoked SDK key), including when the failure happens after the client was already connected and serving configs. Previously such a post-connection fatal error was silent: the transport stopped reconnecting, the client kept reporting ready, and configs quietly went stale with no way to observe it. The error is now also logged at error level.

### Patch Changes

- 03c1287: Fixed closing the client before it received its first payload leaving `isReady` reporting `true` and firing a spurious `clientReady` event on the closed client. `close()` now also clears the initializing state.
- badf8ae: Fixed a config whose value is legitimately the empty string being treated as missing. `getValue` with a string default now returns `""` (reason `found-match`) instead of falling back to the default with reason `value-missing`. When an empty string cannot satisfy the requested type, the evaluation reason now reflects the actual failure (`invalid-number`, `invalid-boolean`, or `invalid-json`) rather than `value-missing`.
- bc35fe0: Fixed a server-side memory leak where every SSR render of a component using `useConfigDirectorValue` permanently registered a watch handler (capturing that request's user context) on the shared server SDK client. Watch registrations are now inert during SSR — the rendered HTML is a point-in-time snapshot and cannot receive updates — so the shared client's handler list stays bounded and no telemetry is emitted for long-gone requests when configs update.
- 48c169c: Fixed the `polling` connection mode leaving its interval timer running after an unrecoverable (4xx) response to a scheduled poll. The transport now closes itself, stopping the useless poll attempts and the repeated warning logs, and `isConnected` correctly reports `false`.
- 556a40e: Fixed the `polling` and `one-time` connection modes permanently stopping after a transient network failure. A thrown network error (device offline, DNS failure, connection reset) is now treated as retryable and polling resumes on the next interval, matching how streaming mode already behaved. Only 4xx responses and permission errors remain unrecoverable.
- 428823f: Fixed `dispose()` on the server client leaving the telemetry flush timer running, which kept the Node.js event loop alive indefinitely and prevented graceful process shutdown. Disposing the client now stops telemetry collection and flushes any pending telemetry events in the background.
- 18a02e4: Fixed numeric config value parsing in `getValue` accepting malformed values: trailing garbage (`"42abc"` returned 42), surrounding whitespace, hexadecimal notation, and multi-dot strings (`"1.2.3"` returned 1.2) are now rejected and return the provided default with the evaluation reason `invalid-number`, matching the strict parsing already used by targeting-rule evaluation. Exponent notation on integer configs now parses to its full value (`"1e3"` is 1000, previously 1). Valid values, including fractional values on integer configs (still truncated), are unaffected.
- 2dc8410: Hardened the telemetry flush loop: an unexpected error thrown during a flush no longer kills telemetry collection permanently with an unhandled promise rejection — it is logged and the next flush is scheduled as usual. A flush already in flight when the client is closed no longer re-arms the flush timer after close, and concurrent flush triggers no longer stack multiple parallel flush timers. Closing the client now always completes cleanup even if the final flush attempt fails.
- 7b57427: Fixed `getValue` returning a raw string of the wrong runtime type when the requested type and the config's declared type are incompatible (for example a boolean default against an integer config, or an object default against a string config). Such mismatches now return the provided default value with the evaluation reason `type-mismatch`. A JSON config whose parsed value does not match the requested type (including a literal `null` requested as an object) also returns the default with `type-mismatch` instead of the wrong-typed value. Enum configs requested as a boolean now parse `"true"`/`"false"` values instead of returning the raw string. String defaults continue to accept any config type as-is, and enum values that cast to a consumer-defined string or numeric enum continue to be returned unchanged.
- 30bf04f: Fixed telemetry breaking on insecure origins (plain HTTP), where the browser does not expose `crypto.subtle`. Value-id generation now degrades gracefully by omitting the value id instead of failing, so telemetry events for JSON and long config values are still reported on non-HTTPS deployments such as intranet or local test environments.
- a70b839: Fixed closing the browser client potentially hanging forever waiting for the telemetry web worker to acknowledge shutdown. Closing now times out after 6 seconds and the worker is always terminated — both after a graceful acknowledgment and on timeout — so a crashed or unresponsive worker can no longer leak or stall shutdown.
- 90baebc: Hardened the telemetry web worker integration: closing the client no longer throws in environments without a DOM `document`; and the worker ignores a duplicate initialization message instead of silently starting a second event collector, which split telemetry into separate reports and leaked the first collector's flush timer.

## 1.0.0

Initial public release.
