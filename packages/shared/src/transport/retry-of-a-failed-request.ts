const MILLISECONDS_PER_SECOND = 1_000;
const MILLISECONDS_PER_MINUTE = 60_000;
const DOUBLING_REJECTION_STEPS_MINUTES = [1, 2, 4, 8, 16, 32];
const LONGEST_REJECTION_STEP_MINUTES = 60;
const LARGEST_RECONNECT_STEP_EXPONENT = 9;

type RetryOfAFailedRequest = {
  kind: "rejection-reported-in-full" | "rejection-logged-as-a-warning" | "another-failure";
  rejectionsInARow: number;
  waitMilliseconds: number;
};

type FailedRequest = {
  requestRejected: boolean;
  rejectionsInARowBefore: number;
  failedAttemptsInARow: number;
  applicationAskedForTheRequest: boolean;
  randomFraction: number;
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

  const rejectionsInARow = failedRequest.rejectionsInARowBefore + 1;
  const firstRejectionOfTheRun = failedRequest.rejectionsInARowBefore === 0;
  const reportedInFull = firstRejectionOfTheRun || failedRequest.applicationAskedForTheRequest;
  return {
    kind: reportedInFull ? "rejection-reported-in-full" : "rejection-logged-as-a-warning",
    rejectionsInARow,
    waitMilliseconds: waitSpreadOverStep(
      rejectionStepMilliseconds(rejectionsInARow),
      failedRequest.randomFraction,
    ),
  };
};

export const waitInWords = (waitMilliseconds: number): string => {
  if (waitMilliseconds < MILLISECONDS_PER_MINUTE) {
    return countInWords(Math.round(waitMilliseconds / MILLISECONDS_PER_SECOND), "second");
  }
  return countInWords(Math.round(waitMilliseconds / MILLISECONDS_PER_MINUTE), "minute");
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
