import { sha384 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Sha384HexDigest } from "@js-client-core/types";
import { encodeUtf8 } from "./utf8Encoder";

export const sha384HexDigest: Sha384HexDigest = (text) => Promise.resolve(bytesToHex(sha384(encodeUtf8(text))));
