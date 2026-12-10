import { afterEach, describe, expect, test, vi } from "vitest";
import { generateValueId } from "../../src/telemetry/value-id-generator";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

describe("ValueIdGenerator", () => {
  test("output is always 22 characters", async () => {
    expect(await generateValueId("value")).toHaveLength(22);
  });

  test("output only contains base62 characters", async () => {
    const result = await generateValueId("hello");
    expect(result?.split("").every((c) => BASE62.includes(c))).toBe(true);
  });

  test("is deterministic", async () => {
    expect(await generateValueId("my-value")).toEqual(await generateValueId("my-value"));
  });

  test("different values produce different ids", async () => {
    expect(await generateValueId("value-a")).not.toEqual(await generateValueId("value-b"));
  });

  test.each([
    ["hello", "2jbLiz7aDmQcrA8EuwSGIV"],
    ["world", "510G6Y2s0lTVeSansn7khQ"],
    ["42", "4MWzvhfJy9K7HJY1IKHSl4"],
    ["", "1iyAr03mEvQQNyxDk93bYY"],
  ])("produces known output for %j", async (input, expected) => {
    expect(await generateValueId(input)).toBe(expected);
  });

  describe("when crypto.subtle is unavailable (insecure origin)", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    test("returns undefined instead of failing", async () => {
      vi.stubGlobal("crypto", {});

      await expect(generateValueId("hello")).resolves.toBeUndefined();
    });

    test("returns undefined when crypto is undefined", async () => {
      vi.stubGlobal("crypto", undefined);

      await expect(generateValueId("hello")).resolves.toBeUndefined();
    });
  });
});
