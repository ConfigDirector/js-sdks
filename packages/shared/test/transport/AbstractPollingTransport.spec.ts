import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AbstractPollingTransport } from "../../src/transport/AbstractPollingTransport";
import type { ConfigDirectorConnectionError } from "../../src/errors";

const RANDOM_FRACTION_OF_THE_SHORTEST_WAIT = 0;

class TestPollingTransport extends AbstractPollingTransport {
  public readonly connectionErrors: ConfigDirectorConnectionError[] = [];
  public closesOnConnectionError = false;
  public pollsSent = 0;
  protected pollingIntervalSeconds = 1;
  protected logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  public clear(): void {}

  public connect(answers: (() => Promise<Response>)[]) {
    const connection = this.beginConnection();
    let pollsOfTheConnection = 0;
    return this.pollAtOnceThenOnSchedule(connection, async () => {
      this.pollsSent++;
      const answer = answers[Math.min(pollsOfTheConnection, answers.length - 1)];
      pollsOfTheConnection++;
      await this.throwUnlessOk(await answer());
    });
  }

  public get warnings() {
    return this.logger.warn.mock.calls;
  }

  public get loggedErrors() {
    return this.logger.error.mock.calls.map(([line, error]) => [line, (error as Error).message]);
  }

  protected emitConnectionError(error: ConfigDirectorConnectionError) {
    this.connectionErrors.push(error);
    if (this.closesOnConnectionError) {
      this.close();
    }
  }
}

const acceptedAnswer = async () => new Response("{}", { status: 200 });
const rejectedAnswer = async () => new Response("Unauthorized", { status: 401 });
const unavailableAnswer = async () => new Response("Server error", { status: 500 });

const failingWith = (failure: Error) => async (): Promise<Response> => {
  throw failure;
};

const errorNamedNotAllowed = () => {
  const error = new Error("Permission denied");
  error.name = "NotAllowedError";
  return error;
};

const fetchNotAllowed = () => failingWith(errorNamedNotAllowed());

const heldAnswer = () => {
  let release: (answer: Response) => void = () => {};
  const answer = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { answer: () => answer, release };
};

const heldFailure = (failure: Error) => {
  let fail: () => void = () => {};
  const answer = new Promise<Response>((_, reject) => {
    fail = () => reject(failure);
  });
  return { answer: () => answer, fail };
};

describe("AbstractPollingTransport", () => {
  let transport: TestPollingTransport;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(RANDOM_FRACTION_OF_THE_SHORTEST_WAIT);
    transport = new TestPollingTransport();
  });

  afterEach(() => {
    transport.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("a poll that fails without an answer", () => {
    test("fails the connect as before when the network fails", async () => {
      await expect(transport.connect([failingWith(new TypeError("Failed to fetch"))])).rejects.toThrow(
        "Connection failed with error: TypeError: Failed to fetch.",
      );
    });

    test("emits no connectionError when the network fails", async () => {
      await transport.connect([failingWith(new TypeError("Failed to fetch"))]).catch(() => {});

      expect(transport.connectionErrors).toEqual([]);
    });

    test("fails the connect as before when the answer cannot be parsed", async () => {
      await expect(transport.connect([failingWith(new SyntaxError("Unexpected token"))])).rejects.toThrow(
        "Failed to parse the response from the server: SyntaxError: Unexpected token",
      );
    });

    test("fails the connect as before for an unknown error", async () => {
      await expect(transport.connect([failingWith(new Error("boom"))])).rejects.toThrow(
        "Connection failed with error: Error: boom.",
      );
    });

    test("is rejected when the fetch is not allowed, naming the next wait", async () => {
      await expect(transport.connect([fetchNotAllowed()])).rejects.toThrow(
        "Connection failed with error: NotAllowedError: Permission denied. The client will try again in 30 seconds.",
      );
    });

    test("emits connectionError without a status when the fetch is not allowed", async () => {
      await transport.connect([fetchNotAllowed()]).catch(() => {});

      expect(transport.connectionErrors.map((error) => error.status)).toEqual([undefined]);
    });

    test("logs a second fetch that is not allowed as a warning naming the next wait", async () => {
      await transport.connect([fetchNotAllowed()]).catch(() => {});

      await vi.advanceTimersByTimeAsync(30_000);

      expect(transport.warnings).toEqual([
        [
          "[PollingTransport] Connection failed with error: NotAllowedError: Permission denied again. The client will try again in 1 minute.",
        ],
      ]);
    });
  });

  describe("a poll answered with an error status", () => {
    test("is rejected for a 401, naming the server's answer and the next wait", async () => {
      await expect(transport.connect([rejectedAnswer])).rejects.toThrow(
        "Connection failed with status: 401 (Unauthorized). The client will try again in 30 seconds.",
      );
    });

    test("carries the status on the connectionError of a rejection", async () => {
      await transport.connect([rejectedAnswer]).catch(() => {});

      expect(transport.connectionErrors.map((error) => error.status)).toEqual([401]);
    });

    test("leaves an empty server answer out of the error of a rejection", async () => {
      const emptyAnswer = async () => new Response("", { status: 404 });

      await expect(transport.connect([emptyAnswer])).rejects.toThrow(
        "Connection failed with status: 404. The client will try again in 30 seconds.",
      );
    });

    test("is rejected for a 401 whose answer cannot be read", async () => {
      const unreadableAnswer = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("terminated"));
            },
          }),
          { status: 401 },
        );

      await expect(transport.connect([unreadableAnswer])).rejects.toThrow(
        "Connection failed with status: 401. The client will try again in 30 seconds.",
      );
    });

    test("fails the connect as before for a 500", async () => {
      await expect(transport.connect([unavailableAnswer])).rejects.toThrow(
        "Connection failed with error: ConfigDirectorConnectionError: Connection failed with status: 500.",
      );
    });

    test("fails the connect as before for a 429", async () => {
      const refusedAnswer = async () => new Response("Too Many Requests", { status: 429 });

      await expect(transport.connect([refusedAnswer])).rejects.toThrow(
        "Connection failed with error: ConfigDirectorConnectionError: Connection failed with status: 429.",
      );
    });

    test("emits no connectionError for a 500", async () => {
      await transport.connect([unavailableAnswer]).catch(() => {});

      expect(transport.connectionErrors).toEqual([]);
    });
  });

  describe("the polls that follow a connect", () => {
    test("come on the polling interval after an accepted connect", async () => {
      await transport.connect([acceptedAnswer]);

      await vi.advanceTimersByTimeAsync(2_000);

      expect(transport.pollsSent).toBe(3);
    });

    test("come on the polling interval after a connect that failed without being rejected", async () => {
      await transport.connect([unavailableAnswer, acceptedAnswer]).catch(() => {});

      await vi.advanceTimersByTimeAsync(2_000);

      expect(transport.pollsSent).toBe(3);
    });

    test("keep the rhythm of the polling interval when an answer is slow", async () => {
      const slowAnswer = heldAnswer();
      await transport.connect([acceptedAnswer, slowAnswer.answer, acceptedAnswer]);
      await vi.advanceTimersByTimeAsync(1_500);
      slowAnswer.release(await acceptedAnswer());

      await vi.advanceTimersByTimeAsync(500);

      expect(transport.pollsSent).toBe(3);
    });

    test("stop coming on the polling interval once a scheduled poll is rejected", async () => {
      await transport.connect([acceptedAnswer, rejectedAnswer]);
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.advanceTimersByTimeAsync(29_999);

      expect(transport.pollsSent).toBe(2);
    });

    test("resume when the wait after a rejected scheduled poll is over", async () => {
      await transport.connect([acceptedAnswer, rejectedAnswer, acceptedAnswer]);
      await vi.advanceTimersByTimeAsync(1_000);

      await vi.advanceTimersByTimeAsync(30_000);

      expect(transport.pollsSent).toBe(3);
    });

    test("log an error when a scheduled poll is the first rejected one of a run", async () => {
      await transport.connect([acceptedAnswer, rejectedAnswer]);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(transport.loggedErrors).toEqual([
        [
          "[PollingTransport] Error during polling:",
          "Connection failed with status: 401 (Unauthorized). The client will try again in 30 seconds.",
        ],
      ]);
    });

    test("stop when the transport is closed from a connectionError handler", async () => {
      transport.closesOnConnectionError = true;
      await transport.connect([rejectedAnswer, acceptedAnswer]).catch(() => {});

      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(transport.pollsSent).toBe(1);
    });
  });

  describe("an answer that arrives after its connection ended", () => {
    test("schedules no poll when a rejected connect is answered after close", async () => {
      const connectAnswer = heldAnswer();
      const connecting = transport.connect([connectAnswer.answer, acceptedAnswer]).catch(() => {});

      transport.close();
      connectAnswer.release(await rejectedAnswer());
      await connecting;
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(transport.pollsSent).toBe(1);
    });

    test("schedules no poll when an accepted connect is answered after close", async () => {
      const connectAnswer = heldAnswer();
      const connecting = transport.connect([connectAnswer.answer, acceptedAnswer]);

      transport.close();
      connectAnswer.release(await acceptedAnswer());
      await connecting;
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(transport.pollsSent).toBe(1);
    });

    test("schedules no poll when it is closed just as an accepted connect is answered", async () => {
      const connectAnswer = heldAnswer();
      const connecting = transport.connect([connectAnswer.answer, acceptedAnswer]);
      const accepted = await acceptedAnswer();

      connectAnswer.release(accepted);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      transport.close();
      await connecting;
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(transport.pollsSent).toBe(1);
    });

    test("schedules no poll when it is closed just as a connect is rejected", async () => {
      const connectFailure = heldFailure(errorNamedNotAllowed());
      const connecting = transport.connect([connectFailure.answer, acceptedAnswer]).catch(() => {});

      connectFailure.fail();
      await Promise.resolve();
      await Promise.resolve();
      transport.close();
      await connecting;
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(transport.pollsSent).toBe(1);
    });

    test("emits no connectionError when a poll replaced by a newer connect is rejected", async () => {
      const replacedPollAnswer = heldAnswer();
      await transport.connect([acceptedAnswer, replacedPollAnswer.answer]);
      await vi.advanceTimersByTimeAsync(1_000);
      await transport.connect([acceptedAnswer]);

      replacedPollAnswer.release(await rejectedAnswer());
      await vi.advanceTimersByTimeAsync(0);

      expect(transport.connectionErrors).toEqual([]);
    });

    test("counts no rejection when a poll replaced by a newer connect is rejected", async () => {
      const replacedPollAnswer = heldAnswer();
      await transport.connect([acceptedAnswer, replacedPollAnswer.answer]);
      await vi.advanceTimersByTimeAsync(1_000);
      await transport.connect([acceptedAnswer, rejectedAnswer]);
      replacedPollAnswer.release(await rejectedAnswer());
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(transport.connectionErrors.map((error) => error.message)).toEqual([
        "Connection failed with status: 401 (Unauthorized). The client will try again in 30 seconds.",
      ]);
    });

    test("keeps the newer connect's polls on their interval when a replaced poll is rejected", async () => {
      const replacedPollAnswer = heldAnswer();
      await transport.connect([acceptedAnswer, replacedPollAnswer.answer]);
      await vi.advanceTimersByTimeAsync(1_000);
      await transport.connect([acceptedAnswer]);
      replacedPollAnswer.release(await rejectedAnswer());
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(transport.pollsSent).toBe(4);
    });
  });

  describe("two polls in flight that are both rejected", () => {
    const connectWithTwoPollsInFlight = async () => {
      const firstPollAnswer = heldAnswer();
      const secondPollAnswer = heldAnswer();
      await transport.connect([
        acceptedAnswer,
        firstPollAnswer.answer,
        secondPollAnswer.answer,
        acceptedAnswer,
      ]);
      await vi.advanceTimersByTimeAsync(2_000);
      firstPollAnswer.release(await rejectedAnswer());
      await vi.advanceTimersByTimeAsync(0);
      secondPollAnswer.release(await rejectedAnswer());
      await vi.advanceTimersByTimeAsync(0);
    };

    test("log the wait of the second rejection", async () => {
      await connectWithTwoPollsInFlight();

      expect(transport.warnings).toEqual([
        [
          "[PollingTransport] Connection failed with status: 401 (Unauthorized) again. The client will try again in 1 minute.",
        ],
      ]);
    });

    test("send no poll before the wait of the second rejection is over", async () => {
      await connectWithTwoPollsInFlight();

      await vi.advanceTimersByTimeAsync(59_999);

      expect(transport.pollsSent).toBe(3);
    });

    test("send one poll when the wait of the second rejection is over", async () => {
      await connectWithTwoPollsInFlight();

      await vi.advanceTimersByTimeAsync(60_000);

      expect(transport.pollsSent).toBe(4);
    });
  });

  describe("isConnected", () => {
    test("is false before a connect", () => {
      expect(transport.isConnected).toBe(false);
    });

    test("is true while it polls on its interval", async () => {
      await transport.connect([acceptedAnswer]);

      expect(transport.isConnected).toBe(true);
    });

    test("is false after close", async () => {
      await transport.connect([acceptedAnswer]);

      transport.close();

      expect(transport.isConnected).toBe(false);
    });
  });
});
