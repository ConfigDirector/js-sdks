export const ConfigTypeList = [
  "custom",
  "boolean",
  "string",
  "integer",
  "float",
  "enum",
  "url",
  "json",
] as const;
export type ConfigType = (typeof ConfigTypeList)[number];

export type ConfigEnumLikeType = { [key: string]: string | number };

export type ConfigValueType = string | number | boolean | object | ConfigEnumLikeType;

export type ConfigState = {
  id: string;
  key: string;
  type: ConfigType;
  value: string | undefined | null;
  valueId?: string | undefined | null;
  variation?: { id: string; name?: string | undefined | null } | undefined | null;
  ruleId?: string | undefined | null;
  shareId?: string | undefined | null;
};

export type IdentifyingSdkOptions = {
  sdkName: string;
  sdkVersion: string;
};

export type ConfigDirectorLoggingLevel = "debug" | "info" | "warn" | "error" | "off";

export interface ConfigDirectorLogger {
  debug(message: string, ...args: any): void;

  info(message: string, ...args: any): void;

  warn(message: string, ...args: any): void;

  error(message: string, ...args: any): void;
}

export interface ConfigDirectorLogMessageDecorator {
  decorateMessage(message: string): string;
}

/**
 * Why an evaluation returned the value it did. `found-match` returns a value from ConfigDirector,
 * and `cached` a value kept on the device while a client SDK waits for live values.
 * `rollout-skipped-no-identifier` returns the default targeting rule value: a server SDK skipped a
 * percentage rollout because the context has no `id` to place it in a share, and no rule after
 * the rollout applied. `prerequisite-not-met` returns the not-met value because the context does
 * not meet the config's prerequisites: server SDKs report it, and client SDKs report `found-match`
 * for a value ConfigDirector evaluated for them. `value-missing`
 * returns the in-code default value because the config has no value. Every other reason returns the
 * in-code default value because of an error: the config does not exist (`config-state-missing`), no
 * values have arrived yet (`client-not-ready`), or the value cannot be read as the type of the in-code
 * default value.
 */
export type EvaluationReason =
  | "found-match"
  | "rollout-skipped-no-identifier"
  | "prerequisite-not-met"
  | "config-state-missing"
  | "client-not-ready"
  | "type-mismatch"
  | "value-missing"
  | "invalid-number"
  | "invalid-json"
  | "invalid-boolean"
  | "cached";

/**
 * One of the values a config can serve, such as the control or a treatment of an experiment.
 */
export type Variation = {
  /** The ID ConfigDirector assigned to the variation, which stays the same when it is renamed. */
  id: string;
  /** The variation's name, when it has one. */
  name?: string;
};

/**
 * One evaluation of a config: the value it returned, why, and the context it was evaluated for.
 */
export type ConfigEvaluation<T extends ConfigValueType = ConfigValueType> = {
  /** The config key that was evaluated. */
  key: string;
  /** The value returned, which is the in-code default value when {@link isDefaultValue} is `true`. */
  value: T;
  /** The ID ConfigDirector assigned to the value returned, when ConfigDirector sent one with it. */
  valueId?: string;
  /**
   * The variation that was served. It is `undefined` when the config has no variations or the
   * in-code default value is returned.
   */
  variation?: Variation;
  /** Whether the evaluation returned the in-code default value. */
  isDefaultValue: boolean;
  /** Why the evaluation returned this value. */
  reason: EvaluationReason;
  /** The context the config was evaluated for, if any. */
  context?: ConfigDirectorContext;
};

/**
 * A value in the details of a tracked event: a string, a number, a boolean, or an array or object
 * of such values.
 */
export type TrackedEventDetailValue =
  | string
  | number
  | boolean
  | TrackedEventDetailValue[]
  | { [key: string]: TrackedEventDetailValue };

/**
 * Details of a tracked event, such as the plan a customer chose. Details with more than 20
 * top-level keys, or larger than 1 KB as JSON, are left out and the event is still reported.
 */
export type TrackedEventDetails = { [key: string]: TrackedEventDetailValue };

/**
 * What a tracked event carries besides its name.
 */
export type TrackOptions = {
  /**
   * A number the event measures, such as an amount of money, a count or a duration. A value that
   * is not a finite number is left out and the event is still reported.
   */
  value?: number;
  /** Details of the event. */
  details?: TrackedEventDetails;
};

/**
 * An event the code under test tracked, as a test client recorded it.
 */
export type TrackedEvent = {
  /** The name the event was tracked with. */
  name: string;
  /** The context the event was tracked for, if any. */
  context?: ConfigDirectorContext;
  /** The value the event was tracked with, when it is a finite number. */
  value?: number;
  /** The details the event was tracked with, when they are within the limits. */
  details?: TrackedEventDetails;
};

/**
 * The context to be sent to ConfigDirector: the user or other entity, such as a device or an
 * organization, that configs are evaluated for. This context will be used for targeting rules
 * evaluation.
 */
export type ConfigDirectorContext = {
  /**
   * The context's identifier. This should be a value that uniquely identifies the user or other
   * entity among contexts of the same {@link kind}.
   * In the case of anonymous users, you could generate a UUID or alternatively not provide
   * the {@link id}. In a client SDK, ConfigDirector then derives an identifier from an ID the SDK
   * stores for the app install or the website, so it stays the same until the app is uninstalled
   * or the site's data is cleared. However, keep in mind that this value is used for segmenting
   * contexts in percentage rollouts, and changes to the {@link id} could result in the context
   * being assigned to a different percentile.
   *
   * An identifier has at most 256 characters. A client SDK ignores a context with a longer one as
   * a whole: it logs an error and evaluates as if no context had been provided. A server SDK still
   * evaluates such a context, and ConfigDirector does not add it to the environment's contexts.
   */
  id?: string;

  /**
   * The kind of entity this context represents, such as `user`, `device`, `organization`,
   * `tenant` or `listing`. You can use any other kind that fits your application. A kind has 1
   * to 64 characters, using only lowercase letters (`a`-`z`), digits, `-` and `_`. It is used
   * exactly as given, without trimming or changing its case.
   *
   * A context with an invalid kind is ignored as a whole: the SDK logs an error and evaluates
   * as if no context had been provided.
   *
   * @default "user"
   */
  kind?: string;

  /**
   * The context's display name. This will be shown in the ConfigDirector dashboard and may be
   * used for targeting rules.
   *
   * A name has at most 256 characters. A client SDK ignores a context with a longer one as a
   * whole: it logs an error and evaluates as if no context had been provided. A server SDK still
   * evaluates such a context, and ConfigDirector does not add it to the environment's contexts.
   */
  name?: string;

  /**
   * Any arbitrary traits for the context. They will be shown in the ConfigDirector dashboard
   * and may be used for targeting rules.
   *
   * Traits take at most 64 KB once written as JSON. A client SDK ignores a context with larger
   * traits as a whole: it logs an error and evaluates as if no context had been provided. A server
   * SDK still evaluates such a context, and ConfigDirector does not add it to the environment's
   * contexts.
   */
  traits?: { [key: string]: unknown };

  /**
   * Whether or not to treat the context as anonymous during evaluation. When `true`, the
   * context values will be used for targeting rules evaluation but the context will not be
   * persisted and will not appear in the dashboard.
   *
   * @default false
   */
  anonymous?: boolean;
};

/**
 * Metadata about your application. It is recommended you include these values when configuring
 * a ConfigDirector client so that you can use them in targeting rules.
 */
export type ConfigDirectorMetaContext = {
  appVersion?: string;
  appName?: string;
};

export type ConnectionMode = "streaming" | "polling" | "offline";
