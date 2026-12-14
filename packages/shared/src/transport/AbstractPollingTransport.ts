import { ConfigDirectorConnectionError } from "../errors";
import type { ConfigDirectorLogger } from "../types";
import { isRejectionStatus, retryOfAFailedPoll, waitInWords } from "./retry-of-a-failed-request";

type PollOutcome =
  | { kind: "accepted" }
  | { kind: "rejection-reported-in-full"; error: ConfigDirectorConnectionError; waitMilliseconds: number }
  | { kind: "rejection-logged-as-a-warning"; warning: string; waitMilliseconds: number }
  | { kind: "another-failure"; error: ConfigDirectorConnectionError }
  | { kind: "accepted-for-a-replaced-connection" }
  | { kind: "failed-for-a-replaced-connection"; error: ConfigDirectorConnectionError };

class PollRejectedWithStatusError extends Error {
  constructor(
    public readonly status: number,
    public readonly serverAnswer: string,
  ) {
    super(`Connection failed with status: ${status}`);

    Object.setPrototypeOf(this, PollRejectedWithStatusError.prototype);
  }
}

export abstract class AbstractPollingTransport {
  protected abstract pollingIntervalSeconds: number;
  protected abstract logger: ConfigDirectorLogger;
  private pollingInterval: ReturnType<typeof setInterval> | undefined;
  private pollAfterTheRejectionWait: ReturnType<typeof setTimeout> | undefined;
  private connectionGeneration = 0;
  private rejectionsInARow = 0;

  protected abstract emitConnectionError(error: ConfigDirectorConnectionError): void;

  protected beginConnection(): number {
    this.cancelScheduledPolls();
    return ++this.connectionGeneration;
  }

  protected isCurrentConnection(connection: number): boolean {
    return connection === this.connectionGeneration;
  }

  protected pollAtOnceThenOnSchedule(connection: number, sendPoll: () => Promise<void>): Promise<void> {
    return this.pollThenSchedule(connection, sendPoll, true);
  }

  protected async throwUnlessOk(response: Response) {
    if (response.ok) {
      return;
    }
    if (isRejectionStatus(response.status)) {
      const serverAnswer = await response.text().catch(() => "");
      throw new PollRejectedWithStatusError(response.status, serverAnswer);
    }
    throw new ConfigDirectorConnectionError(
      `Connection failed with status: ${response.status}`,
      response.status,
    );
  }

  private async pollThenSchedule(
    connection: number,
    sendPoll: () => Promise<void>,
    applicationAskedForThePoll: boolean,
  ): Promise<void> {
    const outcome = await this.outcomeOfPoll(connection, sendPoll, applicationAskedForThePoll);
    switch (outcome.kind) {
      case "accepted":
        this.keepPollingOnTheInterval(connection, sendPoll);
        return;
      case "rejection-reported-in-full":
        this.pollAgainAfter(outcome.waitMilliseconds, connection, sendPoll);
        this.emitConnectionError(outcome.error);
        throw outcome.error;
      case "rejection-logged-as-a-warning":
        this.pollAgainAfter(outcome.waitMilliseconds, connection, sendPoll);
        this.logger.warn(`[PollingTransport] ${outcome.warning}`);
        return;
      case "another-failure":
        this.keepPollingOnTheInterval(connection, sendPoll);
        throw outcome.error;
      case "accepted-for-a-replaced-connection":
        return;
      case "failed-for-a-replaced-connection":
        throw outcome.error;
    }
  }

  private async outcomeOfPoll(
    connection: number,
    sendPoll: () => Promise<void>,
    applicationAskedForThePoll: boolean,
  ): Promise<PollOutcome> {
    try {
      await sendPoll();
    } catch (failure) {
      if (!this.isCurrentConnection(connection)) {
        return {
          kind: "failed-for-a-replaced-connection",
          error: AbstractPollingTransport.errorOfAnotherFailure(failure),
        };
      }
      return this.outcomeOfFailedPoll(failure, applicationAskedForThePoll);
    }

    if (!this.isCurrentConnection(connection)) {
      return { kind: "accepted-for-a-replaced-connection" };
    }
    this.rejectionsInARow = 0;
    return { kind: "accepted" };
  }

  private outcomeOfFailedPoll(failure: unknown, applicationAskedForThePoll: boolean): PollOutcome {
    const retry = retryOfAFailedPoll({
      pollRejected: AbstractPollingTransport.isRejection(failure),
      rejectionsInARowBefore: this.rejectionsInARow,
      applicationAskedForThePoll,
      randomFraction: Math.random(),
      pollingIntervalMilliseconds: this.pollingIntervalSeconds * 1_000,
    });
    this.rejectionsInARow = retry.rejectionsInARow;

    switch (retry.kind) {
      case "rejection-reported-in-full":
        return {
          kind: retry.kind,
          error: new ConfigDirectorConnectionError(
            `${AbstractPollingTransport.rejectionInWords(failure)}. ${AbstractPollingTransport.nextAttemptInWords(retry.waitMilliseconds)}`,
            failure instanceof PollRejectedWithStatusError ? failure.status : undefined,
          ),
          waitMilliseconds: retry.waitMilliseconds,
        };
      case "rejection-logged-as-a-warning":
        return {
          kind: retry.kind,
          warning: `${AbstractPollingTransport.rejectionInWords(failure)} again. ${AbstractPollingTransport.nextAttemptInWords(retry.waitMilliseconds)}`,
          waitMilliseconds: retry.waitMilliseconds,
        };
      case "another-failure":
        return { kind: retry.kind, error: AbstractPollingTransport.errorOfAnotherFailure(failure) };
    }
  }

  private keepPollingOnTheInterval(connection: number, sendPoll: () => Promise<void>) {
    if (this.pollingInterval !== undefined) {
      return;
    }
    this.cancelScheduledPolls();
    if (this.pollingIntervalSeconds <= 0) {
      return;
    }
    this.pollingInterval = setInterval(
      () => this.pollOnSchedule(connection, sendPoll),
      this.pollingIntervalSeconds * 1_000,
    );
  }

  private pollAgainAfter(waitMilliseconds: number, connection: number, sendPoll: () => Promise<void>) {
    this.cancelScheduledPolls();
    if (this.pollingIntervalSeconds <= 0) {
      return;
    }
    this.pollAfterTheRejectionWait = setTimeout(
      () => this.pollOnSchedule(connection, sendPoll),
      waitMilliseconds,
    );
  }

  private pollOnSchedule(connection: number, sendPoll: () => Promise<void>) {
    void this.pollThenSchedule(connection, sendPoll, false).catch((error) => {
      this.logger.error("[PollingTransport] Error during polling:", error);
    });
  }

  private cancelScheduledPolls() {
    clearInterval(this.pollingInterval);
    clearTimeout(this.pollAfterTheRejectionWait);
    this.pollingInterval = undefined;
    this.pollAfterTheRejectionWait = undefined;
  }

  private static isRejection(failure: unknown): boolean {
    const fetchNotAllowed = (failure as { name?: unknown } | undefined)?.name === "NotAllowedError";
    return failure instanceof PollRejectedWithStatusError || fetchNotAllowed;
  }

  private static rejectionInWords(failure: unknown): string {
    if (!(failure instanceof PollRejectedWithStatusError)) {
      return `Connection failed with error: ${failure}`;
    }
    const serverAnswer = failure.serverAnswer.trim();
    return serverAnswer.length > 0 ? `${failure.message} (${serverAnswer})` : failure.message;
  }

  private static nextAttemptInWords(waitMilliseconds: number): string {
    return `The client will try again in ${waitInWords(waitMilliseconds)}.`;
  }

  private static errorOfAnotherFailure(failure: unknown): ConfigDirectorConnectionError {
    if (failure instanceof SyntaxError) {
      return new ConfigDirectorConnectionError(`Failed to parse the response from the server: ${failure}`);
    }
    return new ConfigDirectorConnectionError(`Connection failed with error: ${failure}.`);
  }

  public get isConnected(): boolean {
    return this.pollingInterval !== undefined || this.pollAfterTheRejectionWait !== undefined;
  }

  public close() {
    this.cancelScheduledPolls();
    this.connectionGeneration++;
  }

  public abstract clear(): void;

  public dispose(): void {
    this.close();
    this.clear();
  }
}
