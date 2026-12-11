import { type ConfigDirectorContext } from "../types";
import type { EvaluatedConfigEvent, InvalidContextEvent } from "./telemetry-events";
import type { TrackedEventEntry } from "./tracked-events";
import type { TelemetryValue } from "./utils";

export type ReportableEvent = Record<string | symbol, any>;

export type EventQueueSnapshot<T extends ReportableEvent> = {
  startTime: Date;
  endTime: Date;
  events: T[];
  droppedCount: number;
};

export type AggregatedEvent<T extends ReportableEvent> = {
  startTime: Date;
  endTime: Date;
  count: number;
  event: T;
};

export type TelemetryDiscreteEvents = {
  capturedContexts?: ConfigDirectorContext[];
  trackedEvents: TrackedEventEntry[];
};

export type TelemetryAggregatedEvents = {
  evaluatedConfig: AggregatedEvent<EvaluatedConfigEvent<TelemetryValue>>[];
  invalidContext: AggregatedEvent<InvalidContextEvent>[];
};

export type TelemetryDroppedEvents = {
  evaluatedConfig: number;
  capturedContexts?: number;
};

export type ReporterResponse = {
  success: boolean;
  fatalError: boolean;
};

export type EventReporterPayload = {
  discreteEvents: TelemetryDiscreteEvents;
  aggregatedEvents: TelemetryAggregatedEvents;
  droppedEvents: TelemetryDroppedEvents;
  context?: ConfigDirectorContext | undefined;
};

export interface EventReporter {
  report(payload: EventReporterPayload): Promise<ReporterResponse>;
}

export interface EventSnapshotPreprocessor<T extends ReportableEvent> {
  process(snapshot: EventQueueSnapshot<T>): Promise<EventQueueSnapshot<T>>;
}

export type ValueIdGenerator = (
  v: string | number | boolean | null | undefined,
) => Promise<string | undefined>;
