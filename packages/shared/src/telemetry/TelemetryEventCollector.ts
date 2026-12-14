import type { ConfigDirectorContext, ConfigDirectorLogger, ConfigDirectorMetaContext, IdentifyingSdkOptions } from "../types";
import { EventAggregator } from "./EventAggregator";
import { EventQueue } from "./EventQueue";
import { TrackedEventQueue } from "./TrackedEventQueue";
import { logBatchWarnings } from "./tracked-events";
import type { TrackedEventAdmission } from "./tracked-events";
import type {
  EventReporter,
  EventReporterPayload,
  EventSnapshotPreprocessor,
  ReportableEvent,
  ValueIdGenerator,
} from "./types";
import type { TelemetryReportOutcome } from "./telemetry-report-outcome";
import { telemetryPauseAfterARejectedReport, waitInWords } from "../transport/retry-of-a-failed-request";
import type { UrlFactory, UrlLike } from "../url";

export type TelemetryEventCollectorOptions = {
  sdkKey: string;
  sdkIdentity: IdentifyingSdkOptions;
  metaContext: ConfigDirectorMetaContext;
  logger: ConfigDirectorLogger;
  baseUrl: UrlLike;
  urlFactory: UrlFactory;
  valueIdGenerator: ValueIdGenerator;
  flushIntervalDelay?: number;
  initialFlushIntervalDelay?: number;
  evaluationQueueLimit?: number;
};

type OutcomeOfReportingHeldTelemetry = TelemetryReportOutcome | { kind: "overtaken-by-the-pause" };

type FlushOutcome =
  | OutcomeOfReportingHeldTelemetry
  | { kind: "rejected-after-close"; rejectionInWords: string }
  | { kind: "answered-after-close" };

export abstract class TelemetryEventCollector<T extends ReportableEvent> {
  protected readonly logger: ConfigDirectorLogger;
  protected abstract readonly reporter: EventReporter;
  protected readonly evaluationEventQueue: EventQueue<T>;
  protected readonly aggregator: EventAggregator = new EventAggregator();
  protected readonly trackedEventQueue = new TrackedEventQueue();
  protected flushIntervalDelay: number;
  private flushLoopTimeout: ReturnType<typeof setTimeout> | undefined;
  private readonly initialFlushIntervalDelay: number;
  private started = false;
  private closed = false;
  private pausedAfterARejectedReport = false;
  private rejectedReportsInARow = 0;
  protected abstract _context?: ConfigDirectorContext;
  protected abstract evaluationEventSnapshotPreprocessor: EventSnapshotPreprocessor<T>;

  constructor(options: TelemetryEventCollectorOptions) {
    this.logger = options.logger;
    this.evaluationEventQueue = new EventQueue(options.evaluationQueueLimit ?? 1_000);
    this.flushIntervalDelay = options.flushIntervalDelay ?? 30_000;
    this.initialFlushIntervalDelay = options.initialFlushIntervalDelay ?? 5_000;
  }

  public start() {
    if (this.started || !this.isCollecting) {
      return;
    }
    this.started = true;
    this.flushAfter(this.initialFlushIntervalDelay);
  }

  public trackedEvent(admission: TrackedEventAdmission): void {
    if (!this.isCollecting) {
      return;
    }
    logBatchWarnings(this.logger, this.trackedEventQueue.add(admission));
  }

  protected get isCollecting(): boolean {
    return !this.closed && !this.pausedAfterARejectedReport;
  }

  protected abstract takeHeldTelemetry(): Promise<EventReporterPayload>;

  protected discardHeldTelemetry() {
    this.evaluationEventQueue.clear();
    this.trackedEventQueue.clear();
  }

  protected async flushNowThenOnTheInterval() {
    if (!this.isCollecting) {
      return;
    }

    clearTimeout(this.flushLoopTimeout);
    await this.flush();
  }

  public async close() {
    this.closed = true;
    clearTimeout(this.flushLoopTimeout);
    await this.flush();
    this.discardHeldTelemetry();
  }

  public dispose() {
    this.close();
  }

  private async flush() {
    const outcome = this.outcomeOfFlushAfter(await this.outcomeOfReportingHeldTelemetry());
    switch (outcome.kind) {
      case "accepted":
        this.rejectedReportsInARow = 0;
        this.flushAfter(this.flushIntervalDelay);
        return;
      case "nothing-to-report":
      case "another-failure":
        this.flushAfter(this.flushIntervalDelay);
        return;
      case "rejected":
        this.pauseAfterARejectedReport(outcome.rejectionInWords);
        return;
      case "rejected-after-close":
        this.logger.warn(
          `[TelemetryEventCollector] A telemetry report was rejected with ${outcome.rejectionInWords}.`,
        );
        return;
      case "overtaken-by-the-pause":
      case "answered-after-close":
        return;
    }
  }

  private outcomeOfFlushAfter(outcome: OutcomeOfReportingHeldTelemetry): FlushOutcome {
    if (this.closed) {
      return outcome.kind === "rejected"
        ? { kind: "rejected-after-close", rejectionInWords: outcome.rejectionInWords }
        : { kind: "answered-after-close" };
    }
    if (this.pausedAfterARejectedReport && outcome.kind !== "rejected") {
      return { kind: "overtaken-by-the-pause" };
    }
    return outcome;
  }

  private async outcomeOfReportingHeldTelemetry(): Promise<OutcomeOfReportingHeldTelemetry> {
    try {
      const heldTelemetry = await this.takeHeldTelemetry();
      if (this.pausedAfterARejectedReport) {
        return { kind: "overtaken-by-the-pause" };
      }
      return await this.reporter.report(heldTelemetry);
    } catch (error) {
      const flushOnClose = this.closed ? " during close" : "";
      this.logger.warn(`[TelemetryEventCollector] Error flushing telemetry events${flushOnClose}: `, error);
      return { kind: "another-failure" };
    }
  }

  private pauseAfterARejectedReport(rejectionInWords: string) {
    const pause = telemetryPauseAfterARejectedReport({
      rejectedReportsInARowBefore: this.rejectedReportsInARow,
      randomFraction: Math.random(),
    });
    this.rejectedReportsInARow = pause.rejectedReportsInARow;
    this.pausedAfterARejectedReport = true;
    this.discardHeldTelemetry();
    this.logger.warn(
      `[TelemetryEventCollector] A telemetry report was rejected with ${rejectionInWords}. ` +
        `Telemetry is paused for ${waitInWords(pause.pauseMilliseconds)}.`,
    );

    clearTimeout(this.flushLoopTimeout);
    this.flushLoopTimeout = setTimeout(() => this.collectAgainAfterThePause(), pause.pauseMilliseconds);
  }

  private collectAgainAfterThePause() {
    this.pausedAfterARejectedReport = false;
    this.discardHeldTelemetry();
    this.flushAfter(this.flushIntervalDelay);
  }

  private flushAfter(delayMilliseconds: number) {
    clearTimeout(this.flushLoopTimeout);
    this.flushLoopTimeout = setTimeout(() => this.flushNowThenOnTheInterval(), delayMilliseconds);
  }
}
