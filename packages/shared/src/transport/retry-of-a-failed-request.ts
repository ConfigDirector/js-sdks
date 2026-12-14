const MILLISECONDS_PER_SECOND = 1_000;
const MILLISECONDS_PER_MINUTE = 60_000;
const SECONDS_PER_MINUTE = 60;
const DOUBLING_REJECTION_STEPS_MINUTES = [1, 2, 4, 8, 16, 32];
const LONGEST_REJECTION_STEP_MINUTES = 60;
const LARGEST_RECONNECT_STEP_EXPONENT = 9;

type RetryOfARejectedRequest = {
  kind: "rejection-reported-in-full" | "rejection-logged-as-a-warning";
  rejectionsInARow: number;
  waitMilliseconds: number;
};

type RetryOfAFailedRequest =
  | RetryOfARejectedRequest
  | { kind: "another-failure"; rejectionsInARow: number; waitMilliseconds: number };

type RetryOfAFailedPoll = RetryOfARejectedRequest | { kind: "another-failure"; rejectionsInARow: number };

type FailedRequest = {
  requestRejected: boolean;
  rejectionsInARowBefore: number;
  failedAttemptsInARow: number;
  applicationAskedForTheRequest: boolean;
  randomFraction: number;
};

type RejectedTelemetryReport = {
  rejectedReportsInARowBefore: number;
  randomFraction: number;
};

type TelemetryPause = {
  rejectedReportsInARow: number;
  pauseMilliseconds: number;
};

type FailedPoll = {
  pollRejected: boolean;
  rejectionsInARowBefore: number;
  applicationAskedForThePoll: boolean;
  randomFraction: number;
  pollingIntervalMilliseconds: number;
};

export const isRejectionStatus = (status: number | undefined): boolean => {
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
};

export const retryOfAFailedRequest = (failedRequest: FailedRequest): RetryOfAFailedRequest => {
  if (!failedRequest.requestRejected) {
    return {
      kind: "another-failure",
      rejectionsInARow: failedRequest.rejectionsInARowBefore,
      waitMilliseconds: waitSpreadOverStep(
        reconnectStepMilliseconds(failedRequest.failedAttemptsInARow),
        failedRequest.randomFraction,
      ),
    };
  }

  return retryOfARejectedRequest(
    failedRequest.rejectionsInARowBefore,
    failedRequest.applicationAskedForTheRequest,
    failedRequest.randomFraction,
  );
};

export const retryOfAFailedPoll = (failedPoll: FailedPoll): RetryOfAFailedPoll => {
  if (!failedPoll.pollRejected) {
    return { kind: "another-failure", rejectionsInARow: failedPoll.rejectionsInARowBefore };
  }

  const retry = retryOfARejectedRequest(
    failedPoll.rejectionsInARowBefore,
    failedPoll.applicationAskedForThePoll,
    failedPoll.randomFraction,
  );
  return {
    ...retry,
    waitMilliseconds: Math.max(failedPoll.pollingIntervalMilliseconds, retry.waitMilliseconds),
  };
};

export const telemetryPauseAfterARejectedReport = (
  rejectedReport: RejectedTelemetryReport,
): TelemetryPause => {
  const rejectedReportsInARow = rejectedReport.rejectedReportsInARowBefore + 1;
  return {
    rejectedReportsInARow,
    pauseMilliseconds: waitSpreadOverStep(
      rejectionStepMilliseconds(rejectedReportsInARow),
      rejectedReport.randomFraction,
    ),
  };
};

export const waitInWords = (waitMilliseconds: number): string => {
  const wholeSeconds = Math.round(waitMilliseconds / MILLISECONDS_PER_SECOND);
  if (wholeSeconds < SECONDS_PER_MINUTE) {
    return countInWords(wholeSeconds, "second");
  }
  return countInWords(Math.round(waitMilliseconds / MILLISECONDS_PER_MINUTE), "minute");
};

const retryOfARejectedRequest = (
  rejectionsInARowBefore: number,
  applicationAskedForTheRequest: boolean,
  randomFraction: number,
): RetryOfARejectedRequest => {
  const rejectionsInARow = rejectionsInARowBefore + 1;
  const firstRejectionOfTheRun = rejectionsInARowBefore === 0;
  const reportedInFull = firstRejectionOfTheRun || applicationAskedForTheRequest;
  return {
    kind: reportedInFull ? "rejection-reported-in-full" : "rejection-logged-as-a-warning",
    rejectionsInARow,
    waitMilliseconds: waitSpreadOverStep(rejectionStepMilliseconds(rejectionsInARow), randomFraction),
  };
};

const rejectionStepMilliseconds = (rejectionsInARow: number): number => {
  const stepMinutes =
    DOUBLING_REJECTION_STEPS_MINUTES[rejectionsInARow - 1] ?? LONGEST_REJECTION_STEP_MINUTES;
  return stepMinutes * MILLISECONDS_PER_MINUTE;
};

const reconnectStepMilliseconds = (failedAttemptsInARow: number): number => {
  const exponent = Math.min(failedAttemptsInARow, LARGEST_RECONNECT_STEP_EXPONENT);
  return Math.pow(2, exponent) * MILLISECONDS_PER_SECOND;
};

const waitSpreadOverStep = (stepMilliseconds: number, randomFraction: number): number => {
  const fixedHalf = stepMilliseconds / 2;
  return Math.floor(fixedHalf + randomFraction * fixedHalf);
};

const countInWords = (count: number, unit: string): string => {
  return count === 1 ? `${count} ${unit}` : `${count} ${unit}s`;
};
