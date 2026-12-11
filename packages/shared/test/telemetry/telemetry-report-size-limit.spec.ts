import { describe, expect, test } from "vitest";
import {
  TELEMETRY_REPORT_SIZE_LIMIT_BYTES,
  boundTelemetryReport,
} from "../../src/telemetry/telemetry-report-size-limit";
import type { TelemetryReportContents } from "../../src/telemetry/telemetry-report-size-limit";

const byteLengthOf = (body: string) => new TextEncoder().encode(body).byteLength;

const startTime = new Date("2026-12-11T10:00:00.000Z");
const endTime = new Date("2026-12-11T10:00:30.000Z");

const evaluationOf = (key: string, count = 1) => ({
  startTime,
  endTime,
  count,
  event: {
    key,
    type: "string" as const,
    defaultValue: { value: "あ".repeat(500) },
    requestedType: "string",
    evaluatedValue: { value: "い".repeat(500) },
    usedDefault: false,
    evaluationReason: "found-match" as const,
  },
});

const invalidContextSubmission = {
  startTime,
  endTime,
  count: 3,
  event: { reason: "invalid-context-kind" as const, kindSample: "Tenant" },
};

const trackedEvent = { name: "checkout-completed", happenedAt: "2026-12-11T10:00:05.000Z" };

const contextOf = (id: string) => ({ id, kind: "user", traits: { plan: "pro" } });

type ServerReport = TelemetryReportContents & {
  serverSdkKey: string;
  metaContext: { sdkName: string; sdkVersion: string; appName: string };
};

const serverReportOf = (
  evaluations: ReturnType<typeof evaluationOf>[],
  capturedContexts: ReturnType<typeof contextOf>[],
  appName = "",
): ServerReport => ({
  serverSdkKey: "sdk-key",
  metaContext: { sdkName: "tests", sdkVersion: "1.0.0", appName },
  discreteEvents: { capturedContexts, trackedEvents: [trackedEvent] },
  aggregatedEvents: { evaluatedConfig: evaluations, invalidContext: [invalidContextSubmission] },
  droppedEvents: { evaluatedConfig: 7, capturedContexts: 2 },
});

const evaluationsOfAbout = (bytes: number) => {
  const bytesPerEntry = byteLengthOf(JSON.stringify(evaluationOf("config-0000")));
  return Array.from({ length: Math.ceil(bytes / bytesPerEntry) }, (_, index) =>
    evaluationOf(`config-${String(index).padStart(4, "0")}`),
  );
};

const serverReportOfExactly = (bytes: number): ServerReport => {
  const contexts = [contextOf("user-a"), contextOf("user-b")];
  const evaluations = evaluationsOfAbout(9_000_000);
  const padding = bytes - byteLengthOf(JSON.stringify(serverReportOf(evaluations, contexts)));
  return serverReportOf(evaluations, contexts, "a".repeat(padding));
};

describe("boundTelemetryReport", () => {
  test("serializes a report under the limit exactly as JSON.stringify does and leaves nothing out", () => {
    const report = serverReportOf([evaluationOf("config-a", 2)], [contextOf("user-a")]);

    const bounded = boundTelemetryReport(report);

    expect(bounded).toEqual({ outcome: "whole", body: JSON.stringify(report) });
  });

  test("sends a report of exactly 10,485,760 bytes whole", () => {
    const report = serverReportOfExactly(TELEMETRY_REPORT_SIZE_LIMIT_BYTES);

    const bounded = boundTelemetryReport(report);

    expect(bounded.outcome).toBe("whole");
    expect(byteLengthOf(bounded.body)).toBe(10_485_760);
  });

  test("leaves the last captured context out of a report one byte over the limit and counts it as dropped", () => {
    const report = serverReportOfExactly(TELEMETRY_REPORT_SIZE_LIMIT_BYTES + 1);

    const bounded = boundTelemetryReport(report);

    expect(bounded).toMatchObject({ outcome: "entries-left-out", evaluationsLeftOut: 0, capturedContextsLeftOut: 1 });
    expect(byteLengthOf(bounded.body)).toBeLessThanOrEqual(10_485_760);
    const sent = JSON.parse(bounded.body) as ServerReport;
    expect(sent.discreteEvents.capturedContexts).toEqual([contextOf("user-a")]);
    expect(sent.aggregatedEvents.evaluatedConfig).toHaveLength(report.aggregatedEvents.evaluatedConfig.length);
    expect(sent.droppedEvents).toEqual({ evaluatedConfig: 7, capturedContexts: 3 });
  });

  test("keeps the tracked events, the invalid context submissions and the first evaluations, drops every captured context before any evaluation and counts an aggregated entry by the evaluations it stands for", () => {
    const evaluations = evaluationsOfAbout(12_000_000).map((entry, index) => ({ ...entry, count: index + 1 }));
    const report = serverReportOf(evaluations, [contextOf("user-a"), contextOf("user-b")]);

    const bounded = boundTelemetryReport(report);

    expect(byteLengthOf(bounded.body)).toBeLessThanOrEqual(10_485_760);
    const sent = JSON.parse(bounded.body) as ServerReport;
    const keptCount = sent.aggregatedEvents.evaluatedConfig.length;
    expect(keptCount).toBeGreaterThan(0);
    expect(keptCount).toBeLessThan(evaluations.length);
    expect(sent.aggregatedEvents.evaluatedConfig.map((entry) => entry.event["key"])).toEqual(
      evaluations.slice(0, keptCount).map((entry) => entry.event.key),
    );
    expect(sent.discreteEvents.trackedEvents).toEqual([trackedEvent]);
    expect(sent.discreteEvents.capturedContexts).toEqual([]);
    expect(sent.aggregatedEvents.invalidContext).toEqual([JSON.parse(JSON.stringify(invalidContextSubmission))]);
    const evaluationsLeftOut = evaluations.slice(keptCount).reduce((sum, entry) => sum + entry.count, 0);
    expect(bounded).toMatchObject({ outcome: "entries-left-out", evaluationsLeftOut, capturedContextsLeftOut: 2 });
    expect(sent.droppedEvents).toEqual({ evaluatedConfig: 7 + evaluationsLeftOut, capturedContexts: 4 });
    expect(sent.serverSdkKey).toBe("sdk-key");
  });

  test("fits one more evaluation when the next entry is exactly the room left", () => {
    const contexts = [contextOf("user-a")];
    const evaluations = evaluationsOfAbout(9_000_000);
    const lastEvaluation = evaluationOf("config-last");
    const withoutTheLast = serverReportOf(evaluations, [], "");
    const roomForTheLast = byteLengthOf(JSON.stringify(lastEvaluation)) + ",".length;
    const padding = TELEMETRY_REPORT_SIZE_LIMIT_BYTES - byteLengthOf(JSON.stringify(withoutTheLast)) - roomForTheLast;
    const report = serverReportOf([...evaluations, lastEvaluation], contexts, "a".repeat(padding));

    const bounded = boundTelemetryReport(report);

    expect(bounded).toMatchObject({ outcome: "entries-left-out", evaluationsLeftOut: 0, capturedContextsLeftOut: 1 });
    expect(byteLengthOf(bounded.body)).toBe(10_485_760);
    const sent = JSON.parse(bounded.body) as ServerReport;
    expect(sent.aggregatedEvents.evaluatedConfig).toHaveLength(evaluations.length + 1);
  });

  test("bounds a report without captured contexts, as a client SDK sends, and adds no captured contexts fields", () => {
    const evaluations = evaluationsOfAbout(12_000_000);
    const report = {
      clientSdkKey: "sdk-key",
      instanceId: "11111111-1111-4111-8111-111111111111",
      metaContext: { sdkName: "client-tests", sdkVersion: "1.0.0" },
      context: { id: "user-1" },
      discreteEvents: { trackedEvents: [trackedEvent] },
      aggregatedEvents: { evaluatedConfig: evaluations, invalidContext: [] },
      droppedEvents: { evaluatedConfig: 0 },
    };

    const bounded = boundTelemetryReport(report);

    expect(byteLengthOf(bounded.body)).toBeLessThanOrEqual(10_485_760);
    expect(bounded).toMatchObject({ outcome: "entries-left-out", capturedContextsLeftOut: 0 });
    const sent = JSON.parse(bounded.body) as typeof report;
    expect(Object.keys(sent)).toEqual([
      "clientSdkKey",
      "instanceId",
      "metaContext",
      "context",
      "discreteEvents",
      "aggregatedEvents",
      "droppedEvents",
    ]);
    expect(Object.keys(sent.discreteEvents)).toEqual(["trackedEvents"]);
    expect(Object.keys(sent.droppedEvents)).toEqual(["evaluatedConfig"]);
    expect(sent.droppedEvents.evaluatedConfig).toBe(evaluations.length - sent.aggregatedEvents.evaluatedConfig.length);
    expect(sent.context).toEqual({ id: "user-1" });
  });
});
