import { describe, expect, test } from "vitest";
import { resolutionOf } from "../src/resolution";

describe("resolutionOf", () => {
  test("resolves an evaluation with the reason 'prerequisite-not-met' to its not-met value with DEFAULT and its value ID", () => {
    const resolution = resolutionOf({
      key: "express-pay",
      value: false,
      valueId: "value-id-express-pay-disabled",
      isDefaultValue: false,
      reason: "prerequisite-not-met",
    });

    expect(resolution).toEqual({
      value: false,
      variant: "value-id-express-pay-disabled",
      reason: "DEFAULT",
    });
  });
});
