import { deflateRawSync, inflateRawSync } from "node:zlib";

import { sha256 } from "../../core/infrastructure/hash.js";
import { encodeJson } from "./sqlite-codec.js";

export const EXTRACTOR_CACHE_MAX_DECODED_BYTES = 16 * 1024 * 1024;
export const EXTRACTOR_CACHE_CODEC = "deflate-raw-base64-v1";

interface ExtractorCacheEnvelope {
  readonly codec: typeof EXTRACTOR_CACHE_CODEC;
  readonly decodedBytes: number;
  readonly payload: string;
}

export interface PreparedExtractorCachePayload {
  readonly encoded: string;
  readonly encodedHash: string;
  readonly decodedJson: string;
  readonly decodedBytes: number;
  readonly compressed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(value: unknown): ExtractorCacheEnvelope | undefined {
  if (!isRecord(value) || value.codec !== EXTRACTOR_CACHE_CODEC) {
    return undefined;
  }
  if (
    !Number.isSafeInteger(value.decodedBytes) ||
    typeof value.decodedBytes !== "number" ||
    value.decodedBytes < 0 ||
    value.decodedBytes > EXTRACTOR_CACHE_MAX_DECODED_BYTES ||
    typeof value.payload !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
      .test(value.payload)
  ) {
    throw new TypeError("Stored extractor-cache envelope is invalid.");
  }
  return value as unknown as ExtractorCacheEnvelope;
}

export function prepareExtractorCachePayload(
  payload: unknown
): PreparedExtractorCachePayload | undefined {
  const decodedJson = encodeJson(payload);
  const decoded = Buffer.from(decodedJson, "utf8");
  if (decoded.byteLength > EXTRACTOR_CACHE_MAX_DECODED_BYTES) {
    return undefined;
  }
  const compressedPayload = deflateRawSync(decoded, { level: 6 }).toString("base64");
  const envelope = encodeJson({
    codec: EXTRACTOR_CACHE_CODEC,
    decodedBytes: decoded.byteLength,
    payload: compressedPayload
  });
  const encoded = Buffer.byteLength(envelope, "utf8") < decoded.byteLength
    ? envelope
    : decodedJson;
  return Object.freeze({
    encoded,
    encodedHash: sha256(encoded),
    decodedJson,
    decodedBytes: decoded.byteLength,
    compressed: encoded === envelope
  });
}

export function decodeExtractorCachePayload(encoded: string): unknown {
  const parsed: unknown = JSON.parse(encoded);
  const envelope = parseEnvelope(parsed);
  if (envelope === undefined) return parsed;
  const compressed = Buffer.from(envelope.payload, "base64");
  if (compressed.toString("base64") !== envelope.payload) {
    throw new TypeError("Stored extractor-cache payload is not canonical base64.");
  }
  const decoded = inflateRawSync(compressed, {
    maxOutputLength: EXTRACTOR_CACHE_MAX_DECODED_BYTES
  });
  if (decoded.byteLength !== envelope.decodedBytes) {
    throw new TypeError("Stored extractor-cache decoded length is invalid.");
  }
  return JSON.parse(decoded.toString("utf8")) as unknown;
}
