import { type EventProvider } from "./Emitter";
import type { UrlFactory, UrlLike } from "@shared/url";
import type {
  ConfigDirectorContext,
  ConfigDirectorMetaContext,
  ConfigDirectorLogger,
  IdentifyingSdkOptions,
  ConfigValueType,
  ConfigState,
  ConnectionMode,
  ConfigEvaluation,
  TrackOptions,
} from "../../shared/src/types";
import type { NativeValue, NativeValues } from "@shared/native-values";
export * from "../../shared/src/types";

export type ConfigStateMap = {
  [key: string]: ConfigState;
};

export type ConfigSet = {
  environmentId: string;
  projectId: string;
  configs: ConfigStateMap;
  kind: "full" | "delta";
};

export type SdkMetaContext = IdentifyingSdkOptions & {
  userAgent?: string;
  host?: string;
};

type ConnectionRetryDelayCalculator = (attempt: number) => number;

export type InstanceIdStorage = {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
};

export type ClientSession = {
  instanceId: string;
  ephemeral?: true;
};

/**
 * A store for the values the client keeps on the device between launches. One provider instance
 * serves one client: the provider decides where the entry lives, and the SDK owns the entry's
 * format, which may change between SDK versions.
 */
export type CachingProvider = {
  /**
   * Returns the stored entry, or `null` or `undefined` when nothing is stored.
   */
  read(): string | null | undefined | Promise<string | null | undefined>;
  /**
   * Replaces the stored entry. The SDK never writes an entry larger than {@link sizeLimit}.
   */
  write(value: string): void | Promise<void>;
  /**
   * Removes the stored entry.
   */
  remove(): void | Promise<void>;
  /**
   * The largest entry, in UTF-8 bytes, the provider accepts. When the values received from
   * ConfigDirector exceed it, the SDK removes the stored entry and keeps nothing on the device.
   */
  sizeLimit(): number;
};

/**
 * Options for the values the client keeps on the device, served on the next launch of the same
 * context until live values arrive. Ignored in `offline` mode.
 */
export type CachingOptions = {
  /**
   * Whether to keep the last values received on the device. Defaults to `true`.
   */
  enabled?: boolean;
  /**
   * The store for the values. Defaults to the platform's own store: `localStorage` in the
   * browser, AsyncStorage on React Native.
   */
  provider?: CachingProvider;
};

export type Sha384HexDigest = (text: string) => Promise<string>;

export type PlatformCachingProvider = (clientSdkKeyDigest: Promise<string>) => CachingProvider | undefined;

export type InternalClientOptions = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  connectionRetryDelay?: ConnectionRetryDelayCalculator;
  urlFactory?: UrlFactory;
  transport?: Transport;
  instanceIdStorage?: InstanceIdStorage;
  sha384HexDigest?: Sha384HexDigest;
  platformCachingProvider?: PlatformCachingProvider;
};

/**
 * One value an offline client serves for a config key. The config type follows from the value: a
 * boolean, an integral number (`integer`), any other number (`float`), a string, or a plain object
 * or array (`json`).
 */
export type OfflineValue = NativeValue;

/**
 * The values an offline client serves, keyed by config key. See {@link OfflineValue} for how each
 * value's config type is decided. Every context receives the same value.
 */
export type OfflineValues = NativeValues;

/**
 * Connection options of the {@link ConfigDirectorClient}
 */
export type ConnectionOptions = {
  /**
   * The connection mode to be used, one of `streaming` (default), `polling` or `offline`.
   * If set to `streaming`, the connection will remain open and receive updates whenever
   * config state is updated on the ConfigDirector dashboard.
   * When set to `polling`, there will be an initial request to retrieve config state during
   * initialization, and additional requests on a `pollingInterval`.
   * When set to `offline`, the client never connects to ConfigDirector and sends nothing: it serves
   * the values given in {@link values} to every context, or the in-code default values when none
   * are given. No SDK key is needed.
   *
   * Defaults to `streaming`
   */
  mode?: ConnectionMode;
  /**
   * The values to serve in `offline` mode, keyed by config key. A value such as `null` makes
   * `initialize` reject with a `ConfigDirectorInitializationError`.
   *
   * Can be given only in `offline` mode; otherwise `initialize` rejects.
   */
  values?: OfflineValues;
  /**
   * The polling interval in _seconds_ when the `mode` is set to `polling`. This option has no
   * effect in the other modes.
   *
   * Defaults to 60 seconds. The minimum is 30 seconds. A value below the minimum is raised to the
   * minimum and a warning is logged.
   */
  pollingInterval?: number;
  /**
   * The timeout, in _milliseconds_, to be used in initialization and when updating the context.
   * If streaming is enabled, the operation (initialization or context update) may still succeed
   * after it times out, because the client keeps retrying.
   * If streaming is disabled, if the operation times out, it will not be retried. This option has
   * no effect in `offline` mode.
   */
  timeout?: number;
  /**
   * The base URL to the ConfigDirector SDK server. To be used only when needing to route through a
   * proxy to connect to the ConfigDirector SDK server. Please refer to the docs on how to configure
   * a proxy for the client SDK. This option has no effect in `offline` mode.
   */
  url?: string;
};

/**
 * Configuration options for the {@link ConfigDirectorClient}
 */
export type ConfigDirectorClientOptions = {
  /**
   * Application metadata that remains constant through the lifetime of the connection
   */
  metadata?: ConfigDirectorMetaContext;
  /**
   * Connection options
   */
  connection?: ConnectionOptions;
  /**
   * Options for the values the client keeps on the device between launches. The last values
   * received are kept by default and served, with the evaluation reason `cached`, on the next
   * launch of the same context until live values arrive. See {@link CachingOptions}.
   */
  caching?: CachingOptions;
  /**
   * A logger that implements {@link ConfigDirectorLogger}. It defaults to the ConfigDirector console
   * logger set to 'warn' level.
   *
   * The log level of the default logger can be adjusted by creating a default logger with the desired
   * level and providing it in this property:
   * @example
   * import { createClient, createConsoleLogger } from "@configdirector/client-sdk";
   * const client = createClient(
   *   "YOUR-SDK-KEY",
   *   { logger: createConsoleLogger("debug") },
   * );
   */
  logger?: ConfigDirectorLogger;

  /**
   * Handlers for hooks/events emitted by the client. Each hook accepts either a single event handler or
   * an array of event handlers.
   *
   * @example
   * import { createClient, createConsoleLogger } from "@configdirector/client-sdk";
   * const client = createClient(
   *   "YOUR-SDK-KEY",
   *   {
   *     hooks: {
   *       configEvaluated: (event) => { console.log(event.evaluation); }
   *     },
   *   },
   * );
   */
  hooks?: ClientHooks;
};

/**
 * The options of a client created without a client SDK key: the connection mode is `offline`.
 */
export type OfflineClientOptions = ConfigDirectorClientOptions & {
  connection: ConnectionOptions & { mode: "offline" };
};

export type ClientHooks = {
  clientReady?: HookHandler<"clientReady"> | HookHandler<"clientReady">[];
  configsUpdated?: HookHandler<"configsUpdated"> | HookHandler<"configsUpdated">[];
  contextUpdated?: HookHandler<"contextUpdated"> | HookHandler<"contextUpdated">[];
  configEvaluated?: HookHandler<"configEvaluated"> | HookHandler<"configEvaluated">[];
  connectionError?: HookHandler<"connectionError"> | HookHandler<"connectionError">[];
  cachedValuesLoaded?: HookHandler<"cachedValuesLoaded"> | HookHandler<"cachedValuesLoaded">[];
};

export type ClientConnectAction = "initialization" | "context update" | "network resume";

export type HookHandler<TEvent extends keyof ClientEvents> = (payload: ClientEvents[TEvent]) => void;

export type ClientEvents = {
  configsUpdated: { keys: string[]; removedKeys: string[] };
  clientReady: { action: ClientConnectAction };
  contextUpdated: { context: ConfigDirectorContext | undefined };
  configEvaluated: { evaluation: ConfigEvaluation };
  connectionError: { error: Error };
  cachedValuesLoaded: Record<string, never>;
};

export type WatchHandler<T extends ConfigValueType> = (message: T) => void;

/**
 * The ConfigDirector SDK client object.
 *
 * Applications should create a single instance of `ConfigDirectorClient`, and call
 * {@link initialize} during application initialization.
 *
 * After initialization, to update the user's context, so that targeting rules are evaluated
 * with the updated context, call {@link updateContext}.
 */
export interface ConfigDirectorClient extends EventProvider<ClientEvents> {
  /**
   * Initializes the connection to ConfigDirector to retrieve config evaluations. Until
   * initialization is successful, all flags will return their default value provided to
   * {@link watch} or {@link getValue}.
   *
   * If the connection fails or is interrupted with a transient error (network error,
   * internal server error, etc) the client will continue to attempt to connect. If ConfigDirector
   * rejects a streaming connection or a poll (a 4xx answer other than 429, like a 401 for an SDK key
   * it does not accept), an error is logged to the console or the provided logger and the client
   * keeps retrying with longer waits, from about a minute up to an hour. In polling mode the next
   * poll waits the longer of the polling interval and that wait.
   *
   * A context whose {@link ConfigDirectorContext.kind} is invalid is ignored as a whole: an error is
   * logged, and the client connects as if no context had been provided.
   *
   * @param context The current context to be used for evaluating targeting rules (optional).
   */
  initialize(context?: ConfigDirectorContext): Promise<void>;

  /**
   * Updates the context and re-evaluates all config and flag values based on the new context.
   *
   * A context whose {@link ConfigDirectorContext.kind} is invalid is ignored as a whole: an error is
   * logged, the previous context is no longer used, and the client connects as if no context had been
   * provided.
   *
   * @param context The current context to be used for evaluating targeting rules (required).
   */
  updateContext(context: ConfigDirectorContext): Promise<void>;

  /**
   * Returns the current context the client is configured with, or undefined if there is no context,
   * including after a context with an invalid kind was ignored.
   *
   * Note that the value returned is not updated immediately after calling {@link updateContext}. Only
   * once the underlying connection was successful, timed out or, while streaming, was rejected, the
   * current context is updated. This is because while the context update is in progress, configs are
   * still evaluated on the previous context.
   *
   */
  get context(): ConfigDirectorContext | undefined;

  /**
   * Returns whether or not the client is ready after calling {@link initialize} or {@link updateContext}
   *
   * The definition of ready is that the connection to the server was successful, and config state
   * was received.
   */
  get isReady(): boolean;

  /**
   * Whether the client is trying to get its very first payload from the server. Upon client creation,
   * it is `false`. It becomes `true` when `initialize` is called on a client that has never received a
   * payload, stays `true` through timeouts and retries, and becomes `false` when the first payload
   * arrives, when ConfigDirector rejects the connection (a 4xx answer other than 429, such as a 401
   * for an SDK key it does not accept), or on `close`. After a rejected connection or poll the
   * client keeps retrying while this stays `false`. `updateContext` and `resumeNetwork` never set
   * it, and once a payload has been received it is never `true` again.
   */
  get isInitializing(): boolean;

  /**
   * Evaluates a config and returns its value based on the current context and targeting rules
   *
   * @returns The evaluated config value, or the `defaultValue` if the config state was unavailable
   * @param configKey The config key to evaluate
   * @param defaultValue The default value to be returned if the config state is unavailable. For
   * example, if the client cannot connect to the server due to network conditions, or if getValue
   * is called before initialization is done.
   */
  getValue<T extends ConfigValueType>(configKey: string, defaultValue: T): T;

  /**
   * Evaluates a config as {@link getValue} does and returns the evaluation: the value, the reason it
   * was served, its value ID and its variation. Like every read, it fires `configEvaluated` and is
   * counted in telemetry.
   *
   * @returns The evaluation, whose `value` is what {@link getValue} returns
   * @param configKey The config key to evaluate
   * @param defaultValue The in-code default value, returned when no value from ConfigDirector can be served
   */
  evaluate<T extends ConfigValueType>(configKey: string, defaultValue: T): ConfigEvaluation<T>;

  /**
   * Watches for changes to a a config evaluation value. Whenever the config value changes, the
   * provided callback function will be called with the new value. Changes can happen due to updates
   * to the config in the ConfigDirector dashboard, or if the context is updated via {@link updateContext}.
   *
   * @returns An 'unwatch' function that can be called to remove the subscriber
   *
   * @param configKey The config key to watch
   * @param defaultValue The default value to be referenced if the config state is unavailable
   * @param callback The callback function to be called whenever the config value is updated
   */
  watch<T extends ConfigValueType>(configKey: string, defaultValue: T, callback: WatchHandler<T>): () => void;

  /**
   * Removes a particular subscriber to the given `configKey`, or all subscribers if no callback
   * is provided.
   *
   * @param configKey The config key to remove subscribers from
   * @param callback The subscriber to be removed. If not provided, all subscribers are removed for
   * the given `configKey`.
   */
  unwatch<T extends ConfigValueType>(configKey: string, callback?: WatchHandler<T>): void;

  /**
   * Removes all subscribers from all config keys
   */
  unwatchAll(): void;

  /**
   * Reports to ConfigDirector that something happened for the current context, such as a completed
   * checkout, so it can be counted. The event is sent with the next telemetry batch. `track` never
   * throws, and does nothing in `offline` mode.
   *
   * An event counts for an experiment only when the current context has an `id`, the one the
   * experiment's config was evaluated for. Before the client has a context, or for a context
   * without an `id`, the event is still reported.
   *
   * @param eventName The name of the event, 1 to 150 characters. An event with any other name is
   * not reported and a warning is logged.
   * @param options The event's {@link TrackOptions.value} and {@link TrackOptions.details} (optional)
   */
  track(eventName: string, options?: TrackOptions): void;

  /**
   * Pauses the network connection without clearing event handlers, watch handlers, or config
   * state. Intended for mobile environments where the OS may kill background connections (e.g.
   * when the app is backgrounded on iOS/Android).
   *
   * Call {@link resumeNetwork} to re-establish the connection.
   */
  pauseNetwork(): void;

  /**
   * Resumes a connection that was paused via {@link pauseNetwork}, using the last context that
   * was provided to {@link initialize} or {@link updateContext}.
   */
  resumeNetwork(): Promise<void>;

  /**
   * Disposes of the client. All connections are closed, and all event and config key subscribers
   * are removed.
   *
   * Intended to be called when your application shuts down
   */
  dispose(): void;
}

export type TransportOptions = {
  clientSdkKey: string;
  baseUrl: UrlLike;
  resolveUrl: UrlFactory;
  metaContext: ConfigDirectorClientOptions["metadata"] & SdkMetaContext;
  clientSession: Promise<ClientSession>;
  logger: ConfigDirectorLogger;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  connectionRetryDelay?: ConnectionRetryDelayCalculator;
  pollingInterval?: number;
};

export type TransportEvents = {
  configSetReceived: ConfigSet;
  connectionError: Error;
};

export interface Transport extends EventProvider<TransportEvents> {
  connect(context: ConfigDirectorContext, timeout: number, reason: ClientConnectAction): Promise<this>;
  close(): void;
  dispose(): void;
}
