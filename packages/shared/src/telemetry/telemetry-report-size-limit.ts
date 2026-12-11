import type { ConfigDirectorContext } from "../types";
import { utf8ByteLength } from "../utf8-byte-length";
import type { TelemetryAggregatedEvents, TelemetryDiscreteEvents, TelemetryDroppedEvents } from "./types";

export const TELEMETRY_REPORT_SIZE_LIMIT_BYTES = 10_485_760;

export type TelemetryReportContents = {
  discreteEvents: TelemetryDiscreteEvents;
  aggregatedEvents: TelemetryAggregatedEvents;
  droppedEvents: TelemetryDroppedEvents;
};

export type BoundedTelemetryReport =
  | { outcome: "whole"; body: string }
  | {
      outcome: "entries-left-out";
      body: string;
      evaluationsLeftOut: number;
      capturedContextsLeftOut: number;
    };

type Evaluations = TelemetryAggregatedEvents["evaluatedConfig"];

type FittingPrefix = { entryCount: number; bytes: number };

type CapturedContextsPacking = {
  entries: ConfigDirectorContext[];
  droppedCountDigitsOf: (leftOut: number) => number;
  entriesHolding: (kept: ConfigDirectorContext[]) => ConfigDirectorContext[] | undefined;
  droppedCountOf: (leftOut: number) => number | undefined;
};

const ENTRY_SEPARATOR_BYTES = ",".length;

const NO_ENTRIES: FittingPrefix = { entryCount: 0, bytes: 0 };

const digitsOf = (count: number): number => String(count).length;

const totalStoodForBy = <Entry>(entries: Entry[], eventsStoodForBy: (entry: Entry) => number): number =>
  entries.reduce((sum, entry) => sum + eventsStoodForBy(entry), 0);

const evaluationsStoodForBy = (entries: Evaluations): number => totalStoodForBy(entries, (entry) => entry.count);

const noCapturedContexts: CapturedContextsPacking = {
  entries: [],
  droppedCountDigitsOf: () => 0,
  entriesHolding: () => undefined,
  droppedCountOf: () => undefined,
};

const capturedContextsOf = (
  entries: ConfigDirectorContext[],
  droppedByTheQueue: number,
): CapturedContextsPacking => ({
  entries,
  droppedCountDigitsOf: (leftOut) => digitsOf(droppedByTheQueue + leftOut),
  entriesHolding: (kept) => kept,
  droppedCountOf: (leftOut) => droppedByTheQueue + leftOut,
});

const capturedContextsPackingOf = (report: TelemetryReportContents): CapturedContextsPacking => {
  const entries = report.discreteEvents.capturedContexts;
  return entries === undefined
    ? noCapturedContexts
    : capturedContextsOf(entries, report.droppedEvents.capturedContexts ?? 0);
};

const longestPrefixFitting = <Entry>(
  entries: Entry[],
  eventsStoodForBy: (entry: Entry) => number,
  bytesAroundThePrefix: (stoodForByTheRest: number) => number,
): FittingPrefix => {
  const prefix: FittingPrefix = { ...NO_ENTRIES };
  let stoodForByTheRest = totalStoodForBy(entries, eventsStoodForBy);
  for (const entry of entries) {
    const separatorBytes = prefix.entryCount === 0 ? 0 : ENTRY_SEPARATOR_BYTES;
    const entryBytes = separatorBytes + utf8ByteLength(JSON.stringify(entry));
    const stoodForByTheRestIfKept = stoodForByTheRest - eventsStoodForBy(entry);
    const reportBytesIfKept = bytesAroundThePrefix(stoodForByTheRestIfKept) + prefix.bytes + entryBytes;
    if (reportBytesIfKept > TELEMETRY_REPORT_SIZE_LIMIT_BYTES) {
      break;
    }
    prefix.entryCount += 1;
    prefix.bytes += entryBytes;
    stoodForByTheRest = stoodForByTheRestIfKept;
  }
  return prefix;
};

const reportHolding = <Report extends TelemetryReportContents>(
  report: Report,
  evaluatedConfig: Evaluations,
  capturedContexts: ConfigDirectorContext[] | undefined,
  droppedEvents: TelemetryDroppedEvents,
): Report => ({
  ...report,
  discreteEvents: { ...report.discreteEvents, capturedContexts },
  aggregatedEvents: { ...report.aggregatedEvents, evaluatedConfig },
  droppedEvents,
});

export const boundTelemetryReport = <Report extends TelemetryReportContents>(
  report: Report,
): BoundedTelemetryReport => {
  const evaluations = report.aggregatedEvents.evaluatedConfig;
  const evaluationsDroppedByTheQueue = report.droppedEvents.evaluatedConfig;
  const capturedContexts = capturedContextsPackingOf(report);

  const reportWithoutEntries = reportHolding(report, [], capturedContexts.entriesHolding([]), {
    evaluatedConfig: evaluationsDroppedByTheQueue,
    capturedContexts: capturedContexts.droppedCountOf(0),
  });
  const bytesAroundTheCounts =
    utf8ByteLength(JSON.stringify(reportWithoutEntries)) -
    digitsOf(evaluationsDroppedByTheQueue) -
    capturedContexts.droppedCountDigitsOf(0);

  const evaluationsFitting = longestPrefixFitting(
    evaluations,
    (entry) => entry.count,
    (evaluationsLeftOut) =>
      bytesAroundTheCounts +
      digitsOf(evaluationsDroppedByTheQueue + evaluationsLeftOut) +
      capturedContexts.droppedCountDigitsOf(capturedContexts.entries.length),
  );
  const evaluationsLeftOut = evaluationsStoodForBy(evaluations.slice(evaluationsFitting.entryCount));
  const everyEvaluationFits = evaluationsLeftOut === 0;
  const capturedContextsFitting = everyEvaluationFits
    ? longestPrefixFitting(
        capturedContexts.entries,
        () => 1,
        (capturedContextsLeftOut) =>
          bytesAroundTheCounts +
          digitsOf(evaluationsDroppedByTheQueue) +
          capturedContexts.droppedCountDigitsOf(capturedContextsLeftOut) +
          evaluationsFitting.bytes,
      )
    : NO_ENTRIES;
  const capturedContextsLeftOut = capturedContexts.entries.length - capturedContextsFitting.entryCount;

  if (everyEvaluationFits && capturedContextsLeftOut === 0) {
    return { outcome: "whole", body: JSON.stringify(report) };
  }

  const boundedReport = reportHolding(
    report,
    evaluations.slice(0, evaluationsFitting.entryCount),
    capturedContexts.entriesHolding(capturedContexts.entries.slice(0, capturedContextsFitting.entryCount)),
    {
      evaluatedConfig: evaluationsDroppedByTheQueue + evaluationsLeftOut,
      capturedContexts: capturedContexts.droppedCountOf(capturedContextsLeftOut),
    },
  );
  return {
    outcome: "entries-left-out",
    body: JSON.stringify(boundedReport),
    evaluationsLeftOut,
    capturedContextsLeftOut,
  };
};
