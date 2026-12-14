import { isDroppedEventsEmpty, isEventListEmpty } from "@shared/telemetry/utils";
import type {
  ClientSession,
  ConfigDirectorLogger,
  ConfigDirectorMetaContext,
  IdentifyingSdkOptions,
} from "../types";
import type { EventReport, EventReporter, EventReporterPayload } from "./types";
import { fetchWithTimeout } from "@shared/fetchWithTimeout";
import type { UrlFactory, UrlLike } from "@shared/url";
import { utf8ByteLength } from "@shared/utf8-byte-length";
import {
  TELEMETRY_REPORT_SIZE_LIMIT_BYTES,
  boundTelemetryReport,
} from "@shared/telemetry/telemetry-report-size-limit";
import { sentContextOf } from "../sent-context";
import {
  REPORT_TOO_LARGE_STATUS,
  outcomeOfAnAnsweredReport,
  type TelemetryReportOutcome,
} from "@shared/telemetry/telemetry-report-outcome";

const KEEPALIVE_QUOTA_BYTES = 64 * 1_024;
const LARGEST_BODY_SENT_WITH_KEEPALIVE_BYTES = KEEPALIVE_QUOTA_BYTES / 2;

export type EventReporterOptions = {
  sdkKey: string;
  sdkIdentity: IdentifyingSdkOptions;
  metaContext: ConfigDirectorMetaContext;
  logger: ConfigDirectorLogger;
  baseUrl: UrlLike;
  urlFactory: UrlFactory;
  clientSession: Promise<ClientSession>;
};

export class ClientEventReporter implements EventReporter {
  private readonly sdkKey: string;
  private readonly sdkIdentity: IdentifyingSdkOptions;
  private readonly metaContext: ConfigDirectorMetaContext;
  private readonly logger: ConfigDirectorLogger;
  private readonly url: UrlLike;
  private readonly clientSession: Promise<ClientSession>;

  constructor(options: EventReporterOptions) {
    this.sdkKey = options.sdkKey;
    this.logger = options.logger;
    this.sdkIdentity = options.sdkIdentity;
    this.metaContext = options.metaContext;
    this.url = options.urlFactory("client/telemetry/v1", options.baseUrl);
    this.clientSession = options.clientSession;
  }

  public async report({
    context,
    discreteEvents,
    aggregatedEvents,
    droppedEvents,
  }: EventReporterPayload): Promise<TelemetryReportOutcome> {
    const { instanceId } = await this.clientSession;
    const eventReport: EventReport = {
      clientSdkKey: this.sdkKey,
      instanceId,
      metaContext: {
        sdkName: this.sdkIdentity.sdkName,
        sdkVersion: this.sdkIdentity.sdkVersion,
        appName: this.metaContext.appName,
        appVersion: this.metaContext.appVersion,
      },
      context: context ? sentContextOf(context) : undefined,
      discreteEvents,
      aggregatedEvents,
      droppedEvents,
    };
    if (this.isReportEmpty(eventReport)) {
      return { kind: "nothing-to-report" };
    }

    return this.sendReport(eventReport);
  }

  private isReportEmpty(eventReport: EventReport) {
    return (
      isEventListEmpty(eventReport.discreteEvents) &&
      isEventListEmpty(eventReport.aggregatedEvents) &&
      isDroppedEventsEmpty(eventReport.droppedEvents)
    );
  }

  private async sendReport(eventReport: EventReport): Promise<TelemetryReportOutcome> {
    try {
      const body = this.boundedBodyOf(eventReport);
      const response = await fetchWithTimeout(
        5_000,
        this.url,
        {
          method: "POST",
          body,
          keepalive: utf8ByteLength(body) <= LARGEST_BODY_SENT_WITH_KEEPALIVE_BYTES,
        },
        this.logger,
      );

      if (response.status === REPORT_TOO_LARGE_STATUS) {
        this.logger.warn(
          `[EventReporter] The telemetry endpoint responded with status ${response.status}. The events in this report were discarded.`,
        );
      }
      return outcomeOfAnAnsweredReport(response);
    } catch (error) {
      if (ClientEventReporter.isFetchErrorARejection(error)) {
        return { kind: "rejected", rejectionInWords: `error ${error}` };
      }

      this.logger.warn(`[EventReporter] Error attempting to send telemetry data: ${error}`, { error });
      return { kind: "another-failure" };
    }
  }

  private boundedBodyOf(eventReport: EventReport): string {
    const bounded = boundTelemetryReport(eventReport);
    switch (bounded.outcome) {
      case "whole":
        return bounded.body;
      case "entries-left-out":
        this.logger.warn(
          `[EventReporter] The telemetry report reached the telemetry report size limit of ${TELEMETRY_REPORT_SIZE_LIMIT_BYTES} bytes. ${bounded.evaluationsLeftOut} evaluations were not reported.`,
        );
        return bounded.body;
    }
  }

  private static isFetchErrorARejection(fetchError: unknown): boolean {
    const fetchNotAllowed = (fetchError as { name?: unknown } | undefined)?.name === "NotAllowedError";
    return fetchNotAllowed || fetchError instanceof TypeError;
  }
}
