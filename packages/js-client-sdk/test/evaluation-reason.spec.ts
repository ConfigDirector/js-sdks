import { expect, test } from "vitest";
import type { EvaluationReason } from "../src";

test("the exported EvaluationReason type accepts 'prerequisite-not-met', which only server SDKs report", () => {
  const reason: EvaluationReason = "prerequisite-not-met";

  expect(reason).toBe("prerequisite-not-met");
});
