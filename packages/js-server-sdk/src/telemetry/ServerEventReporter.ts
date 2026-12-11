import { isDroppedEventsEmpty, isEventListEmpty } from "@shared/telemetry/utils";
import {
  TELEMETRY_REPORT_SIZE_LIMIT_BYTES,
  boundTelemetryReport,
} from "@shared/telemetry/telemetry-report-size-limit";
import type { ConfigDirectorLogger, ConfigDirectorMetaContext, IdentifyingSdkOptions } from "../types";
import type { EventReport, EventReporter, EventReporterPayload, ReporterResponse } from "./types";
import { fetchWithTimeout } from "@shared/fetchWithTimeout";
import { type UrlLike } from "@shared/url";

const REPORT_TOO_LARGE_STATUS = 413;

export type EventReporterOptions = {
  sdkKey: string;
  sdkIdentity: IdentifyingSdkOptions;
  metaContext: ConfigDirectorMetaContext;
  logger: ConfigDirectorLogger;
  baseUrl: UrlLike;
};

export class ServerEventReporter implements EventReporter {
  private readonly sdkKey: string;
  private readonly sdkIdentity: IdentifyingSdkOptions;
  private readonly metaContext: ConfigDirectorMetaContext;
  private readonly logger: ConfigDirectorLogger;
  private readonly url: URL;
  private executeRequests = true;

  constructor(options: EventReporterOptions) {
    this.sdkKey = options.sdkKey;
    this.sdkIdentity = options.sdkIdentity;
    this.logger = options.logger;
    this.metaContext = options.metaContext;
    this.url = new URL("server/telemetry/v1", options.baseUrl.toString());
  }

  public async report({
    discreteEvents,
    aggregatedEvents,
    droppedEvents,
  }: EventReporterPayload): Promise<ReporterResponse> {
    if (!this.executeRequests) {
      return { success: false, fatalError: true };
    }

    const eventReport: EventReport = {
      serverSdkKey: this.sdkKey,
      metaContext: {
        sdkName: this.sdkIdentity.sdkName,
        sdkVersion: this.sdkIdentity.sdkVersion,
        appName: this.metaContext.appName,
        appVersion: this.metaContext.appVersion,
      },
      discreteEvents,
      aggregatedEvents,
      droppedEvents,
    };
    if (this.isReportEmpty(eventReport)) {
      return { success: true, fatalError: false };
    }

    const response = await this.sendReport(eventReport);
    if (response.fatalError) {
      this.executeRequests = false;
    }
    return response;
  }

  private isReportEmpty(eventReport: EventReport) {
    return (
      isEventListEmpty(eventReport.discreteEvents) &&
      isEventListEmpty(eventReport.aggregatedEvents) &&
      isDroppedEventsEmpty(eventReport.droppedEvents)
    );
  }

  private async sendReport(eventReport: EventReport): Promise<ReporterResponse> {
    try {
      const response = await fetchWithTimeout(
        5_000,
        this.url,
        {
          method: "POST",
          body: this.boundedBodyOf(eventReport),
        },
        this.logger,
      );

      const isFatalError = this.isStatusFatal(response.status);
      if (isFatalError) {
        this.logger.warn(
          `[EventReporter] Received a fatal status response (${response.status}) from the telemetry endpoint. No more telemetry data will be sent.`,
        );
      } else if (response.status === REPORT_TOO_LARGE_STATUS) {
        this.logger.warn(
          `[EventReporter] The telemetry endpoint responded with status ${response.status}. The events in this report were discarded.`,
        );
      }
      return { success: response.ok, fatalError: isFatalError };
    } catch (error) {
      this.logger.warn(`[EventReporter] Error attempting to send telemetry data: ${error}`, { error });
      return { success: false, fatalError: false };
    }
  }

  private boundedBodyOf(eventReport: EventReport): string {
    const bounded = boundTelemetryReport(eventReport);
    switch (bounded.outcome) {
      case "whole":
        return bounded.body;
      case "entries-left-out":
        this.logger.warn(
          `[EventReporter] The telemetry report reached the telemetry report size limit of ${TELEMETRY_REPORT_SIZE_LIMIT_BYTES} bytes. ${bounded.evaluationsLeftOut} evaluations and ${bounded.capturedContextsLeftOut} captured contexts were not reported.`,
        );
        return bounded.body;
    }
  }

  private isStatusFatal(status: number | undefined): boolean {
    return !!status && status >= 400 && status < 500 && status != 429 && status != REPORT_TOO_LARGE_STATUS;
  }
}
