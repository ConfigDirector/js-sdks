import type { ConfigDirectorContext, ConfigValueType } from "../types";
import { ServerEventReporter } from "./ServerEventReporter";
import type { EvaluatedConfigEvent } from "@shared/telemetry/telemetry-events";
import type {
  EvaluatedConfig,
  EventReporter,
  EventReporterPayload,
  EventSnapshotPreprocessor,
  ServerTelemetryClient,
  ServerTelemetryEventCollectorOptions,
} from "./types";
import { TelemetryEventCollector } from "@shared/telemetry/TelemetryEventCollector";
import { LimitedMap } from "@shared/LimitedMap";
import { mapToTelemetryValue, type TelemetryValue } from "@shared/telemetry/utils";
import { EvaluatedConfigEventPreprocessor } from "@shared/telemetry/EvaluatedConfigEventPreprocessor";
import {
  InvalidContextSubmissions,
  type InvalidKindRecording,
} from "@shared/telemetry/InvalidContextSubmissions";
import { reportedContextOf } from "@shared/telemetry/reported-context";
import { firstSizeLimitPassedBy } from "@shared/context-size-limits";

const DEFAULT_CONTEXTS_LIMIT = 1_000;

export class ServerTelemetryEventCollector
  extends TelemetryEventCollector<EvaluatedConfigEvent<TelemetryValue>>
  implements ServerTelemetryClient
{
  protected override evaluationEventSnapshotPreprocessor: EventSnapshotPreprocessor<
    EvaluatedConfigEvent<TelemetryValue>
  >;
  protected readonly reporter: EventReporter;
  protected _context?: ConfigDirectorContext;
  private readonly contexts: LimitedMap<string, ConfigDirectorContext>;
  private readonly invalidContextSubmissions = new InvalidContextSubmissions();

  constructor(options: ServerTelemetryEventCollectorOptions) {
    super(options);
    this.reporter = new ServerEventReporter(options);
    this.contexts = new LimitedMap(options.contextLimit ?? DEFAULT_CONTEXTS_LIMIT);
    this.evaluationEventSnapshotPreprocessor = new EvaluatedConfigEventPreprocessor(options.valueIdGenerator);
  }

  public evaluatedConfig<T extends ConfigValueType>(payload: EvaluatedConfig<T>): void {
    if (!this.isCollecting) {
      return;
    }
    const context = payload.context ?? undefined;
    const { contextKind, contextIdentifier: contextId } = reportedContextOf(context);
    if (contextId) {
      const capturedContext = {
        id: contextId,
        kind: contextKind,
        name: context?.name,
        traits: context?.traits,
      };
      const passedSizeLimit = firstSizeLimitPassedBy(capturedContext);
      if (passedSizeLimit === undefined) {
        this.contexts.set(`${contextKind}:${contextId}`, capturedContext);
      } else {
        this.invalidContextSubmissions.recordOverSizeLimit(passedSizeLimit);
      }
    }
    const event = {
      ...payload.evaluation,
      contextId,
      contextKind,
    };

    this.evaluationEventQueue.push(this.sanitizeEvaluatedConfigEvent(event));
  }

  public recordInvalidContextKind(kindSample: string): InvalidKindRecording {
    return this.invalidContextSubmissions.recordInvalidKind(kindSample);
  }

  private sanitizeEvaluatedConfigEvent<T extends ConfigValueType>(
    event: EvaluatedConfigEvent<T>,
  ): EvaluatedConfigEvent<TelemetryValue> {
    return {
      ...event,
      defaultValue: mapToTelemetryValue({ value: event.defaultValue, type: event.type }),
      evaluatedValue: mapToTelemetryValue({
        value: event.evaluatedValue,
        valueId: event.evaluatedValueId,
        type: event.type,
      }),
    };
  }

  private snapshotContexts() {
    const contexts = Array.from(this.contexts.values());
    const droppedCount = this.contexts.droppedCount;
    this.contexts.clearAndReset();
    return { contexts, droppedCount };
  }

  protected override discardHeldTelemetry() {
    super.discardHeldTelemetry();
    this.contexts.clearAndReset();
    this.invalidContextSubmissions.clear();
  }

  protected override async takeHeldTelemetry(): Promise<EventReporterPayload> {
    const evaluationSnapshot = await this.evaluationEventSnapshotPreprocessor.process(
      this.evaluationEventQueue.takeSnapshot(),
    );
    const contextsSnapshot = this.snapshotContexts();
    return {
      context: this._context,
      discreteEvents: {
        capturedContexts: contextsSnapshot.contexts,
        trackedEvents: this.trackedEventQueue.takeBatch(),
      },
      aggregatedEvents: {
        evaluatedConfig: this.aggregator.aggregate(evaluationSnapshot),
        invalidContext: this.invalidContextSubmissions.takeSnapshot(),
      },
      droppedEvents: {
        evaluatedConfig: evaluationSnapshot.droppedCount,
        capturedContexts: contextsSnapshot.droppedCount,
      },
    };
  }
}
