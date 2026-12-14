import { describe, expect, test } from "vitest";
import { outcomeOfAnAnsweredReport } from "../../src/telemetry/telemetry-report-outcome";

describe("outcomeOfAnAnsweredReport", () => {
  test("a report answered 400 is rejected, naming the status", () => {
    expect(outcomeOfAnAnsweredReport({ status: 400, ok: false })).toEqual({
      kind: "rejected",
      rejectionInWords: "status 400",
    });
  });

  test("a report answered 401 is rejected, naming the status", () => {
    expect(outcomeOfAnAnsweredReport({ status: 401, ok: false })).toEqual({
      kind: "rejected",
      rejectionInWords: "status 401",
    });
  });

  test("a report answered 404 is rejected, naming the status", () => {
    expect(outcomeOfAnAnsweredReport({ status: 404, ok: false })).toEqual({
      kind: "rejected",
      rejectionInWords: "status 404",
    });
  });

  test("a report answered 413 failed another way", () => {
    expect(outcomeOfAnAnsweredReport({ status: 413, ok: false })).toEqual({ kind: "another-failure" });
  });

  test("a report answered 429 failed another way", () => {
    expect(outcomeOfAnAnsweredReport({ status: 429, ok: false })).toEqual({ kind: "another-failure" });
  });

  test("a report answered 500 failed another way", () => {
    expect(outcomeOfAnAnsweredReport({ status: 500, ok: false })).toEqual({ kind: "another-failure" });
  });

  test("a report answered 200 is accepted", () => {
    expect(outcomeOfAnAnsweredReport({ status: 200, ok: true })).toEqual({ kind: "accepted" });
  });

  test("a report answered 204 is accepted", () => {
    expect(outcomeOfAnAnsweredReport({ status: 204, ok: true })).toEqual({ kind: "accepted" });
  });
});
