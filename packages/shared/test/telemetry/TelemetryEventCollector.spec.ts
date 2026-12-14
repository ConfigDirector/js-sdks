import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TelemetryEventCollector } from "../../src/telemetry/TelemetryEventCollector";
import type {
  EventReporter,
  EventReporterPayload,
  EventSnapshotPreprocessor,
} from "../../src/telemetry/types";
import type { TelemetryReportOutcome } from "../../src/telemetry/telemetry-report-outcome";
import type { EvaluatedConfigEvent } from "../../src/telemetry/telemetry-events";
import type { TelemetryValue } from "../../src/telemetry/utils";
import type { ConfigDirectorContext, ConfigDirectorLogger } from "../../src/types";

type Evaluation = EvaluatedConfigEvent<TelemetryValue>;

const RANDOM_FRACTION_OF_THE_SHORTEST_PAUSE = 0;
const RANDOM_FRACTION_OF_THE_LONGEST_PAUSE = 1 - Number.EPSILON;
const PAUSE_WARNING_OF_30_SECONDS =
  "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 30 seconds.";
const PAUSE_WARNING_OF_1_MINUTE =
  "[TelemetryEventCollector] A telemetry report was rejected with status 401. Telemetry is paused for 1 minute.";

const acceptedOutcome: TelemetryReportOutcome = { kind: "accepted" };
const rejectedOutcome: TelemetryReportOutcome = { kind: "rejected", rejectionInWords: "status 401" };
const anotherFailureOutcome: TelemetryReportOutcome = { kind: "another-failure" };

const createCapturingLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const evaluationOf = (key: string): Evaluation => ({
  key,
  defaultValue: { value: "default" },
  requestedType: "string",
  evaluatedValue: { value: "hello" },
  usedDefault: false,
  evaluationReason: "found-match",
});

const outcomesInOrder = (outcomes: TelemetryReportOutcome[]) => {
  let reportsAnswered = 0;
  return async () => {
    const outcome = outcomes[Math.min(reportsAnswered, outcomes.length - 1)];
    reportsAnswered++;
    return outcome;
  };
};

const answerInFlight = () => {
  let answer: (outcome: TelemetryReportOutcome) => void = () => {};
  const outcome = new Promise<TelemetryReportOutcome>((resolve) => {
    answer = resolve;
  });
  return { answerReport: () => outcome, answer };
};

class TestCollector extends TelemetryEventCollector<Evaluation> {
  public readonly evaluatedKeysOfReports: string[][] = [];
  public answerReport: () => Promise<TelemetryReportOutcome> = async () => acceptedOutcome;
  public heldTelemetryPreparation: Promise<void> = Promise.resolve();
  protected readonly reporter: EventReporter = {
    report: (payload) => {
      this.evaluatedKeysOfReports.push(
        payload.aggregatedEvents.evaluatedConfig.map((entry) => entry.event.key),
      );
      return this.answerReport();
    },
  };
  protected _context?: ConfigDirectorContext;
  protected evaluationEventSnapshotPreprocessor: EventSnapshotPreprocessor<Evaluation> = {
    process: async (snapshot) => snapshot,
  };

  public evaluated(key: string) {
    if (this.isCollecting) {
      this.evaluationEventQueue.push(evaluationOf(key));
    }
  }

  public holdRegardlessOfThePause(key: string) {
    this.evaluationEventQueue.push(evaluationOf(key));
  }

  public get evaluationsHeld(): number {
    return this.evaluationEventQueue.events.length;
  }

  public get reportsSent(): number {
    return this.evaluatedKeysOfReports.length;
  }

  public flushNow(): Promise<void> {
    return this.flushNowThenOnTheInterval();
  }

  protected override async takeHeldTelemetry(): Promise<EventReporterPayload> {
    const snapshot = this.evaluationEventQueue.takeSnapshot();
    await this.heldTelemetryPreparation;
    return {
      discreteEvents: { trackedEvents: [] },
      aggregatedEvents: { evaluatedConfig: this.aggregator.aggregate(snapshot), invalidContext: [] },
      droppedEvents: { evaluatedConfig: snapshot.droppedCount },
    };
  }
}

const createCollector = (
  initialDelay = 100,
  intervalDelay = 1_000,
  logger: ConfigDirectorLogger = createCapturingLogger(),
) =>
  new TestCollector({
    sdkKey: "sdk-key",
    sdkIdentity: { sdkName: "test-sdk", sdkVersion: "1.0.0" },
    metaContext: { appName: "test-app", appVersion: "2.0.0" },
    logger,
    baseUrl: { toString: () => "https://example.com/" },
    urlFactory: (input) => ({ toString: () => input }),
    valueIdGenerator: async () => "value-id",
    initialFlushIntervalDelay: initialDelay,
    flushIntervalDelay: intervalDelay,
  });

describe("TelemetryEventCollector flush loop", () => {
  let collector: TestCollector;

  afterEach(async () => {
    collector.answerReport = async () => acceptedOutcome;
    await collector.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("schedules no flush until it is started", () => {
    vi.useFakeTimers();
    collector = createCollector();

    expect(vi.getTimerCount()).toBe(0);

    collector.start();

    expect(vi.getTimerCount()).toBe(1);
  });

  test("starting twice schedules one flush", () => {
    vi.useFakeTimers();
    collector = createCollector();

    collector.start();
    collector.start();

    expect(vi.getTimerCount()).toBe(1);
  });

  test("starting after close schedules nothing", async () => {
    vi.useFakeTimers();
    collector = createCollector();
    await collector.close();

    collector.start();

    expect(vi.getTimerCount()).toBe(0);
  });

  test("keeps the flush loop alive when a flush throws", async () => {
    vi.useFakeTimers();
    collector = createCollector();
    collector.start();
    let calls = 0;
    collector.answerReport = async () => {
      calls++;
      if (calls === 1) {
        throw new Error("boom");
      }
      return acceptedOutcome;
    };

    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
  });

  test("does not schedule another flush after close", async () => {
    vi.useFakeTimers();
    collector = createCollector();
    collector.start();
    const reportInFlight = answerInFlight();
    collector.answerReport = reportInFlight.answerReport;
    await vi.advanceTimersByTimeAsync(100);

    const closing = collector.close();
    reportInFlight.answer(acceptedOutcome);
    await closing;
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
  });

  test("schedules no flush when it is closed just as a report is answered", async () => {
    vi.useFakeTimers();
    collector = createCollector();
    const reportInFlight = answerInFlight();
    collector.answerReport = reportInFlight.answerReport;
    const flushing = collector.flushNow();
    await vi.advanceTimersByTimeAsync(0);
    collector.answerReport = async () => acceptedOutcome;

    reportInFlight.answer(acceptedOutcome);
    await Promise.resolve();
    await Promise.resolve();
    const closing = collector.close();
    await flushing;
    await closing;

    expect(vi.getTimerCount()).toBe(0);
  });

  test("does not stack multiple flush loops from concurrent triggers", async () => {
    vi.useFakeTimers();
    collector = createCollector();
    const reportInFlight = answerInFlight();
    collector.answerReport = reportInFlight.answerReport;

    const firstFlush = collector.flushNow();
    const secondFlush = collector.flushNow();
    reportInFlight.answer(acceptedOutcome);
    await firstFlush;
    await secondFlush;

    expect(vi.getTimerCount()).toBe(1);
  });

  test("close completes even when the final flush throws", async () => {
    vi.useFakeTimers();
    collector = createCollector();
    collector.answerReport = async () => {
      throw new Error("boom");
    };

    await expect(collector.close()).resolves.toBeUndefined();
  });

  describe("after a rejected report", () => {
    const INITIAL_FLUSH_DELAY = 100;
    const FLUSH_INTERVAL = 1_000;
    const SHORTEST_FIRST_PAUSE = 30_000;
    const SHORTEST_SECOND_PAUSE = 60_000;
    const LONGEST_FIRST_PAUSE = 59_999;
    let logger: ReturnType<typeof createCapturingLogger>;

    const startCollector = (outcomes: TelemetryReportOutcome[]) => {
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = outcomesInOrder(outcomes);
      collector.start();
    };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_PAUSE);
      logger = createCapturingLogger();
    });

    test("sends no report during the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL - 1);

      expect(collector.reportsSent).toBe(1);
    });

    test("sends the next report one flush interval after the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(collector.reportsSent).toBe(2);
    });

    test("pauses up to the whole step of the schedule", async () => {
      vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_LONGEST_PAUSE);
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      await vi.advanceTimersByTimeAsync(LONGEST_FIRST_PAUSE + FLUSH_INTERVAL - 1);

      expect(collector.reportsSent).toBe(1);
    });

    test("goes back to the flush interval once a report is accepted", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      await vi.advanceTimersByTimeAsync(2 * FLUSH_INTERVAL);

      expect(collector.reportsSent).toBe(4);
    });

    test("logs one warning naming the rejection and the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);

      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      expect(logger.warn.mock.calls).toEqual([[PAUSE_WARNING_OF_30_SECONDS]]);
    });

    test("pauses longer after a second rejected report in a row", async () => {
      startCollector([rejectedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(logger.warn.mock.calls[1]).toEqual([PAUSE_WARNING_OF_1_MINUTE]);
    });

    test("sends no report during the longer pause after a second rejected report in a row", async () => {
      startCollector([rejectedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      await vi.advanceTimersByTimeAsync(SHORTEST_SECOND_PAUSE + FLUSH_INTERVAL - 1);

      expect(collector.reportsSent).toBe(2);
    });

    test("starts the count of rejected reports over after an accepted report", async () => {
      startCollector([rejectedOutcome, acceptedOutcome, rejectedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(logger.warn.mock.calls[1]).toEqual([PAUSE_WARNING_OF_30_SECONDS]);
    });

    test("keeps the count of rejected reports across a report that fails another way", async () => {
      startCollector([rejectedOutcome, anotherFailureOutcome, rejectedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(logger.warn.mock.calls[1]).toEqual([PAUSE_WARNING_OF_1_MINUTE]);
    });

    test("keeps the count of rejected reports across a flush with nothing to report", async () => {
      startCollector([rejectedOutcome, { kind: "nothing-to-report" }, rejectedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(logger.warn.mock.calls[1]).toEqual([PAUSE_WARNING_OF_1_MINUTE]);
    });

    test("reports nothing evaluated while the rejected report was in flight", async () => {
      const rejectedReport = answerInFlight();
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = rejectedReport.answerReport;
      collector.start();
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
      collector.evaluated("evaluated-while-in-flight");
      rejectedReport.answer(rejectedOutcome);
      collector.answerReport = async () => acceptedOutcome;

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(collector.evaluatedKeysOfReports).toEqual([[], []]);
    });

    test("discards what was evaluated while the rejected report was in flight", async () => {
      const rejectedReport = answerInFlight();
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = rejectedReport.answerReport;
      collector.start();
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
      collector.evaluated("evaluated-while-in-flight");

      rejectedReport.answer(rejectedOutcome);
      await vi.advanceTimersByTimeAsync(0);

      expect(collector.evaluationsHeld).toBe(0);
    });

    test("reports nothing evaluated during the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + 1_000);
      collector.evaluated("evaluated-during-the-pause");
      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - 1_000);

      collector.evaluated("evaluated-after-the-pause");
      await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL);

      expect(collector.evaluatedKeysOfReports).toEqual([[], ["evaluated-after-the-pause"]]);
    });

    test("reports nothing a subclass kept holding during the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY + 1_000);
      collector.holdRegardlessOfThePause("held-during-the-pause");

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE - 1_000 + FLUSH_INTERVAL);

      expect(collector.evaluatedKeysOfReports).toEqual([[], []]);
    });

    test("sends no report whose telemetry was taken before the pause began", async () => {
      let finishPreparation: () => void = () => {};
      const rejectedReport = answerInFlight();
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = rejectedReport.answerReport;
      const flushOfTheRejectedReport = collector.flushNow();
      await vi.advanceTimersByTimeAsync(0);
      collector.evaluated("held-when-the-pause-began");
      collector.heldTelemetryPreparation = new Promise<void>((resolve) => {
        finishPreparation = resolve;
      });
      const flushUnderWay = collector.flushNow();

      rejectedReport.answer(rejectedOutcome);
      await flushOfTheRejectedReport;
      finishPreparation();
      await flushUnderWay;

      expect(collector.evaluatedKeysOfReports).toEqual([[]]);
    });

    test("keeps the pause when the flush under way as it began finishes", async () => {
      let finishPreparation: () => void = () => {};
      const rejectedReport = answerInFlight();
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = rejectedReport.answerReport;
      const flushOfTheRejectedReport = collector.flushNow();
      await vi.advanceTimersByTimeAsync(0);
      collector.heldTelemetryPreparation = new Promise<void>((resolve) => {
        finishPreparation = resolve;
      });
      const flushUnderWay = collector.flushNow();
      rejectedReport.answer(rejectedOutcome);
      await flushOfTheRejectedReport;
      finishPreparation();
      await flushUnderWay;
      collector.answerReport = async () => acceptedOutcome;

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL - 1);

      expect(collector.reportsSent).toBe(1);
    });

    test("collects again after the pause when a report in flight as it began is accepted", async () => {
      const rejectedReport = answerInFlight();
      const acceptedReport = answerInFlight();
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = rejectedReport.answerReport;
      const flushOfTheRejectedReport = collector.flushNow();
      await vi.advanceTimersByTimeAsync(0);
      collector.answerReport = acceptedReport.answerReport;
      const flushOfTheAcceptedReport = collector.flushNow();
      await vi.advanceTimersByTimeAsync(0);
      rejectedReport.answer(rejectedOutcome);
      await flushOfTheRejectedReport;
      acceptedReport.answer(acceptedOutcome);
      await flushOfTheAcceptedReport;

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(collector.reportsSent).toBe(3);
    });

    test("collects again after the pause when a report is accepted right after the rejection", async () => {
      const rejectedReport = answerInFlight();
      const acceptedReport = answerInFlight();
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = rejectedReport.answerReport;
      const flushOfTheRejectedReport = collector.flushNow();
      await vi.advanceTimersByTimeAsync(0);
      collector.answerReport = acceptedReport.answerReport;
      const flushOfTheAcceptedReport = collector.flushNow();
      await vi.advanceTimersByTimeAsync(0);
      rejectedReport.answer(rejectedOutcome);
      acceptedReport.answer(acceptedOutcome);
      await flushOfTheRejectedReport;
      await flushOfTheAcceptedReport;
      collector.answerReport = async () => acceptedOutcome;

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(collector.reportsSent).toBe(3);
    });

    test("sends no report for a flush asked for during the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      await collector.flushNow();

      expect(collector.reportsSent).toBe(1);
    });

    test("keeps the pause when a flush is asked for during it", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);
      await collector.flushNow();

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(collector.reportsSent).toBe(2);
    });

    test("keeps the pause when it is started during it", async () => {
      collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
      collector.answerReport = outcomesInOrder([rejectedOutcome, acceptedOutcome]);
      await collector.flushNow();
      collector.start();

      await vi.advanceTimersByTimeAsync(SHORTEST_FIRST_PAUSE + FLUSH_INTERVAL);

      expect(collector.reportsSent).toBe(2);
    });

    test("sends no report when it is closed during the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      await collector.close();

      expect(collector.reportsSent).toBe(1);
    });

    test("never collects again once it is closed during the pause", async () => {
      startCollector([rejectedOutcome, acceptedOutcome]);
      await vi.advanceTimersByTimeAsync(INITIAL_FLUSH_DELAY);

      await collector.close();

      expect(vi.getTimerCount()).toBe(0);
    });

    describe("when two reports in flight are both rejected", () => {
      const rejectTwoReportsInFlight = async () => {
        const firstReport = answerInFlight();
        const secondReport = answerInFlight();
        collector = createCollector(INITIAL_FLUSH_DELAY, FLUSH_INTERVAL, logger);
        collector.answerReport = firstReport.answerReport;
        const firstFlush = collector.flushNow();
        await vi.advanceTimersByTimeAsync(0);
        collector.answerReport = secondReport.answerReport;
        const secondFlush = collector.flushNow();
        await vi.advanceTimersByTimeAsync(0);
        firstReport.answer(rejectedOutcome);
        await firstFlush;
        secondReport.answer(rejectedOutcome);
        await secondFlush;
        collector.answerReport = async () => acceptedOutcome;
      };

      test("logs the pause of the second rejection", async () => {
        await rejectTwoReportsInFlight();

        expect(logger.warn.mock.calls).toEqual([[PAUSE_WARNING_OF_30_SECONDS], [PAUSE_WARNING_OF_1_MINUTE]]);
      });

      test("sends no report before the pause of the second rejection is over", async () => {
        await rejectTwoReportsInFlight();

        await vi.advanceTimersByTimeAsync(SHORTEST_SECOND_PAUSE + FLUSH_INTERVAL - 1);

        expect(collector.reportsSent).toBe(2);
      });

      test("sends one report a flush interval after the pause of the second rejection", async () => {
        await rejectTwoReportsInFlight();

        await vi.advanceTimersByTimeAsync(SHORTEST_SECOND_PAUSE + FLUSH_INTERVAL);

        expect(collector.reportsSent).toBe(3);
      });
    });
  });

  describe("a report rejected after close", () => {
    let logger: ReturnType<typeof createCapturingLogger>;

    beforeEach(() => {
      vi.useFakeTimers();
      logger = createCapturingLogger();
    });

    const closeWithARejectedReportInFlight = async () => {
      const reportInFlight = answerInFlight();
      collector = createCollector(100, 1_000, logger);
      collector.answerReport = reportInFlight.answerReport;
      const flushing = collector.flushNow();
      await vi.advanceTimersByTimeAsync(0);
      collector.answerReport = async () => acceptedOutcome;
      await collector.close();
      reportInFlight.answer(rejectedOutcome);
      await flushing;
    };

    test("begins no pause when the rejection arrives after close", async () => {
      await closeWithARejectedReportInFlight();

      expect(vi.getTimerCount()).toBe(0);
    });

    test("logs a warning naming the rejection when it arrives after close", async () => {
      await closeWithARejectedReportInFlight();

      expect(logger.warn.mock.calls).toEqual([
        ["[TelemetryEventCollector] A telemetry report was rejected with status 401."],
      ]);
    });

    test("begins no pause when the report sent on close is rejected", async () => {
      collector = createCollector(100, 1_000, logger);
      collector.answerReport = async () => rejectedOutcome;

      await collector.close();

      expect(vi.getTimerCount()).toBe(0);
    });

    test("logs a warning naming the rejection when the report sent on close is rejected", async () => {
      collector = createCollector(100, 1_000, logger);
      collector.answerReport = async () => rejectedOutcome;

      await collector.close();

      expect(logger.warn.mock.calls).toEqual([
        ["[TelemetryEventCollector] A telemetry report was rejected with status 401."],
      ]);
    });
  });
});
