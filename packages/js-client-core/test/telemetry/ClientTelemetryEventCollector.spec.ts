import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { MockInstance } from "vitest";
import { commands } from "vitest/browser";
import { ClientTelemetryEventCollector } from "../../src/telemetry/ClientTelemetryEventCollector";
import type { EventReport } from "../../src/telemetry/types";
import type { ClientSession } from "../../src/types";
import {
  BASE_URL,
  TELEMETRY_URL,
  createCapturingLogger,
  createStubbedLogger,
  deferred,
  sleepOnTheRealClock,
  waitOnTheRealClock,
} from "../helpers";
import { defaultUrlFactory } from "@shared/url";
import type { EvaluatedConfigEvent } from "@shared/telemetry/telemetry-events";
import type { TelemetryValue } from "@shared/telemetry/utils";

const logger = createStubbedLogger();

const createIdleCollector = (options: Record<string, unknown> = {}) =>
  new ClientTelemetryEventCollector({
    sdkKey: "sdk-key",
    sdkIdentity: {
      sdkName: "client-tests",
      sdkVersion: "1.0.1",
    },
    metaContext: {
      appName: "client-app",
      appVersion: "2.0.2",
    },
    logger,
    baseUrl: new URL(BASE_URL),
    valueIdGenerator: async () => "value-id",
    urlFactory: defaultUrlFactory,
    clientSession: Promise.resolve({ instanceId: "11111111-1111-4111-8111-111111111111" }),
    ...options,
  });

const createCollector = (options: Record<string, unknown> = {}) => {
  const collector = createIdleCollector(options);
  collector.start();
  return collector;
};

const baseEvent: EvaluatedConfigEvent<TelemetryValue> = {
  contextId: "user-id",
  key: "my-config",
  type: "string" as const,
  defaultValue: { value: "default" },
  requestedType: "string",
  evaluatedValue: { value: "hello" },
  usedDefault: false,
  evaluationReason: "found-match" as const,
};

const waitForPayloadCount = async (count: number) => {
  await vi.waitFor(
    async () => {
      const payloads = await commands.mswGetPayloads();
      if (payloads.length < count) {
        throw new Error(`Expected ${count} payloads, got ${payloads.length}`);
      }
    },
    { timeout: 2_000, interval: 50 },
  );
};

/**
 * Waits ~100 ms of real time so any in-flight network responses can settle before a
 * "no payload received" assertion. vi.waitFor polls with real timers even while fake
 * timers are active, so this is safe inside fake-timer tests.
 */
const drainNetwork = () =>
  vi
    .waitFor(
      () => {
        throw new Error();
      },
      { timeout: 100, interval: 50 },
    )
    .catch(() => {});

beforeAll(async () => {
  await commands.mswSetup();
});

afterAll(async () => {
  await commands.mswTeardown();
});

describe("ClientTelemetryEventCollector", () => {
  let collector: ClientTelemetryEventCollector;

  beforeEach(async () => {
    vi.useFakeTimers();
    await commands.mswUseHandlers({ url: TELEMETRY_URL });
  });

  afterEach(async () => {
    await collector.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("metaContext", () => {
    test("includes the app name and version in the report", async () => {
      collector = createCollector();
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      const payload = payloads[0] as EventReport;
      expect(payload.metaContext).toEqual({
        sdkName: "client-tests",
        sdkVersion: "1.0.1",
        appName: "client-app",
        appVersion: "2.0.2",
      });
    });
  });

  describe("instanceId", () => {
    test("sends the client session's instance id in the report", async () => {
      collector = createCollector({
        clientSession: Promise.resolve({ instanceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      });
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).instanceId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    });

    test("leaves the ephemeral flag out of the report when the instance id is ephemeral", async () => {
      collector = createCollector({
        clientSession: Promise.resolve({
          instanceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          ephemeral: true,
        }),
      });
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect(payloads[0]).toMatchObject({ instanceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
      expect(payloads[0]).not.toHaveProperty("ephemeral");
    });

    test("waits for the client session before sending a report that is due earlier", async () => {
      const clientSession = deferred<ClientSession>();
      collector = createCollector({ clientSession: clientSession.promise });
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await drainNetwork();
      expect(await commands.mswGetPayloads()).toHaveLength(0);

      clientSession.resolve({ instanceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).instanceId).toBe("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    });
  });

  describe("evaluatedConfig", () => {
    test("sends queued events via fetch on flush", async () => {
      collector = createCollector();
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(1);
      const payload = payloads[0] as EventReport;
      expect(payload.clientSdkKey).toBe("sdk-key");
      expect(payload.metaContext.sdkName).toBe("client-tests");
      expect(payload.metaContext.sdkVersion).toBe("1.0.1");
      expect(payload.aggregatedEvents["evaluatedConfig"]).toHaveLength(1);
      expect(payload.aggregatedEvents["evaluatedConfig"][0]).toMatchObject({
        count: 1,
        event: expect.objectContaining({
          contextId: "user-id",
          key: "my-config",
          type: "string",
          evaluatedValue: { value: "hello" },
          evaluationReason: "found-match",
        }),
      });
    });

    test("does not send a request when there are no events", async () => {
      collector = createCollector();
      await vi.advanceTimersByTimeAsync(5_000);
      await drainNetwork();
      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(0);
    });

    test("aggregates duplicate events into a single entry with a count", async () => {
      collector = createCollector();
      collector.evaluatedConfig(baseEvent);
      collector.evaluatedConfig(baseEvent);
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect(payloads[0] as EventReport).toMatchObject({
        aggregatedEvents: { evaluatedConfig: [{ count: 3 }] },
      });
    });

    test("sends distinct events as separate aggregated entries", async () => {
      collector = createCollector();
      collector.evaluatedConfig({ ...baseEvent, key: "config-a", evaluatedValue: { value: "foo" } });
      collector.evaluatedConfig({ ...baseEvent, key: "config-b", evaluatedValue: { value: "bar" } });

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).aggregatedEvents["evaluatedConfig"]).toHaveLength(2);
    });
  });

  describe("keepalive", () => {
    let fetchSpy: MockInstance<typeof fetch>;

    beforeEach(() => {
      fetchSpy = vi.spyOn(globalThis, "fetch");
    });

    afterEach(() => {
      fetchSpy.mockRestore();
    });

    const admittedEventWithANoteOf = (characters: number) => ({
      outcome: "admitted" as const,
      entry: {
        name: "checkout-completed",
        details: { note: "a".repeat(characters) },
        happenedAt: "2026-11-05T10:00:05.000Z",
      },
      warnings: [],
    });

    const keepaliveOfTheReportsSent = () =>
      fetchSpy.mock.calls.map(([, init]) => (init as RequestInit).keepalive);

    test("sends a report just under 32 KiB with keepalive, so it survives the page closing", async () => {
      collector = createCollector();
      collector.trackedEvent(admittedEventWithANoteOf(31_000));

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      expect(keepaliveOfTheReportsSent()).toEqual([true]);
    });

    test("sends a report just over 32 KiB without keepalive, which browsers refuse beyond 64 KiB in flight", async () => {
      collector = createCollector();
      collector.trackedEvent(admittedEventWithANoteOf(33_000));

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      expect(keepaliveOfTheReportsSent()).toEqual([false]);
    });
  });

  describe("telemetry report size limit", () => {
    let fetchSpy: MockInstance<typeof fetch>;

    beforeEach(() => {
      fetchSpy = vi.spyOn(globalThis, "fetch");
    });

    afterEach(() => {
      fetchSpy.mockRestore();
    });

    const largestValue = "あ".repeat(500);
    const largestDetails = { note: "d".repeat(1_024 - '{"note":""}'.length) };

    const largestEvaluationOf = (index: number): EvaluatedConfigEvent<TelemetryValue> => ({
      ...baseEvent,
      key: `config-${index}`,
      defaultValue: { value: largestValue },
      evaluatedValue: { value: largestValue },
    });

    const largestTrackedEventOf = (index: number) => ({
      outcome: "admitted" as const,
      entry: {
        name: `checkout-${index}`,
        details: largestDetails,
        happenedAt: "2026-12-11T10:00:05.000Z",
      },
      warnings: [],
    });

    const bodiesOfTheReportsSent = () => fetchSpy.mock.calls.map(([, init]) => (init as RequestInit).body as string);

    const untilARequestIsReceived = () =>
      vi.waitFor(
        async () => {
          if (!(await commands.mswWasRequestReceived())) throw new Error("Request not yet received");
        },
        { timeout: 10_000 },
      );

    test("sends a body of at most 10,485,760 bytes when the queue is full of the largest entries at event queue limit 100,000, keeping every tracked event and counting what was left out", async () => {
      const capturingLogger = createCapturingLogger();
      collector = createCollector({ logger: capturingLogger, evaluationQueueLimit: 100_000 });
      for (let index = 0; index < 1_000; index++) {
        collector.trackedEvent(largestTrackedEventOf(index));
      }
      for (let index = 0; index < 100_000; index++) {
        collector.evaluatedConfig(largestEvaluationOf(index));
      }

      await vi.advanceTimersByTimeAsync(5_000);
      await untilARequestIsReceived();

      const bodies = bodiesOfTheReportsSent();
      expect(bodies).toHaveLength(1);
      const body = bodies.join("");
      const bodyBytes = new TextEncoder().encode(body).byteLength;
      expect(bodyBytes).toBeLessThanOrEqual(10_485_760);
      expect(bodyBytes).toBeGreaterThan(10_000_000);
      const payload = JSON.parse(body) as EventReport;
      expect(payload.discreteEvents.trackedEvents).toHaveLength(1_000);
      expect(payload.discreteEvents.trackedEvents[999]?.details).toEqual(largestDetails);
      const evaluationsSent = payload.aggregatedEvents.evaluatedConfig.length;
      expect(evaluationsSent).toBeGreaterThan(0);
      expect(payload.aggregatedEvents.evaluatedConfig[evaluationsSent - 1]?.event.key).toBe(
        `config-${evaluationsSent - 1}`,
      );
      expect(payload.droppedEvents).toEqual({ evaluatedConfig: 100_000 - evaluationsSent });
      expect(capturingLogger.warn.mock.calls).toEqual([
        [
          `[EventReporter] The telemetry report reached the telemetry report size limit of 10485760 bytes. ${100_000 - evaluationsSent} evaluations were not reported.`,
        ],
      ]);
    });
  });

  describe("context", () => {
    test("includes the context in the payload after updateContext", async () => {
      collector = createCollector();
      await collector.updateContext({ id: "user-123", name: "Alice", traits: { plan: "pro" } });
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).context).toEqual({
        id: "user-123",
        name: "Alice",
        traits: { plan: "pro" },
      });
    });

    test("includes the context kind in the payload after updateContext", async () => {
      collector = createCollector();
      await collector.updateContext({ id: "42", kind: "device" });
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).context).toEqual({ id: "42", kind: "device" });
    });

    test("includes only the id, kind, name, traits and anonymous of a context that carries other properties", async () => {
      collector = createCollector();
      const customer = {
        id: "customer-1",
        kind: "customer",
        name: "Ada",
        traits: { plan: "pro" },
        anonymous: false,
        email: "ada@example.com",
      };
      await collector.updateContext(customer);
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).context).toEqual({
        id: "customer-1",
        kind: "customer",
        name: "Ada",
        traits: { plan: "pro" },
        anonymous: false,
      });
    });

    test("sends no context when context has not been set", async () => {
      collector = createCollector();
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).context).toBeUndefined();
    });

    test("flushes events queued before updateContext with the old context", async () => {
      collector = createCollector();
      collector.evaluatedConfig({ ...baseEvent, key: "pre-update-config" });

      await collector.updateContext({ id: "user-456" });
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(1);
      expect((payloads[0] as EventReport).context).toBeUndefined();
      expect((payloads[0] as EventReport).aggregatedEvents["evaluatedConfig"][0].event["key"]).toBe(
        "pre-update-config",
      );
    });

    test("flushes post-updateContext events with the new context", async () => {
      collector = createCollector();
      collector.evaluatedConfig({ ...baseEvent, key: "pre-update-config" });

      await collector.updateContext({ id: "user-456" });
      collector.evaluatedConfig({ ...baseEvent, key: "post-update-config" });

      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(2);

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(2);
      expect((payloads[1] as EventReport).context).toEqual({ id: "user-456" });
      expect((payloads[1] as EventReport).aggregatedEvents["evaluatedConfig"][0].event["key"]).toBe(
        "post-update-config",
      );
    });

    test("resets the flush schedule after updateContext", async () => {
      collector = createCollector({ flushIntervalDelay: 10_000, initialFlushIntervalDelay: 5_000 });

      // Advance partway through the initial flush window, then update context
      await vi.advanceTimersByTimeAsync(3_000);
      await collector.updateContext({ id: "user-789" });

      // The original 5s timer was cancelled; the new interval is 10s
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(9_999);
      const payloadsBeforeFlush = await commands.mswGetPayloads();
      expect(payloadsBeforeFlush).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(1);
    });
  });

  describe("recordInvalidContextKind", () => {
    const invalidContextEntries = async (payloadIndex = 0) => {
      const payloads = await commands.mswGetPayloads();
      return (payloads[payloadIndex] as EventReport).aggregatedEvents["invalidContext"];
    };

    test("reports invalid context submissions counted by kind sample", async () => {
      vi.setSystemTime(new Date("2026-10-14T10:00:00.000Z"));
      collector = createCollector();
      collector.recordInvalidContextKind("Tenant");
      await vi.advanceTimersByTimeAsync(1_000);
      collector.recordInvalidContextKind("Tenant");
      collector.recordInvalidContextKind("Device");

      await vi.advanceTimersByTimeAsync(4_000);
      await waitForPayloadCount(1);

      expect(await invalidContextEntries()).toEqual([
        {
          startTime: "2026-10-14T10:00:00.000Z",
          endTime: "2026-10-14T10:00:05.000Z",
          count: 2,
          event: { reason: "invalid-context-kind", kindSample: "Tenant" },
        },
        {
          startTime: "2026-10-14T10:00:00.000Z",
          endTime: "2026-10-14T10:00:05.000Z",
          count: 1,
          event: { reason: "invalid-context-kind", kindSample: "Device" },
        },
      ]);
    });

    test("counts submissions beyond 20 distinct kind samples in one entry without a sample", async () => {
      collector = createCollector();
      for (let index = 1; index <= 20; index++) {
        collector.recordInvalidContextKind(`Kind-${index}`);
      }
      collector.recordInvalidContextKind("Kind-21");
      collector.recordInvalidContextKind("Kind-22");
      collector.recordInvalidContextKind("Kind-21");

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const entries = await invalidContextEntries();
      expect(entries).toHaveLength(21);
      expect(entries[19]).toMatchObject({ count: 1, event: { reason: "invalid-context-kind", kindSample: "Kind-20" } });
      expect(entries[20]).toMatchObject({ count: 3, event: { reason: "invalid-context-kind" } });
      expect(entries[20].event).not.toHaveProperty("kindSample");
    });

    test("sends a report holding only invalid context submissions", async () => {
      collector = createCollector();
      collector.recordInvalidContextKind("Tenant");

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect(payloads).toHaveLength(1);
      expect((payloads[0] as EventReport).aggregatedEvents).toEqual({
        evaluatedConfig: [],
        invalidContext: [
          {
            startTime: expect.any(String),
            endTime: expect.any(String),
            count: 1,
            event: { reason: "invalid-context-kind", kindSample: "Tenant" },
          },
        ],
      });
    });

    test("clears invalid context submissions after a flush so they are not resent", async () => {
      collector = createCollector({ flushIntervalDelay: 10_000, initialFlushIntervalDelay: 5_000 });
      collector.recordInvalidContextKind("Tenant");
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(10_000);
      await waitForPayloadCount(2);

      expect(await invalidContextEntries(1)).toEqual([]);
    });
  });

  describe("recordContextOverSizeLimit", () => {
    test("reports contexts over a size limit counted by reason, without a kind sample", async () => {
      vi.setSystemTime(new Date("2026-11-25T10:00:00.000Z"));
      collector = createCollector();
      collector.recordContextOverSizeLimit("identifier-too-long");
      await vi.advanceTimersByTimeAsync(1_000);
      collector.recordContextOverSizeLimit("traits-too-large");
      collector.recordContextOverSizeLimit("identifier-too-long");

      await vi.advanceTimersByTimeAsync(4_000);
      await waitForPayloadCount(1);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).aggregatedEvents["invalidContext"]).toEqual([
        {
          startTime: "2026-11-25T10:00:00.000Z",
          endTime: "2026-11-25T10:00:05.000Z",
          count: 2,
          event: { reason: "identifier-too-long" },
        },
        {
          startTime: "2026-11-25T10:00:00.000Z",
          endTime: "2026-11-25T10:00:05.000Z",
          count: 1,
          event: { reason: "traits-too-large" },
        },
      ]);
    });

    test("clears contexts over a size limit after a flush so they are not resent", async () => {
      collector = createCollector({ flushIntervalDelay: 10_000, initialFlushIntervalDelay: 5_000 });
      collector.recordContextOverSizeLimit("identifier-too-long");
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(10_000);
      await waitForPayloadCount(2);

      const payloads = await commands.mswGetPayloads();
      expect((payloads[1] as EventReport).aggregatedEvents["invalidContext"]).toEqual([]);
    });
  });

  describe("absorbInvalidContextSubmissions", () => {
    const heldEntry = (kindSample: string | undefined, count: number, startTime: string) => ({
      startTime: new Date(startTime),
      endTime: new Date(startTime),
      count,
      event: { reason: "invalid-context-kind" as const, kindSample },
    });

    test("adds held submissions to the recorded ones and keeps the earliest start time", async () => {
      vi.setSystemTime(new Date("2026-10-14T10:00:00.000Z"));
      collector = createCollector();
      collector.recordInvalidContextKind("Tenant");

      collector.absorbInvalidContextSubmissions([
        heldEntry("Tenant", 2, "2026-10-14T09:59:00.000Z"),
        heldEntry("Device", 1, "2026-10-14T09:59:30.000Z"),
      ]);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);
      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).aggregatedEvents["invalidContext"]).toEqual([
        {
          startTime: "2026-10-14T09:59:00.000Z",
          endTime: "2026-10-14T10:00:05.000Z",
          count: 3,
          event: { reason: "invalid-context-kind", kindSample: "Tenant" },
        },
        {
          startTime: "2026-10-14T09:59:00.000Z",
          endTime: "2026-10-14T10:00:05.000Z",
          count: 1,
          event: { reason: "invalid-context-kind", kindSample: "Device" },
        },
      ]);
    });

    test("counts a held entry without a sample, and held samples beyond the limit, in the entry without a sample", async () => {
      collector = createCollector();
      for (let index = 1; index <= 20; index++) {
        collector.recordInvalidContextKind(`Kind-${index}`);
      }

      collector.absorbInvalidContextSubmissions([
        heldEntry("Kind-21", 2, "2026-10-14T09:59:00.000Z"),
        heldEntry(undefined, 5, "2026-10-14T09:59:00.000Z"),
      ]);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);
      const payloads = await commands.mswGetPayloads();
      const entries = (payloads[0] as EventReport).aggregatedEvents["invalidContext"];
      expect(entries).toHaveLength(21);
      expect(entries[20]).toMatchObject({ count: 7, event: { reason: "invalid-context-kind" } });
      expect(entries[20].event).not.toHaveProperty("kindSample");
    });

    test("adds held submissions over a size limit to the recorded ones by reason", async () => {
      vi.setSystemTime(new Date("2026-11-25T10:00:00.000Z"));
      collector = createCollector();
      collector.recordContextOverSizeLimit("name-too-long");

      collector.absorbInvalidContextSubmissions([
        {
          startTime: new Date("2026-11-25T09:59:00.000Z"),
          endTime: new Date("2026-11-25T09:59:00.000Z"),
          count: 2,
          event: { reason: "name-too-long" },
        },
        {
          startTime: new Date("2026-11-25T09:59:30.000Z"),
          endTime: new Date("2026-11-25T09:59:30.000Z"),
          count: 1,
          event: { reason: "traits-too-large" },
        },
      ]);

      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);
      const payloads = await commands.mswGetPayloads();
      expect((payloads[0] as EventReport).aggregatedEvents["invalidContext"]).toEqual([
        {
          startTime: "2026-11-25T09:59:00.000Z",
          endTime: "2026-11-25T10:00:05.000Z",
          count: 3,
          event: { reason: "name-too-long" },
        },
        {
          startTime: "2026-11-25T09:59:00.000Z",
          endTime: "2026-11-25T10:00:05.000Z",
          count: 1,
          event: { reason: "traits-too-large" },
        },
      ]);
    });
  });

  describe("flush interval", () => {
    test("schedules no flush until it is started", () => {
      collector = createIdleCollector();

      expect(vi.getTimerCount()).toBe(0);

      collector.start();

      expect(vi.getTimerCount()).toBe(1);
    });

    test("re-schedules flushing after each interval", async () => {
      collector = createCollector({ flushIntervalDelay: 10_000, initialFlushIntervalDelay: 5_000 });

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForPayloadCount(1);
      expect(await commands.mswGetPayloads()).toHaveLength(1);

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(10_000);
      await waitForPayloadCount(2);
      expect(await commands.mswGetPayloads()).toHaveLength(2);
    });
  });

  describe("a rejected report", () => {
    const RANDOM_FRACTION_OF_THE_SHORTEST_PAUSE = 0;
    const INITIAL_FLUSH_DELAY = 5_000;
    const FLUSH_INTERVAL = 10_000;
    const SHORTEST_FIRST_PAUSE = 30_000;
    const ONE_SECOND_INTO_THE_PAUSE = 1_000;
    const PAUSE_WARNING_OF_A_401 =
      "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 30 seconds.";
    let capturingLogger: ReturnType<typeof createCapturingLogger>;

    const createCollectorFlushingEveryTenSeconds = () =>
      createCollector({
        logger: capturingLogger,
        initialFlushIntervalDelay: INITIAL_FLUSH_DELAY,
        flushIntervalDelay: FLUSH_INTERVAL,
      });

    const evaluationOf = (key: string) => ({ ...baseEvent, key });

    const trackedEventNamed = (name: string) => ({
      outcome: "admitted" as const,
      entry: { name, details: {}, happenedAt: "2026-12-14T10:00:05.000Z" },
      warnings: [],
    });

    const pauseAfterARejectedFirstReport = async () => {
      await commands.mswUseHandlers({ url: TELEMETRY_URL, status: 401 });
      collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
      await waitOnTheRealClock(() =>
        expect(capturingLogger.warn).toHaveBeenCalledWith(PAUSE_WARNING_OF_A_401),
      );
      await commands.mswUseHandlers({ url: TELEMETRY_URL });
    };

    const firstReportAfterThePause = async () => {
      await waitOnTheRealClock(async () => expect(await commands.mswGetPayloads()).toHaveLength(1));
      return ((await commands.mswGetPayloads()) as EventReport[])[0];
    };

    const evaluatedKeysOf = (report: EventReport) =>
      report.aggregatedEvents.evaluatedConfig.map((entry) => entry.event.key);

    beforeEach(() => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_PAUSE);
      capturingLogger = createCapturingLogger();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    test("logs one warning naming the status and the pause", async () => {
      await pauseAfterARejectedFirstReport();

      expect(capturingLogger.warn.mock.calls).toEqual([[PAUSE_WARNING_OF_A_401]]);
    });

    test("reports only what was evaluated after the pause ended", async () => {
      await pauseAfterARejectedFirstReport();
      await vi.advanceTimersByTimeAsync(ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig(evaluationOf("evaluated-during-the-pause"));
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE);

      collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(evaluatedKeysOf(await firstReportAfterThePause())).toEqual(["evaluated-after-the-pause"]);
    });

    test("sends no report before the pause is over", async () => {
      await pauseAfterARejectedFirstReport();
      await vi.advanceTimersByTimeAsync(ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig(evaluationOf("evaluated-during-the-pause"));

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE - 1);
      await sleepOnTheRealClock();

      expect(await commands.mswGetPayloads()).toHaveLength(0);
    });

    test("reports no invalid context kind recorded during the pause", async () => {
      await pauseAfterARejectedFirstReport();
      collector.recordInvalidContextKind("Tenant");
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect((await firstReportAfterThePause()).aggregatedEvents.invalidContext).toEqual([]);
    });

    test("reports no invalid context submissions absorbed during the pause", async () => {
      await pauseAfterARejectedFirstReport();
      collector.absorbInvalidContextSubmissions([
        {
          startTime: new Date("2026-12-14T10:00:00.000Z"),
          endTime: new Date("2026-12-14T10:00:01.000Z"),
          count: 2,
          event: { reason: "invalid-context-kind", kindSample: "Tenant" },
        },
      ]);
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect((await firstReportAfterThePause()).aggregatedEvents.invalidContext).toEqual([]);
    });

    test("reports no tracked event recorded during the pause", async () => {
      await pauseAfterARejectedFirstReport();
      collector.trackedEvent(trackedEventNamed("tracked-during-the-pause"));
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);

      collector.trackedEvent(trackedEventNamed("tracked-after-the-pause"));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(
        (await firstReportAfterThePause()).discreteEvents.trackedEvents.map((entry) => entry.name),
      ).toEqual(["tracked-after-the-pause"]);
    });

    test("reports no tracked event entries absorbed during the pause", async () => {
      await pauseAfterARejectedFirstReport();
      collector.absorbTrackedEventEntries([trackedEventNamed("absorbed-during-the-pause").entry]);
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect((await firstReportAfterThePause()).discreteEvents.trackedEvents).toEqual([]);
    });

    test("sends no report for a context update during the pause", async () => {
      await pauseAfterARejectedFirstReport();
      collector.recordInvalidContextKind("Tenant");

      await collector.updateContext({ id: "user-submitted-during-the-pause" });
      await sleepOnTheRealClock();

      expect(await commands.mswGetPayloads()).toHaveLength(0);
    });

    test("collects again after a pause that a context update fell in", async () => {
      await pauseAfterARejectedFirstReport();
      await collector.updateContext({ id: "user-submitted-during-the-pause" });
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);

      collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(evaluatedKeysOf(await firstReportAfterThePause())).toEqual(["evaluated-after-the-pause"]);
    });

    test("reports with the context submitted during the pause once it is over", async () => {
      await pauseAfterARejectedFirstReport();
      await collector.updateContext({ id: "user-submitted-during-the-pause" });
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect((await firstReportAfterThePause()).context).toEqual({ id: "user-submitted-during-the-pause" });
    });

    test("sends no report for a forced flush during the pause", async () => {
      await pauseAfterARejectedFirstReport();
      collector.recordInvalidContextKind("Tenant");

      await collector.forceFlush();
      await sleepOnTheRealClock();

      expect(await commands.mswGetPayloads()).toHaveLength(0);
    });

    test("collects again after a pause that a forced flush fell in", async () => {
      await pauseAfterARejectedFirstReport();
      await collector.forceFlush();
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);

      collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(evaluatedKeysOf(await firstReportAfterThePause())).toEqual(["evaluated-after-the-pause"]);
    });

    test("starts with the shortest pause again after an accepted report", async () => {
      await pauseAfterARejectedFirstReport();
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);
      await firstReportAfterThePause();
      await commands.mswUseHandlers({ url: TELEMETRY_URL, status: 401 });

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(2));
      expect(capturingLogger.warn.mock.calls[1]).toEqual([PAUSE_WARNING_OF_A_401]);
    });

    test("keeps the longer pause for a rejection that follows a 500", async () => {
      await pauseAfterARejectedFirstReport();
      await commands.mswUseHandlers({ url: TELEMETRY_URL, status: 500 });
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);
      await waitOnTheRealClock(async () => expect(await commands.mswWasRequestReceived()).toBe(true));
      await sleepOnTheRealClock();
      await commands.mswUseHandlers({ url: TELEMETRY_URL, status: 401 });

      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      await waitOnTheRealClock(() => expect(capturingLogger.warn).toHaveBeenCalledTimes(2));
      expect(capturingLogger.warn.mock.calls[1]).toEqual([
        "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 1 minute.",
      ]);
    });

    test("pauses after a fetch TypeError, naming the error and the pause", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      expect(capturingLogger.warn).toHaveBeenCalledWith(
        "[TelemetryEventCollector] A telemetry report was rejected with error TypeError: Failed to fetch. Telemetry is paused for 30 seconds.",
      );
    });

    test("reports only what was evaluated after the pause that follows a fetch TypeError", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
      vi.unstubAllGlobals();
      await vi.advanceTimersByTimeAsync(ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig(evaluationOf("evaluated-during-the-pause"));
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE);

      collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(evaluatedKeysOf(await firstReportAfterThePause())).toEqual(["evaluated-after-the-pause"]);
    });

    test("pauses after a fetch that is not allowed, naming the error and the pause", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("Not allowed", "NotAllowedError")));
      collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      expect(capturingLogger.warn).toHaveBeenCalledWith(
        "[TelemetryEventCollector] A telemetry report was rejected with error NotAllowedError: Not allowed. Telemetry is paused for 30 seconds.",
      );
    });

    test("sends no report during the pause that follows a fetch that is not allowed", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("Not allowed", "NotAllowedError")));
      collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
      vi.unstubAllGlobals();
      await vi.advanceTimersByTimeAsync(ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig(evaluationOf("evaluated-during-the-pause"));

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE - 1);
      await sleepOnTheRealClock();

      expect(await commands.mswGetPayloads()).toHaveLength(0);
    });
  });

  describe("report too large", () => {
    test("logs a warning and sends the next report after a 413 response", async () => {
      await commands.mswUseHandlers({ url: TELEMETRY_URL, status: 413 });
      const capturingLogger = createCapturingLogger();

      collector = createCollector({ logger: capturingLogger });
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(
        () => expect(capturingLogger.warn).toHaveBeenCalledWith(expect.stringContaining("413")),
        { timeout: 2_000 },
      );
      expect(capturingLogger.warn).toHaveBeenCalledTimes(1);

      await commands.mswUseHandlers({ url: TELEMETRY_URL });
      collector.evaluatedConfig({ ...baseEvent, key: "config-after-too-large" });
      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(1);

      const payloads = (await commands.mswGetPayloads()) as EventReport[];
      expect(payloads[0].aggregatedEvents["evaluatedConfig"]).toHaveLength(1);
      expect(payloads[0].aggregatedEvents["evaluatedConfig"][0].event["key"]).toBe("config-after-too-large");
    });
  });

  describe("rate limiting", () => {
    test("keeps collecting events after a 429 response", async () => {
      await commands.mswUseHandlers({ url: TELEMETRY_URL, status: 429 });

      collector = createCollector();
      collector.evaluatedConfig(baseEvent);

      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(
        async () => {
          if (!(await commands.mswWasRequestReceived())) throw new Error("Request not yet received");
        },
        { timeout: 2_000 },
      );

      await commands.mswUseHandlers({ url: TELEMETRY_URL });
      collector.evaluatedConfig({ ...baseEvent, key: "config-after-rate-limit" });
      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(1);

      const payloads = (await commands.mswGetPayloads()) as EventReport[];
      expect(payloads[0].aggregatedEvents["evaluatedConfig"][0].event["key"]).toBe("config-after-rate-limit");
    });
  });

  describe("fetch error handling", () => {
    test("a DOMException AbortError does not stop collecting events", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new DOMException("Aborted", "AbortError")));

      collector = createCollector();
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(5_000);

      // Restore real network — the collector should still be active and send on the next interval
      vi.unstubAllGlobals();
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(1);
      expect(await commands.mswGetPayloads()).toHaveLength(1);
    });

    test("a generic Error does not stop collecting events", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("Something went wrong")));

      collector = createCollector();
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(5_000);

      vi.unstubAllGlobals();
      collector.evaluatedConfig(baseEvent);
      await vi.advanceTimersByTimeAsync(30_000);
      await waitForPayloadCount(1);
      expect(await commands.mswGetPayloads()).toHaveLength(1);
    });
  });

  describe("close", () => {
    test("flushes remaining events on close", async () => {
      collector = createCollector();
      collector.evaluatedConfig(baseEvent);

      await collector.close();
      await vi.advanceTimersByTimeAsync(0);
      await waitForPayloadCount(1);

      expect(await commands.mswGetPayloads()).toHaveLength(1);
    });

    test("stops collecting events after close", async () => {
      collector = createCollector();
      await collector.close();

      collector.evaluatedConfig(baseEvent);
      await drainNetwork();
      expect(await commands.mswGetPayloads()).toHaveLength(0);
    });
  });
});
