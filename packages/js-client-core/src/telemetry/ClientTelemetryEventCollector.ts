import { type TelemetryValue } from "@shared/telemetry/utils";
import { type ClientSession, type ConfigDirectorContext } from "../types";
import { ClientEventReporter } from "./ClientEventReporter";
import type {
  ContextSizeLimitReason,
  EvaluatedConfigEvent,
  InvalidContextEvent,
} from "@shared/telemetry/telemetry-events";
import type { AggregatedEvent, EventReporterPayload, EventSnapshotPreprocessor } from "./types";
import { type EventReporter } from "./types";
import {
  TelemetryEventCollector,
  type TelemetryEventCollectorOptions,
} from "@shared/telemetry/TelemetryEventCollector";
import { EvaluatedConfigEventPreprocessor } from "@shared/telemetry/EvaluatedConfigEventPreprocessor";
import { InvalidContextSubmissions } from "@shared/telemetry/InvalidContextSubmissions";
import type { TrackedEventEntry } from "@shared/telemetry/tracked-events";

export type ClientTelemetryEventCollectorOptions = TelemetryEventCollectorOptions & {
  clientSession: Promise<ClientSession>;
};

export class ClientTelemetryEventCollector extends TelemetryEventCollector<
  EvaluatedConfigEvent<TelemetryValue>
> {
  protected override evaluationEventSnapshotPreprocessor: EventSnapshotPreprocessor<
    EvaluatedConfigEvent<TelemetryValue>
  >;
  protected readonly reporter: EventReporter;
  protected _context?: ConfigDirectorContext;
  private readonly invalidContextSubmissions = new InvalidContextSubmissions();

  constructor(options: ClientTelemetryEventCollectorOptions) {
    super(options);
    this.reporter = new ClientEventReporter(options);
    this.evaluationEventSnapshotPreprocessor = new EvaluatedConfigEventPreprocessor(options.valueIdGenerator);
  }

  public async updateContext(value: ConfigDirectorContext | undefined) {
    await this.flushNowThenOnTheInterval();
    this._context = value;
    await this.flushNowThenOnTheInterval();
  }

  public evaluatedConfig(event: EvaluatedConfigEvent<TelemetryValue>): void {
    if (!this.isCollecting) {
      return;
    }

    this.evaluationEventQueue.push(event);
  }

  public recordInvalidContextKind(kindSample: string): void {
    this.invalidContextSubmissions.recordInvalidKind(kindSample);
  }

  public recordContextOverSizeLimit(reason: ContextSizeLimitReason): void {
    this.invalidContextSubmissions.recordOverSizeLimit(reason);
  }

  public absorbInvalidContextSubmissions(entries: AggregatedEvent<InvalidContextEvent>[]): void {
    this.invalidContextSubmissions.absorb(entries);
  }

  public absorbTrackedEventEntries(entries: TrackedEventEntry[]): void {
    this.trackedEventQueue.absorb(entries);
  }

  public async forceFlush() {
    await this.flushNowThenOnTheInterval();
  }

  protected override discardHeldTelemetry() {
    super.discardHeldTelemetry();
    this.invalidContextSubmissions.clear();
  }

  protected override async takeHeldTelemetry(): Promise<EventReporterPayload> {
    const evaluationSnapshot = await this.evaluationEventSnapshotPreprocessor.process(
      this.evaluationEventQueue.takeSnapshot(),
    );
    return {
      context: this._context,
      discreteEvents: {
        trackedEvents: this.trackedEventQueue.takeBatch(),
      },
      aggregatedEvents: {
        evaluatedConfig: this.aggregator.aggregate(evaluationSnapshot),
        invalidContext: this.invalidContextSubmissions.takeSnapshot(),
      },
      droppedEvents: {
        evaluatedConfig: evaluationSnapshot.droppedCount,
      },
    };
  }
}
