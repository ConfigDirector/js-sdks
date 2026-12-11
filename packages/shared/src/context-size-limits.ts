import type { ContextSizeLimitReason } from "./telemetry/telemetry-events";
import type { ConfigDirectorContext } from "./types";
import { utf8ByteLength } from "./utf8-byte-length";

const IDENTIFIER_MAXIMUM_CHARACTERS = 256;
const NAME_MAXIMUM_CHARACTERS = 256;
const TRAITS_MAXIMUM_JSON_BYTES = 65_536;

const hasMoreCharactersThan = (maximumCharacters: number, text: string | undefined): boolean =>
  typeof text === "string" && Array.from(text).length > maximumCharacters;

const hasMoreJsonBytesThan = (maximumBytes: number, traits: ConfigDirectorContext["traits"]): boolean => {
  let json: string | undefined;
  try {
    json = JSON.stringify(traits);
  } catch {
    return false;
  }
  return json !== undefined && utf8ByteLength(json) > maximumBytes;
};

export const firstSizeLimitPassedBy = (
  context: ConfigDirectorContext | undefined,
): ContextSizeLimitReason | undefined => {
  if (hasMoreCharactersThan(IDENTIFIER_MAXIMUM_CHARACTERS, context?.id)) {
    return "identifier-too-long";
  }
  if (hasMoreCharactersThan(NAME_MAXIMUM_CHARACTERS, context?.name)) {
    return "name-too-long";
  }
  if (hasMoreJsonBytesThan(TRAITS_MAXIMUM_JSON_BYTES, context?.traits)) {
    return "traits-too-large";
  }
  return undefined;
};
