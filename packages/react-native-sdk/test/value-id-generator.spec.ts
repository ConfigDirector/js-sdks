import { describe, expect, test } from "@jest/globals";
import { generateValueId } from "../src/value-id-generator";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

describe("generateValueId (React Native)", () => {
  test("output is always 22 characters", () => {
    expect(generateValueId("value")).toHaveLength(22);
  });

  test("output only contains base62 characters", () => {
    const result = generateValueId("hello");
    expect([...result].every((c) => BASE62.includes(c))).toBe(true);
  });

  test("is deterministic", () => {
    expect(generateValueId("my-value")).toEqual(generateValueId("my-value"));
  });

  test("different values produce different ids", () => {
    expect(generateValueId("value-a")).not.toEqual(generateValueId("value-b"));
  });

  test("handles non-string inputs", () => {
    expect(generateValueId(42)).toHaveLength(22);
    expect(generateValueId(true)).toHaveLength(22);
    expect(generateValueId(null)).toHaveLength(22);
    expect(generateValueId(undefined)).toHaveLength(22);
  });

  test.each([
    ["hello", "2jbLiz7aDmQcrA8EuwSGIV"],
    ["world", "510G6Y2s0lTVeSansn7khQ"],
    ["42", "4MWzvhfJy9K7HJY1IKHSl4"],
    ["", "1iyAr03mEvQQNyxDk93bYY"],
  ])("produces known output for %j", (input, expected) => {
    expect(generateValueId(input)).toBe(expected);
  });
});
