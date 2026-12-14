import type {
  ConfigDirectorContext,
  ConfigDirectorMetaContext,
  ConfigDirectorLogger,
  ConfigValueType,
  ConfigState,
  IdentifyingSdkOptions,
  ConnectionMode,
  ConfigEvaluation,
  TrackOptions,
} from "@shared/types";
import type { Config, Segments } from "@config-evaluator/types";
import type { NativeValue, NativeValues } from "@shared/native-values";
import type { ServerTelemetryClient } from "./telemetry/types";
export type {
  ConfigDirectorLogger,
  ConfigDirectorContext,
  ConfigDirectorMetaContext,
  ConfigState,
  ConfigValueType,
  ConfigType,
  ConnectionMode,
  EvaluationReason,
  ConfigEvaluation,
  IdentifyingSdkOptions,
  TrackOptions,
  TrackedEventDetails,
  TrackedEventDetailValue,
  Variation,
} from "@shared/types";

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
   * the values read from {@link file} or given in {@link values} to every context, or the in-code
   * default values when neither is given. No SDK key is needed.
   *
   * Defaults to `streaming`
   */
  mode?: ConnectionMode;
  /**
   * The path of a JSON file holding the values to serve in `offline` mode, resolved against the
   * process working directory. The file holds one object with a value per config key, such as
   * `{ "new-checkout": true, "max-items": 20 }`; see {@link OfflineValue} for how the config type
   * of each value is decided. A file that is missing, unreadable, not a JSON object, or holding a
   * value such as `null` makes `initialize` reject with a `ConfigDirectorInitializationError`.
   *
   * Only one of `file` and `values` can be given, and only in `offline` mode; otherwise
   * `initialize` rejects.
   */
  file?: string;
  /**
   * The values to serve in `offline` mode, keyed by config key. A value such as `null` makes
   * `initialize` reject with a `ConfigDirectorInitializationError`.
   *
   * Only one of `file` and `values` can be given, and only in `offline` mode; otherwise
   * `initialize` rejects.
   */
  values?: OfflineValues;
  /**
   * The polling interval in _seconds_ when the `mode` is set to `polling`. This option has no
   * effect in the other modes.
   *
   * Defaults to 300 seconds (5 minutes). The minimum is 60 seconds. A value below the minimum is
   * raised to the minimum and a warning is logged.
   */
  pollingInterval?: number;
  /**
   * The timeout, in milliseconds, to be used in initialization and when updating the context.
   * If streaming is enabled, the operation (initialization or context update) may still succeed
   * after it times out, because the client keeps retrying.
   * If streaming is disabled, if the operation times out, it will not be retried. This option has
   * no effect in `offline` mode.
   *
   * Defaults to 3,000 milliseconds (3 seconds)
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
   * A logger that implements {@link ConfigDirectorLogger}. It defaults to the ConfigDirector console
   * logger set to 'warn' level.
   *
   * The log level of the default logger can be adjusted by creating a default logger with the desired
   * level and providing it in this property:
   * @example
   * import { createClient, createConsoleLogger } from "@configdirector/server-sdk";
   * const client = createClient(
   *   "YOUR-SERVER-SDK-KEY",
   *   { logger: createConsoleLogger("debug") },
   * );
   */
  logger?: ConfigDirectorLogger;

  /**
   * Telemetry tunning. It is unlikely these settings need to be adjusted. However, in cases where
   * your application has a large number of evaluations per second, you can adjust these settings
   * to tune the memory footprint and frequency of telemetry requests.
   * Keep in mind that ConfigDirector relies on these telemetry events to provide insights and features
   * related to the configs being used.
   */
  telemetry?: {
    /**
     * The size limit of telemetry event queues. If the size limit is reached before the events are
     * flushed to the network, older events will be dropped.
     *
     * ConfigDirector keeps a count of dropped events. If the number of dropped events is higher than
     * 50% of the total events, ConfigDirector will issue a notification alert in the dashboard.
     *
     * A whole number between 100 and 100,000. Defaults to 5,000.
     */
    eventQueueLimit?: number;

    /**
     * How often events are flushed and sent over the network in milliseconds.
     *
     * Decrease this number if your application consistently captures a large number of events in short
     * periods of time in order to reduce memory footprint from a large event queue.
     *
     * A positive, finite number. Defaults to 30,000 milliseconds (30 seconds)
     */
    flushInterval?: number;
  };

  /**
   * Handlers for hooks/events emitted by the client. Each hook accepts either a single event handler or
   * an array of event handlers.
   *
   * @example
   * import { createClient, createConsoleLogger } from "@configdirector/server-sdk";
   * const client = createClient(
   *   "YOUR-SERVER-SDK-KEY",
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
 * The options of a client created without an SDK key: the connection mode is `offline`.
 */
export type OfflineClientOptions = ConfigDirectorClientOptions & {
  connection: ConnectionOptions & { mode: "offline" };
};

export type ClientEvents = {
  configsUpdated: { keys: string[]; removedKeys: string[] };
  clientReady: undefined;
  configEvaluated: { evaluation: ConfigEvaluation };
  connectionError: { error: Error };
};

export type ClientHooks = {
  clientReady?: HookHandler<"clientReady"> | HookHandler<"clientReady">[];
  configsUpdated?: HookHandler<"configsUpdated"> | HookHandler<"configsUpdated">[];
  configEvaluated?: HookHandler<"configEvaluated"> | HookHandler<"configEvaluated">[];
  connectionError?: HookHandler<"connectionError"> | HookHandler<"connectionError">[];
};

export type HookHandler<TEvent extends keyof ClientEvents> = (payload: ClientEvents[TEvent]) => void;

export type WatchHandler<T extends ConfigValueType> = (message: T) => void;

/**
 * The ConfigDirector SDK client object.
 *
 * Applications should create a single instance of `ConfigDirectorClient`, and call
 * {@link initialize} during application initialization.
 */
export interface ConfigDirectorClient {
  /**
   * Initializes the connection to ConfigDirector to retrieve config definitions. Until
   * initialization is successful, all flags will return their default value provided to
   * {@link watch} or {@link getValue}.
   *
   * If the connection fails or is interrupted with a transient error (network error,
   * internal server error, etc) the client will continue to attempt to connect. If ConfigDirector
   * rejects a streaming connection or a poll (a 4xx answer other than 429, like a 401 for an SDK key
   * it does not accept), an error is logged to the console or the provided logger and the client
   * keeps retrying with longer waits, from about a minute up to an hour. In polling mode the next
   * poll waits the longer of the polling interval and that wait.
   */
  initialize(): Promise<void>;

  /**
   * Returns whether or not the client is ready after calling {@link initialize}
   *
   * The definition of ready is that the connection to the server was successful, and config definitions
   * were received.
   */
  get isReady(): boolean;

  /**
   * Evaluates a config and returns its value based on the current context and targeting rules
   *
   * @returns The evaluated config value, or the `defaultValue` if the config state was unavailable
   * @param configKey The config key to evaluate
   * @param defaultValue The default value to be returned if the config state is unavailable. For
   * example, if the client cannot connect to the server due to network conditions, or if getValue
   * is called before initialization is done.
   * @param context The user's context to be used for targeting rules evaluation (optional)
   */
  getValue<T extends ConfigValueType>(configKey: string, defaultValue: T, context?: ConfigDirectorContext): T;

  /**
   * Evaluates a config as {@link getValue} does and returns the evaluation: the value, the reason it
   * was served, its value ID and its variation. Like every read, it fires `configEvaluated` and is
   * counted in telemetry.
   *
   * @returns The evaluation, whose `value` is what {@link getValue} returns
   * @param configKey The config key to evaluate
   * @param defaultValue The in-code default value, returned when no value from ConfigDirector can be served
   * @param context The user's context to be used for targeting rules evaluation (optional)
   */
  evaluate<T extends ConfigValueType>(
    configKey: string,
    defaultValue: T,
    context?: ConfigDirectorContext,
  ): ConfigEvaluation<T>;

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
   * @param context The user's context to be used for targeting rules evaluation (optional)
   */
  watch<T extends ConfigValueType>(
    configKey: string,
    defaultValue: T,
    callback: WatchHandler<T>,
    context?: ConfigDirectorContext,
  ): () => void;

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
   * Returns the evaluated {@link ConfigState} for every known config key, or only the keys
   * listed in `configKeys` when provided.
   *
   * Intended for SSR hydration — does NOT record telemetry events. Returns an empty object
   * when the client is not yet ready.
   */
  getAllConfigs(options?: {
    context?: ConfigDirectorContext;
    configKeys?: string[];
  }): Record<string, ConfigState>;

  /**
   * Reports to ConfigDirector that something happened, such as a completed checkout, so it can be
   * counted. The event is sent with the next telemetry batch. `track` never throws, and does nothing
   * in `offline` mode.
   *
   * An event counts for an experiment only when it is tracked for a context with an `id`, the one
   * the experiment's config was evaluated for. Without a context, or for a context without an
   * `id`, the event is still reported.
   *
   * @param eventName The name of the event, 1 to 150 characters. An event with any other name is
   * not reported and a warning is logged.
   * @param context The context the event happened for (optional)
   * @param options The event's {@link TrackOptions.value} and {@link TrackOptions.details} (optional)
   */
  track(eventName: string, context?: ConfigDirectorContext, options?: TrackOptions): void;

  on<T extends keyof ClientEvents>(eventName: T, handler: (args: ClientEvents[T]) => void): void;

  off<T extends keyof ClientEvents>(eventName: T, handler?: (args: ClientEvents[T]) => void): void;

  /**
   * Disposes of the client. All connections are closed, and all event and config key subscribers
   * are removed.
   *
   * Intended to be called when your application shuts down
   */
  dispose(): void;
}

export type TransportEvents = {
  configBundleReceived: ConfigBundle;
  connectionError: Error;
};

export type InternalClientOptions = {
  transport?: Transport;
  telemetry?: ServerTelemetryClient;
};

export type TransportOptions = {
  serverSdkKey: string;
  baseUrl: URL;
  metaContext: ConfigDirectorClientOptions["metadata"] & IdentifyingSdkOptions;
  logger: ConfigDirectorLogger;
  pollingInterval?: number;
};

export interface Transport {
  connect(timeout: number): Promise<this>;
  get isConnected(): boolean;
  on<TName extends keyof TransportEvents>(
    name: TName,
    handler: (payload: TransportEvents[TName]) => void,
  ): void;
  off<TName extends keyof TransportEvents>(
    name: TName,
    handler?: ((payload: TransportEvents[TName]) => void) | undefined,
  ): void;
  close(): void;
  dispose(): void;
}

export type ConfigDefinition = Config;
export type ConfigBundle = {
  configs: Record<string, ConfigDefinition>;
  segments?: Segments | undefined;
  environmentId: string;
  projectId: string;
  kind: "full" | "delta";
};
