import { describe, expect, test } from "vitest";
import {
  isRejectionStatus,
  retryOfAFailedRequest,
  waitInWords,
} from "../../src/transport/retry-of-a-failed-request";

const RANDOM_FRACTION_OF_THE_SHORTEST_WAIT = 0;
const RANDOM_FRACTION_OF_THE_LONGEST_WAIT = 1 - Number.EPSILON;

const rejection = (rejectionsInARowBefore: number, randomFraction: number) =>
  retryOfAFailedRequest({
    requestRejected: true,
    rejectionsInARowBefore,
    failedAttemptsInARow: rejectionsInARowBefore + 1,
    applicationAskedForTheRequest: false,
    randomFraction,
  });

const anotherFailure = (failedAttemptsInARow: number, randomFraction: number) =>
  retryOfAFailedRequest({
    requestRejected: false,
    rejectionsInARowBefore: 0,
    failedAttemptsInARow,
    applicationAskedForTheRequest: false,
    randomFraction,
  });

describe("isRejectionStatus", () => {
  test("a 400 is a rejection", () => {
    expect(isRejectionStatus(400)).toBe(true);
  });

  test("a 401 is a rejection", () => {
    expect(isRejectionStatus(401)).toBe(true);
  });

  test("a 404 is a rejection", () => {
    expect(isRejectionStatus(404)).toBe(true);
  });

  test("a 499 is a rejection", () => {
    expect(isRejectionStatus(499)).toBe(true);
  });

  test("a 429 is not a rejection", () => {
    expect(isRejectionStatus(429)).toBe(false);
  });

  test("a 500 is not a rejection", () => {
    expect(isRejectionStatus(500)).toBe(false);
  });

  test("a 200 is not a rejection", () => {
    expect(isRejectionStatus(200)).toBe(false);
  });

  test("an attempt without a status is not a rejection", () => {
    expect(isRejectionStatus(undefined)).toBe(false);
  });
});

describe("the wait after a rejected request", () => {
  test("is at least 30 seconds after the first rejection", () => {
    expect(rejection(0, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(30_000);
  });

  test("is under 1 minute after the first rejection", () => {
    expect(rejection(0, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(59_999);
  });

  test("is at least 1 minute after the second rejection in a row", () => {
    expect(rejection(1, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(60_000);
  });

  test("is under 2 minutes after the second rejection in a row", () => {
    expect(rejection(1, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(119_999);
  });

  test("is at least 2 minutes after the third rejection in a row", () => {
    expect(rejection(2, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(120_000);
  });

  test("is under 4 minutes after the third rejection in a row", () => {
    expect(rejection(2, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(239_999);
  });

  test("is at least 4 minutes after the fourth rejection in a row", () => {
    expect(rejection(3, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(240_000);
  });

  test("is under 8 minutes after the fourth rejection in a row", () => {
    expect(rejection(3, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(479_999);
  });

  test("is at least 8 minutes after the fifth rejection in a row", () => {
    expect(rejection(4, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(480_000);
  });

  test("is under 16 minutes after the fifth rejection in a row", () => {
    expect(rejection(4, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(959_999);
  });

  test("is at least 16 minutes after the sixth rejection in a row", () => {
    expect(rejection(5, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(960_000);
  });

  test("is under 32 minutes after the sixth rejection in a row", () => {
    expect(rejection(5, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(1_919_999);
  });

  test("is at least 30 minutes after the seventh rejection in a row", () => {
    expect(rejection(6, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(1_800_000);
  });

  test("is under 60 minutes after the seventh rejection in a row", () => {
    expect(rejection(6, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(3_599_999);
  });

  test("is at least 30 minutes after the twentieth rejection in a row", () => {
    expect(rejection(19, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(1_800_000);
  });

  test("is under 60 minutes after the twentieth rejection in a row", () => {
    expect(rejection(19, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(3_599_999);
  });

  test("counts the rejection in the run", () => {
    expect(rejection(3, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).rejectionsInARow).toBe(4);
  });
});

describe("how a rejected request is reported", () => {
  test("the first rejection of a run is reported in full", () => {
    expect(rejection(0, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).kind).toBe("rejection-reported-in-full");
  });

  test("a later rejection of a run is logged as a warning", () => {
    expect(rejection(1, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).kind).toBe("rejection-logged-as-a-warning");
  });

  test("a later rejection of a request the application asked for is reported in full", () => {
    const retry = retryOfAFailedRequest({
      requestRejected: true,
      rejectionsInARowBefore: 2,
      failedAttemptsInARow: 1,
      applicationAskedForTheRequest: true,
      randomFraction: RANDOM_FRACTION_OF_THE_SHORTEST_WAIT,
    });

    expect(retry.kind).toBe("rejection-reported-in-full");
    expect(retry.rejectionsInARow).toBe(3);
    expect(retry.waitMilliseconds).toBe(120_000);
  });
});

describe("the wait after another failure", () => {
  test("is at least 1 second after the first failed attempt", () => {
    expect(anotherFailure(1, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(1_000);
  });

  test("is under 2 seconds after the first failed attempt", () => {
    expect(anotherFailure(1, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(1_999);
  });

  test("is at least 4 seconds after the third failed attempt in a row", () => {
    expect(anotherFailure(3, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(4_000);
  });

  test("is under 8 seconds after the third failed attempt in a row", () => {
    expect(anotherFailure(3, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(7_999);
  });

  test("is at least 256 seconds after the ninth failed attempt in a row", () => {
    expect(anotherFailure(9, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(256_000);
  });

  test("is under 512 seconds after the ninth failed attempt in a row", () => {
    expect(anotherFailure(9, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(511_999);
  });

  test("is at least 256 seconds after the thirtieth failed attempt in a row", () => {
    expect(anotherFailure(30, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).waitMilliseconds).toBe(256_000);
  });

  test("is under 512 seconds after the thirtieth failed attempt in a row", () => {
    expect(anotherFailure(30, RANDOM_FRACTION_OF_THE_LONGEST_WAIT).waitMilliseconds).toBe(511_999);
  });

  test("is not a rejection", () => {
    expect(anotherFailure(1, RANDOM_FRACTION_OF_THE_SHORTEST_WAIT).kind).toBe("another-failure");
  });

  test("leaves the count of rejections in a row as it was", () => {
    const retry = retryOfAFailedRequest({
      requestRejected: false,
      rejectionsInARowBefore: 3,
      failedAttemptsInARow: 4,
      applicationAskedForTheRequest: false,
      randomFraction: RANDOM_FRACTION_OF_THE_SHORTEST_WAIT,
    });

    expect(retry.rejectionsInARow).toBe(3);
  });
});

describe("waitInWords", () => {
  test("names a wait under a minute in whole seconds", () => {
    expect(waitInWords(43_200)).toBe("43 seconds");
  });

  test("names a wait of one second in the singular", () => {
    expect(waitInWords(1_000)).toBe("1 second");
  });

  test("names a wait of a minute in the singular", () => {
    expect(waitInWords(60_000)).toBe("1 minute");
  });

  test("names a longer wait in whole minutes", () => {
    expect(waitInWords(2_700_000)).toBe("45 minutes");
  });
});
