import { isRejectionStatus } from "../transport/retry-of-a-failed-request";

export const REPORT_TOO_LARGE_STATUS = 413;

export type TelemetryReportOutcome =
  | { kind: "accepted" }
  | { kind: "nothing-to-report" }
  | { kind: "rejected"; rejectionInWords: string }
  | { kind: "another-failure" };

export const outcomeOfAnAnsweredReport = (answer: {
  status: number;
  ok: boolean;
}): TelemetryReportOutcome => {
  if (isRejectionStatus(answer.status) && answer.status !== REPORT_TOO_LARGE_STATUS) {
    return { kind: "rejected", rejectionInWords: `status ${answer.status}` };
  }
  return { kind: answer.ok ? "accepted" : "another-failure" };
};
