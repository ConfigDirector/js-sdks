import type {
  ClientSession,
  ConfigDirectorContext,
  ConfigDirectorLogger,
  ConfigDirectorMetaContext,
  ConfigValueType,
} from "../types";
import type { UrlLike } from "@shared/url";
import type {
  TelemetryAggregatedEvents,
  TelemetryDiscreteEvents,
  TelemetryDroppedEvents,
} from "@shared/telemetry/types";
import type { ContextSizeLimitReason, EvaluatedConfigEvent } from "@shared/telemetry/telemetry-events";
import type { TrackedEventAdmission } from "@shared/telemetry/tracked-events";
export * from "@shared/telemetry/types";

export type EventReport = {
  clientSdkKey: string;
  instanceId: string;
  context?: ConfigDirectorContext | undefined;
  metaContext: {
    sdkName: string;
    sdkVersion: string;
    appName?: string;
    appVersion?: string;
  },
  discreteEvents: TelemetryDiscreteEvents;
  aggregatedEvents: TelemetryAggregatedEvents;
  droppedEvents: TelemetryDroppedEvents;
};

/**
 * What a live connection gives the platform to build its telemetry client with.
 */
export type LiveTelemetryClientOptions = {
  clientSdkKey: string;
  baseUrl: UrlLike;
  logger: ConfigDirectorLogger;
  metadata: ConfigDirectorMetaContext | undefined;
  clientSession: Promise<ClientSession>;
};

/**
 * Builds the telemetry client of a client that connects to ConfigDirector. An offline client never
 * calls it: it takes the discarding telemetry client instead.
 */
export type LiveTelemetryClientFactory = (options: LiveTelemetryClientOptions) => TelemetryClient;

export interface TelemetryClient {
  updateContext(value: ConfigDirectorContext | undefined): Promise<void>;

  evaluatedConfig<T extends ConfigValueType>(event: EvaluatedConfigEvent<T>): void;

  recordInvalidContextKind(kindSample: string): void;

  recordContextOverSizeLimit(reason: ContextSizeLimitReason): void;

  trackedEvent(admission: TrackedEventAdmission, context: ConfigDirectorContext | undefined): void;

  close(): Promise<void>;
}
