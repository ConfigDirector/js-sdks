import type {
  TelemetryAggregatedEvents,
  TelemetryDiscreteEvents,
  TelemetryDroppedEvents,
} from "@shared/telemetry/types";
import type { ConfigDirectorContext, ConfigType, ConfigValueType, EvaluationReason } from "../types";
import type { TelemetryEventCollectorOptions } from "@shared/telemetry/TelemetryEventCollector";
import type { InvalidKindRecording } from "@shared/telemetry/InvalidContextSubmissions";
import type { TrackedEventAdmission } from "@shared/telemetry/tracked-events";
export * from "@shared/telemetry/types";

export type ServerTelemetryEventCollectorOptions = TelemetryEventCollectorOptions & {
  contextLimit?: number;
};

export type EventReport = {
  serverSdkKey: string;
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

export interface ServerTelemetryClient {
  start(): void;

  evaluatedConfig<T extends ConfigValueType>(payload: EvaluatedConfig<T>): void;

  recordInvalidContextKind(kindSample: string): InvalidKindRecording;

  trackedEvent(admission: TrackedEventAdmission, context: ConfigDirectorContext | undefined): void;

  close(): Promise<void>;
}

export type EvaluatedConfig<T extends ConfigValueType> = {
  context?: ConfigDirectorContext | undefined | null;
  evaluation: {
    key: string;
    type?: ConfigType;
    defaultValue: T;
    requestedType: string;
    evaluatedValue: T;
    evaluatedValueId?: string | null | undefined;
    usedDefault: boolean;
    evaluationReason: EvaluationReason;
    ruleId?: string | undefined;
    shareId?: string | undefined;
    variationId?: string | undefined;
  };
};
