import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { setupServer } from "msw/node";
import { http, HttpResponse } from "msw";
import { ServerTelemetryEventCollector } from "../../src/telemetry/ServerTelemetryEventCollector";
import { BASE_URL, createStubbedLogger, TELEMETRY_URL } from "../helpers";
import { defaultUrlFactory } from "@shared/url";
import { generateValueId } from "../../src/telemetry/value-id-generator";

const logger = createStubbedLogger();

const createCollector = (options: Record<string, unknown> = {}) => {
  const collector = new ServerTelemetryEventCollector({
    sdkKey: "sdk-key",
    sdkIdentity: {
      sdkName: "tests",
      sdkVersion: "1.5.6",
    },
    metaContext: {
      appName: "test-app",
      appVersion: "3.4.5",
    },
    logger,
    baseUrl: new URL(BASE_URL),
    urlFactory: defaultUrlFactory,
    valueIdGenerator: generateValueId,
    ...options,
  });
  collector.start();
  return collector;
};

const baseEvaluation = {
  key: "my-config",
  type: "string" as const,
  defaultValue: "default",
  requestedType: "string",
  evaluatedValue: "hello",
  evaluatedValueId: "1MoOW7eqAPjhZeoELVwO9G",
  usedDefault: false,
  evaluationReason: "found-match" as const,
};

const basePayload = {
  context: {
    id: "user-id",
  },
  evaluation: baseEvaluation,
};

let capturedPayloads: any[];

const server = setupServer(
  http.post(TELEMETRY_URL, async ({ request }) => {
    capturedPayloads.push(await request.json());
    return HttpResponse.json({});
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

describe("ServerTelemetryEventCollector", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    capturedPayloads = [];
    server.resetHandlers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("metaContext", () => {
    test("includes the app name and version in the report", async () => {
      const collector = createCollector();
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads).toHaveLength(1);
      expect(capturedPayloads[0].metaContext).toEqual({
        sdkName: "tests",
        sdkVersion: "1.5.6",
        appName: "test-app",
        appVersion: "3.4.5",
      });
    });
  });

  describe("evaluatedConfig", () => {
    test("sends queued events via HTTP on flush", async () => {
      const collector = createCollector();
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads).toHaveLength(1);
      const payload = capturedPayloads[0];
      expect(payload.serverSdkKey).toBe("sdk-key");
      expect(payload.metaContext.sdkName).toBe("tests");
      expect(payload.metaContext.sdkVersion).toBe("1.5.6");
      expect(payload.aggregatedEvents.evaluatedConfig).toHaveLength(1);
      expect(payload.aggregatedEvents.evaluatedConfig[0]).toMatchObject({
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
      createCollector();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(capturedPayloads).toHaveLength(0);
    });

    test("aggregates duplicate events into a single entry with a count", async () => {
      const collector = createCollector();
      collector.evaluatedConfig(basePayload);
      collector.evaluatedConfig(basePayload);
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);

      const payload = capturedPayloads[0];
      expect(payload.aggregatedEvents.evaluatedConfig).toHaveLength(1);
      expect(payload.aggregatedEvents.evaluatedConfig[0].count).toBe(3);
    });

    test("sends distinct events as separate aggregated entries", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({
        evaluation: { ...baseEvaluation, key: "config-a", evaluatedValue: "foo" },
      });
      collector.evaluatedConfig({
        evaluation: { ...baseEvaluation, key: "config-b", evaluatedValue: "bar" },
      });

      await vi.advanceTimersByTimeAsync(5_000);

      const payload = capturedPayloads[0];
      expect(payload.aggregatedEvents.evaluatedConfig).toHaveLength(2);
    });

    test("computes value IDs for JSON config values", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({
        evaluation: {
          key: "json-config",
          type: "json",
          defaultValue: { foo: "bar" },
          requestedType: "json",
          evaluatedValue: { baz: 42 },
          usedDefault: false,
          evaluationReason: "found-match",
        },
      });

      await vi.advanceTimersByTimeAsync(5_000);
      while (capturedPayloads.length == 0) {
        await vi.advanceTimersByTimeAsync(0);
      }

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event.evaluatedValue.valueId).toMatch(/^[0-9a-zA-Z]{22}$/);
      expect(event.defaultValue.valueId).toMatch(/^[0-9a-zA-Z]{22}$/);
      expect(event.evaluatedValue.valueId).not.toBe(event.defaultValue.valueId);
    });

    test("computes a valueId instead of [object Object] for object values when type is not provided", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({
        evaluation: {
          key: "json-config",
          defaultValue: { threshold: 0.5 },
          requestedType: "object",
          evaluatedValue: { enabled: true, threshold: 0.8 },
          usedDefault: false,
          evaluationReason: "config-state-missing",
        },
      });

      await vi.advanceTimersByTimeAsync(5_000);
      while (capturedPayloads.length == 0) {
        await vi.advanceTimersByTimeAsync(0);
      }

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event.defaultValue.valueId).toMatch(/^[0-9a-zA-Z]{22}$/);
      expect(event.evaluatedValue.valueId).toMatch(/^[0-9a-zA-Z]{22}$/);
    });

    test("truncates string values longer than 500 characters into a valueId", async () => {
      const longValue = "x".repeat(600);
      const collector = createCollector();
      collector.evaluatedConfig({ evaluation: { ...baseEvaluation, evaluatedValue: longValue } });

      await vi.advanceTimersByTimeAsync(5_000);

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event.evaluatedValue.valueId).toMatch(/^[0-9a-zA-Z]{22}$/);
    });

    test("carries the context kind beside the context id", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "42", kind: "device" } });

      await vi.advanceTimersByTimeAsync(5_000);

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event.contextId).toBe("42");
      expect(event.contextKind).toBe("device");
    });

    test("carries the context kind user beside the id of a context without a kind", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "42" } });

      await vi.advanceTimersByTimeAsync(5_000);

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event.contextId).toBe("42");
      expect(event.contextKind).toBe("user");
    });

    test("does not carry a context kind when the context is anonymous", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "42", kind: "device", anonymous: true } });

      await vi.advanceTimersByTimeAsync(5_000);

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event).not.toHaveProperty("contextKind");
    });

    test("does not carry a context kind when the context has no identifier", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { kind: "device" } });

      await vi.advanceTimersByTimeAsync(5_000);

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event).not.toHaveProperty("contextKind");
    });

    test("does not associate a contextId with the event when context is anonymous", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-id", anonymous: true } });

      await vi.advanceTimersByTimeAsync(5_000);

      const event = capturedPayloads[0].aggregatedEvents.evaluatedConfig[0].event;
      expect(event.contextId).toBeUndefined();
    });
  });

  describe("capturedContexts", () => {
    test("includes context in discreteEvents when context has an id", async () => {
      const collector = createCollector();
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].discreteEvents.capturedContexts).toEqual([{ id: "user-id", kind: "user" }]);
    });

    test("captures only the id, kind, name and traits of a context that carries other properties", async () => {
      const collector = createCollector();
      const customer = {
        id: "customer-1",
        kind: "customer",
        name: "Ada",
        traits: { plan: "pro" },
        anonymous: false,
        email: "ada@example.com",
      };
      collector.evaluatedConfig({ ...basePayload, context: customer });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].discreteEvents.capturedContexts).toEqual([
        { id: "customer-1", kind: "customer", name: "Ada", traits: { plan: "pro" } },
      ]);
    });

    test("captures a user context and a device context that share an identifier separately, with their kinds", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "42" } });
      collector.evaluatedConfig({ ...basePayload, context: { id: "42", kind: "device" } });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].discreteEvents.capturedContexts).toEqual([
        { id: "42", kind: "user" },
        { id: "42", kind: "device" },
      ]);
    });

    test("does not include context when context has no id", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ evaluation: baseEvaluation });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].discreteEvents.capturedContexts).toEqual([]);
    });

    test("deduplicates contexts with the same id", async () => {
      const collector = createCollector();
      collector.evaluatedConfig(basePayload);
      collector.evaluatedConfig(basePayload);
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-id", name: "Admin" } });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].discreteEvents.capturedContexts).toHaveLength(1);
    });

    test("captures distinct contexts separately", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-a" } });
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-b" } });

      await vi.advanceTimersByTimeAsync(5_000);

      const contexts = capturedPayloads[0].discreteEvents.capturedContexts;
      expect(contexts).toHaveLength(2);
      expect(contexts.map((c: { id: string }) => c.id).sort()).toEqual(["user-a", "user-b"]);
    });

    test("clears contexts after flush so they are not resent", async () => {
      const collector = createCollector({ flushIntervalDelay: 10_000, initialFlushIntervalDelay: 5_000 });
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(capturedPayloads[0].discreteEvents.capturedContexts).toHaveLength(1);

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(capturedPayloads[1].discreteEvents.capturedContexts).toHaveLength(1);
    });

    test("reports zero dropped contexts when the limit is not exceeded", async () => {
      const collector = createCollector();
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].droppedEvents.capturedContexts).toBe(0);
    });

    test("does not capture the context when context is anonymous", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-id", anonymous: true } });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].discreteEvents.capturedContexts).toEqual([]);
    });

    test("reports accurate dropped context count when the limit is exceeded", async () => {
      const collector = createCollector({ contextLimit: 2 });
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-a" } });
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-b" } });
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-c" } });
      collector.evaluatedConfig({ ...basePayload, context: { id: "user-d" } });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].droppedEvents.capturedContexts).toBe(2);
      expect(capturedPayloads[0].discreteEvents.capturedContexts).toHaveLength(2);
    });
  });

  describe("captured contexts over the context size limits", () => {
    const traitsOfJsonBytes = (bytes: number) => ({ note: "a".repeat(bytes - '{"note":""}'.length) });

    const invalidContextEntryOf = (reason: string, count: number) => ({
      startTime: expect.any(String),
      endTime: expect.any(String),
      count,
      event: { reason },
    });

    test("captures a context at the identifier, name and traits limits whole", async () => {
      const collector = createCollector();
      const context = { id: "i".repeat(256), name: "n".repeat(256), traits: traitsOfJsonBytes(65_536) };
      collector.evaluatedConfig({ ...basePayload, context });

      await vi.advanceTimersByTimeAsync(5_000);

      const payload = capturedPayloads[0];
      expect(payload.discreteEvents.capturedContexts).toEqual([{ ...context, kind: "user" }]);
      expect(payload.aggregatedEvents.invalidContext).toEqual([]);
    });

    test("leaves a context with an identifier of 257 characters out, records identifier-too-long once per evaluation and keeps the evaluations", async () => {
      const collector = createCollector();
      const id = "i".repeat(257);
      collector.evaluatedConfig({ ...basePayload, context: { id } });
      collector.evaluatedConfig({ ...basePayload, context: { id } });

      await vi.advanceTimersByTimeAsync(5_000);

      const payload = capturedPayloads[0];
      expect(payload.discreteEvents.capturedContexts).toEqual([]);
      expect(payload.droppedEvents.capturedContexts).toBe(0);
      expect(payload.aggregatedEvents.invalidContext).toEqual([invalidContextEntryOf("identifier-too-long", 2)]);
      expect(payload.aggregatedEvents.evaluatedConfig).toEqual([
        expect.objectContaining({ count: 2, event: expect.objectContaining({ contextId: id, contextKind: "user" }) }),
      ]);
    });

    test("leaves a context with a name of 257 characters out and records name-too-long", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "42", name: "n".repeat(257) } });

      await vi.advanceTimersByTimeAsync(5_000);

      const payload = capturedPayloads[0];
      expect(payload.discreteEvents.capturedContexts).toEqual([]);
      expect(payload.aggregatedEvents.invalidContext).toEqual([invalidContextEntryOf("name-too-long", 1)]);
      expect(payload.aggregatedEvents.evaluatedConfig[0].event.contextId).toBe("42");
    });

    test("leaves a context with traits of 65,537 bytes of JSON out and records traits-too-large", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({ ...basePayload, context: { id: "42", traits: traitsOfJsonBytes(65_537) } });

      await vi.advanceTimersByTimeAsync(5_000);

      const payload = capturedPayloads[0];
      expect(payload.discreteEvents.capturedContexts).toEqual([]);
      expect(payload.aggregatedEvents.invalidContext).toEqual([invalidContextEntryOf("traits-too-large", 1)]);
      expect(payload.aggregatedEvents.evaluatedConfig[0].event.contextId).toBe("42");
    });

    test("records identifier-too-long for a context over the identifier and the traits limits", async () => {
      const collector = createCollector();
      collector.evaluatedConfig({
        ...basePayload,
        context: { id: "i".repeat(257), traits: traitsOfJsonBytes(65_537) },
      });

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads[0].aggregatedEvents.invalidContext).toEqual([
        invalidContextEntryOf("identifier-too-long", 1),
      ]);
    });
  });

  describe("telemetry report size limit", () => {
    const EVALUATION_QUEUE_LIMIT_AT_EVENT_QUEUE_LIMIT_100_000 = 70_000;
    const CONTEXT_LIMIT_AT_EVENT_QUEUE_LIMIT_100_000 = 30_000;
    const TRACKED_EVENTS_PER_BATCH = 1_000;

    const largestValue = "あ".repeat(500);
    const largestTraits = { note: "a".repeat(65_536 - '{"note":""}'.length) };
    const largestDetails = { note: "d".repeat(1_024 - '{"note":""}'.length) };
    const identifierOf = (index: number) => String(index).padStart(256, "0");

    const largestEvaluationOf = (index: number) => ({
      ...baseEvaluation,
      key: `config-${index}`,
      defaultValue: largestValue,
      evaluatedValue: largestValue,
      evaluatedValueId: undefined,
    });

    const largestContextOf = (index: number) => ({
      id: identifierOf(index),
      name: "n".repeat(256),
      traits: largestTraits,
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

    let bodyBytesSent: number[];

    beforeEach(() => {
      bodyBytesSent = [];
      server.use(
        http.post(TELEMETRY_URL, async ({ request }) => {
          const body = await request.text();
          bodyBytesSent.push(Buffer.byteLength(body, "utf8"));
          capturedPayloads.push(JSON.parse(body));
          return HttpResponse.json({});
        }),
      );
    });

    test("sends a body of at most 10,485,760 bytes when the queues are full of the largest entries at event queue limit 100,000, keeping every tracked event and counting what was left out", async () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const collector = createCollector({
        logger: warningLogger,
        evaluationQueueLimit: EVALUATION_QUEUE_LIMIT_AT_EVENT_QUEUE_LIMIT_100_000,
        contextLimit: CONTEXT_LIMIT_AT_EVENT_QUEUE_LIMIT_100_000,
      });
      for (let index = 0; index < TRACKED_EVENTS_PER_BATCH; index++) {
        collector.trackedEvent(largestTrackedEventOf(index));
      }
      for (let index = 0; index < CONTEXT_LIMIT_AT_EVENT_QUEUE_LIMIT_100_000; index++) {
        collector.evaluatedConfig({ context: largestContextOf(index), evaluation: largestEvaluationOf(index) });
      }
      for (let index = CONTEXT_LIMIT_AT_EVENT_QUEUE_LIMIT_100_000; index < EVALUATION_QUEUE_LIMIT_AT_EVENT_QUEUE_LIMIT_100_000; index++) {
        collector.evaluatedConfig({ evaluation: largestEvaluationOf(index) });
      }

      await vi.advanceTimersByTimeAsync(5_000);
      while (capturedPayloads.length == 0) {
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(bodyBytesSent).toEqual([expect.any(Number)]);
      expect(bodyBytesSent[0]).toBeLessThanOrEqual(10_485_760);
      expect(bodyBytesSent[0]).toBeGreaterThan(10_000_000);
      const payload = capturedPayloads[0];
      expect(payload.discreteEvents.trackedEvents).toHaveLength(1_000);
      expect(payload.discreteEvents.trackedEvents[999].details).toEqual(largestDetails);
      expect(payload.discreteEvents.capturedContexts).toEqual([]);
      const evaluationsSent = payload.aggregatedEvents.evaluatedConfig.length;
      expect(evaluationsSent).toBeGreaterThan(0);
      expect(payload.aggregatedEvents.evaluatedConfig[evaluationsSent - 1].event.key).toBe(`config-${evaluationsSent - 1}`);
      expect(payload.aggregatedEvents.evaluatedConfig[0].event.evaluatedValue).toEqual({ value: largestValue });
      expect(payload.droppedEvents).toEqual({
        evaluatedConfig: 70_000 - evaluationsSent,
        capturedContexts: 30_000,
      });
      expect(warningLogger.warn.mock.calls).toEqual([
        [
          `[EventReporter] The telemetry report reached the telemetry report size limit of 10485760 bytes. ${70_000 - evaluationsSent} evaluations and 30000 captured contexts were not reported.`,
        ],
      ]);
    }, 30_000);

    test("leaves an aggregated entry out whole and counts the evaluations it stood for", async () => {
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };
      const collector = createCollector({ logger: warningLogger, evaluationQueueLimit: 70_000, contextLimit: 30_000 });
      const repeatedEvaluation = largestEvaluationOf(1);
      for (let index = 0; index < 3_500; index++) {
        collector.evaluatedConfig({ evaluation: largestEvaluationOf(index) });
      }
      for (let index = 0; index < 5; index++) {
        collector.evaluatedConfig({ evaluation: repeatedEvaluation });
      }
      collector.evaluatedConfig({ evaluation: { ...repeatedEvaluation, key: "config-last" } });
      collector.evaluatedConfig({ evaluation: { ...repeatedEvaluation, key: "config-last" } });
      collector.evaluatedConfig({ context: { id: "user-a" }, evaluation: { ...repeatedEvaluation, key: "config-a" } });

      await vi.advanceTimersByTimeAsync(5_000);
      while (capturedPayloads.length == 0) {
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(bodyBytesSent[0]).toBeLessThanOrEqual(10_485_760);
      const payload = capturedPayloads[0];
      const keys = payload.aggregatedEvents.evaluatedConfig.map((entry: { event: { key: string } }) => entry.event.key);
      expect(keys).not.toContain("config-last");
      expect(keys).not.toContain("config-a");
      expect(payload.aggregatedEvents.evaluatedConfig[1].count).toBe(6);
      expect(payload.droppedEvents).toEqual({ evaluatedConfig: 3_508 - keys.length - 5, capturedContexts: 1 });
      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
    });
  });

  describe("recordInvalidContextKind", () => {
    test("reports invalid context submissions counted by kind sample", async () => {
      vi.setSystemTime(new Date("2026-10-13T10:00:00.000Z"));
      const collector = createCollector();
      collector.recordInvalidContextKind("Tenant");
      await vi.advanceTimersByTimeAsync(1_000);
      collector.recordInvalidContextKind("Tenant");
      collector.recordInvalidContextKind("Device");

      await vi.advanceTimersByTimeAsync(4_000);

      expect(capturedPayloads[0].aggregatedEvents.invalidContext).toEqual([
        {
          startTime: "2026-10-13T10:00:00.000Z",
          endTime: "2026-10-13T10:00:05.000Z",
          count: 2,
          event: { reason: "invalid-context-kind", kindSample: "Tenant" },
        },
        {
          startTime: "2026-10-13T10:00:00.000Z",
          endTime: "2026-10-13T10:00:05.000Z",
          count: 1,
          event: { reason: "invalid-context-kind", kindSample: "Device" },
        },
      ]);
    });

    test("counts submissions beyond 20 distinct kind samples in one entry without a sample", async () => {
      const collector = createCollector();
      for (let index = 1; index <= 20; index++) {
        collector.recordInvalidContextKind(`Kind-${index}`);
      }
      collector.recordInvalidContextKind("Kind-21");
      collector.recordInvalidContextKind("Kind-22");
      collector.recordInvalidContextKind("Kind-21");

      await vi.advanceTimersByTimeAsync(5_000);

      const entries = capturedPayloads[0].aggregatedEvents.invalidContext;
      expect(entries).toHaveLength(21);
      expect(entries[19]).toMatchObject({
        count: 1,
        event: { reason: "invalid-context-kind", kindSample: "Kind-20" },
      });
      expect(entries[20]).toMatchObject({ count: 3, event: { reason: "invalid-context-kind" } });
      expect(entries[20].event).not.toHaveProperty("kindSample");
    });

    test("sends a report holding only invalid context submissions", async () => {
      const collector = createCollector();
      collector.recordInvalidContextKind("Tenant");

      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads).toHaveLength(1);
      expect(capturedPayloads[0].aggregatedEvents).toEqual({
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

    test("clears invalid context submissions after flush so they are not resent", async () => {
      const collector = createCollector({ flushIntervalDelay: 10_000, initialFlushIntervalDelay: 5_000 });
      collector.recordInvalidContextKind("Tenant");
      await vi.advanceTimersByTimeAsync(5_000);

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(capturedPayloads[1].aggregatedEvents.invalidContext).toEqual([]);
    });
  });

  describe("flush interval", () => {
    test("re-schedules flushing after each interval", async () => {
      const collector = createCollector({ flushIntervalDelay: 10_000, initialFlushIntervalDelay: 5_000 });

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(capturedPayloads).toHaveLength(1);

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(capturedPayloads).toHaveLength(2);
    });
  });

  describe("a rejected report", () => {
    const RANDOM_FRACTION_OF_THE_SHORTEST_PAUSE = 0;
    const INITIAL_FLUSH_DELAY = 5_000;
    const FLUSH_INTERVAL = 10_000;
    const SHORTEST_FIRST_PAUSE = 30_000;
    const ONE_SECOND_INTO_THE_PAUSE = 1_000;
    let loggedWarnings: ReturnType<typeof vi.fn<(message: string) => void>>;

    const answerReportsInOrder = (statuses: number[]) => {
      server.use(
        http.post(TELEMETRY_URL, async ({ request }) => {
          capturedPayloads.push(await request.json());
          const status = statuses[Math.min(capturedPayloads.length - 1, statuses.length - 1)];
          return HttpResponse.json({}, { status });
        }),
      );
    };

    const createCollectorFlushingEveryTenSeconds = (options: Record<string, unknown> = {}) =>
      createCollector({
        logger: { ...createStubbedLogger(), warn: loggedWarnings },
        initialFlushIntervalDelay: INITIAL_FLUSH_DELAY,
        flushIntervalDelay: FLUSH_INTERVAL,
        ...options,
      });

    const evaluationOf = (key: string) => ({ evaluation: { ...baseEvaluation, key } });

    const evaluatedKeysOf = (payload: any) =>
      payload.aggregatedEvents.evaluatedConfig.map((entry: any) => entry.event.key);

    beforeEach(() => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_PAUSE);
      loggedWarnings = vi.fn<(message: string) => void>();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    test("sends no report during the pause after a 401", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig(evaluationOf("evaluated-during-the-pause"));

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE - 1);

      expect(capturedPayloads).toHaveLength(1);
    });

    test("reports only what was evaluated after the pause ended", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig(evaluationOf("evaluated-during-the-pause"));
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE);

      collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(evaluatedKeysOf(capturedPayloads[1])).toEqual(["evaluated-after-the-pause"]);
    });

    test("reports no context captured during the pause", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig({ ...basePayload, context: { id: "seen-during-the-pause" } });
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE);

      collector.evaluatedConfig({ ...basePayload, context: { id: "seen-after-the-pause" } });
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(
        capturedPayloads[1].discreteEvents.capturedContexts.map((context: any) => context.id),
      ).toEqual(["seen-after-the-pause"]);
    });

    test("reports no invalid context kind recorded during the pause", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + ONE_SECOND_INTO_THE_PAUSE);
      collector.recordInvalidContextKind("Tenant");
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE);

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(capturedPayloads[1].aggregatedEvents.invalidContext).toEqual([]);
    });

    test("sends no report for an invalid context kind recorded during the pause", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + ONE_SECOND_INTO_THE_PAUSE);
      collector.recordInvalidContextKind("Tenant");

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE + FLUSH_INTERVAL);

      expect(capturedPayloads).toHaveLength(1);
    });

    test("counts nothing evaluated during the pause as dropped", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds({ evaluationQueueLimit: 1 });
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + ONE_SECOND_INTO_THE_PAUSE);
      collector.evaluatedConfig(evaluationOf("evaluated-during-the-pause"));
      collector.evaluatedConfig(evaluationOf("also-evaluated-during-the-pause"));
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - ONE_SECOND_INTO_THE_PAUSE);

      collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(capturedPayloads[1].droppedEvents.evaluatedConfig).toBe(0);
    });

    describe("while the rejected report is in flight", () => {
      let rejectTheReportInFlight: () => void;

      const pauseAfterAnEvaluationDuringTheRejectedReport = async () => {
        const answered = new Promise<void>((resolve) => {
          rejectTheReportInFlight = resolve;
        });
        server.use(
          http.post(TELEMETRY_URL, async ({ request }) => {
            capturedPayloads.push(await request.json());
            if (capturedPayloads.length > 1) {
              return HttpResponse.json({});
            }
            await answered;
            return HttpResponse.json({}, { status: 401 });
          }),
        );
        const collector = createCollectorFlushingEveryTenSeconds();
        collector.evaluatedConfig(basePayload);
        await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
        collector.evaluatedConfig({
          context: { id: "seen-while-in-flight" },
          evaluation: { ...baseEvaluation, key: "evaluated-while-in-flight" },
        });
        rejectTheReportInFlight();
        await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE);
        return collector;
      };

      test("reports no evaluation made then", async () => {
        const collector = await pauseAfterAnEvaluationDuringTheRejectedReport();

        collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
        await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

        expect(evaluatedKeysOf(capturedPayloads[1])).toEqual(["evaluated-after-the-pause"]);
      });

      test("reports no context captured then", async () => {
        const collector = await pauseAfterAnEvaluationDuringTheRejectedReport();

        collector.evaluatedConfig(evaluationOf("evaluated-after-the-pause"));
        await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

        expect(capturedPayloads[1].discreteEvents.capturedContexts).toEqual([]);
      });
    });

    test("logs one warning naming the status and the pause", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      expect(loggedWarnings.mock.calls).toEqual([
        [
          "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 30 seconds.",
        ],
      ]);
    });

    test("pauses after a 404 as it does after a 401", async () => {
      answerReportsInOrder([404, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      expect(loggedWarnings.mock.calls).toEqual([
        [
          "[TelemetryEventCollector] A telemetry report was rejected with status 404. Telemetry is paused for 30 seconds.",
        ],
      ]);
    });

    test("pauses for a minute after a second rejected report in a row", async () => {
      answerReportsInOrder([401]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE);

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(loggedWarnings.mock.calls[1]).toEqual([
        "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 1 minute.",
      ]);
    });

    test("starts with the shortest pause again after an accepted report", async () => {
      answerReportsInOrder([401, 200, 401]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE);
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(loggedWarnings.mock.calls[1]).toEqual([
        "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 30 seconds.",
      ]);
    });

    test("keeps the longer pause for a rejection that follows a 500", async () => {
      answerReportsInOrder([401, 500, 401]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE);
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(loggedWarnings.mock.calls[1]).toEqual([
        "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 1 minute.",
      ]);
    });

    test("sends no report when it is closed during the pause", async () => {
      answerReportsInOrder([401, 200]);
      const collector = createCollectorFlushingEveryTenSeconds();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
      collector.recordInvalidContextKind("Tenant");

      await collector.close();
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(capturedPayloads).toHaveLength(1);
    });
  });

  describe("a report the server could not handle", () => {
    test("keeps collecting events after a network failure", async () => {
      server.use(
        http.post(TELEMETRY_URL, async ({ request }) => {
          capturedPayloads.push(await request.json());
          return capturedPayloads.length === 1 ? HttpResponse.error() : HttpResponse.json({});
        }),
      );

      const collector = createCollector();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(5_000);

      collector.evaluatedConfig({ evaluation: { ...baseEvaluation, key: "config-after-network-failure" } });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(capturedPayloads[1].aggregatedEvents.evaluatedConfig[0]).toMatchObject({
        event: { key: "config-after-network-failure" },
      });
    });

    test("keeps collecting events after a 500 response", async () => {
      server.use(
        http.post(TELEMETRY_URL, async ({ request }) => {
          capturedPayloads.push(await request.json());
          return HttpResponse.json({}, { status: capturedPayloads.length === 1 ? 500 : 200 });
        }),
      );

      const collector = createCollector();
      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(5_000);

      collector.evaluatedConfig({ evaluation: { ...baseEvaluation, key: "config-after-server-error" } });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(capturedPayloads[1].aggregatedEvents.evaluatedConfig[0]).toMatchObject({
        event: { key: "config-after-server-error" },
      });
    });
  });

  describe("report too large", () => {
    test("logs a warning and sends the next report after a 413 response", async () => {
      server.use(
        http.post(TELEMETRY_URL, async ({ request }) => {
          capturedPayloads.push(await request.json());
          return HttpResponse.json({}, { status: capturedPayloads.length === 1 ? 413 : 200 });
        }),
      );
      const warningLogger = { ...createStubbedLogger(), warn: vi.fn() };

      const collector = createCollector({ logger: warningLogger });
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(capturedPayloads).toHaveLength(1);
      expect(warningLogger.warn).toHaveBeenCalledTimes(1);
      expect(warningLogger.warn).toHaveBeenCalledWith(expect.stringContaining("413"));

      collector.evaluatedConfig({ evaluation: { ...baseEvaluation, key: "config-after-too-large" } });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(capturedPayloads).toHaveLength(2);
      expect(capturedPayloads[1].aggregatedEvents.evaluatedConfig).toHaveLength(1);
      expect(capturedPayloads[1].aggregatedEvents.evaluatedConfig[0]).toMatchObject({
        event: { key: "config-after-too-large" },
      });
    });
  });

  describe("rate limiting", () => {
    test("keeps collecting events after a 429 response", async () => {
      server.use(
        http.post(TELEMETRY_URL, async ({ request }) => {
          capturedPayloads.push(await request.json());
          return HttpResponse.json({}, { status: capturedPayloads.length === 1 ? 429 : 200 });
        }),
      );

      const collector = createCollector();
      collector.evaluatedConfig(basePayload);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(capturedPayloads).toHaveLength(1);

      collector.evaluatedConfig({ evaluation: { ...baseEvaluation, key: "config-after-rate-limit" } });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(capturedPayloads).toHaveLength(2);
      expect(capturedPayloads[1].aggregatedEvents.evaluatedConfig[0]).toMatchObject({
        event: { key: "config-after-rate-limit" },
      });
    });
  });

  describe("close", () => {
    test("flushes remaining events on close", async () => {
      const collector = createCollector();
      collector.evaluatedConfig(basePayload);

      collector.close();
      await vi.advanceTimersByTimeAsync(0);

      expect(capturedPayloads).toHaveLength(1);
    });

    test("stops collecting events after close", async () => {
      const collector = createCollector();
      collector.close();

      collector.evaluatedConfig(basePayload);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(capturedPayloads).toHaveLength(0);
    });
  });
});
