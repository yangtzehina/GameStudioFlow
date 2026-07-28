import { KandevProtocolError } from "./errors.js";
import type { JsonObject, JsonValue } from "./types.js";

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function record(value: unknown, context: string): UnknownRecord {
  if (!isRecord(value)) {
    throw new KandevProtocolError(`${context} must be a JSON object.`);
  }
  return value;
}

export function string(
  value: UnknownRecord,
  key: string,
  context: string,
  allowEmpty = false,
): string {
  const candidate = value[key];
  if (
    typeof candidate !== "string" ||
    (!allowEmpty && candidate.trim().length === 0)
  ) {
    throw new KandevProtocolError(
      `${context}.${key} must be ${allowEmpty ? "a string" : "a non-empty string"}.`,
    );
  }
  return candidate;
}

export function optionalString(
  value: UnknownRecord,
  key: string,
  context: string,
  allowEmpty = false,
): string | undefined {
  const candidate = value[key];
  if (candidate === undefined || candidate === null) return undefined;
  if (
    typeof candidate !== "string" ||
    (!allowEmpty && candidate.trim().length === 0)
  ) {
    throw new KandevProtocolError(
      `${context}.${key} must be ${allowEmpty ? "a string" : "a non-empty string"} when present.`,
    );
  }
  return candidate;
}

export function boolean(
  value: UnknownRecord,
  key: string,
  context: string,
): boolean {
  const candidate = value[key];
  if (typeof candidate !== "boolean") {
    throw new KandevProtocolError(`${context}.${key} must be a boolean.`);
  }
  return candidate;
}

export function optionalBoolean(
  value: UnknownRecord,
  key: string,
  context: string,
): boolean | undefined {
  const candidate = value[key];
  if (candidate === undefined || candidate === null) return undefined;
  if (typeof candidate !== "boolean") {
    throw new KandevProtocolError(
      `${context}.${key} must be a boolean when present.`,
    );
  }
  return candidate;
}

export function finiteNumber(
  value: UnknownRecord,
  key: string,
  context: string,
): number {
  const candidate = value[key];
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
    throw new KandevProtocolError(
      `${context}.${key} must be a finite number.`,
    );
  }
  return candidate;
}

export function nonNegativeInteger(
  value: UnknownRecord,
  key: string,
  context: string,
): number {
  const candidate = finiteNumber(value, key, context);
  if (!Number.isSafeInteger(candidate) || candidate < 0) {
    throw new KandevProtocolError(
      `${context}.${key} must be a non-negative safe integer.`,
    );
  }
  return candidate;
}

export function optionalNonNegativeInteger(
  value: UnknownRecord,
  key: string,
  context: string,
): number | undefined {
  const candidate = value[key];
  if (candidate === undefined || candidate === null) return undefined;
  if (
    typeof candidate !== "number" ||
    !Number.isSafeInteger(candidate) ||
    candidate < 0
  ) {
    throw new KandevProtocolError(
      `${context}.${key} must be a non-negative safe integer when present.`,
    );
  }
  return candidate;
}

export function array(
  value: UnknownRecord,
  key: string,
  context: string,
): readonly unknown[] {
  const candidate = value[key];
  if (!Array.isArray(candidate)) {
    throw new KandevProtocolError(`${context}.${key} must be an array.`);
  }
  return candidate;
}

export function optionalArray(
  value: UnknownRecord,
  key: string,
  context: string,
): readonly unknown[] | undefined {
  const candidate = value[key];
  if (candidate === undefined || candidate === null) return undefined;
  if (!Array.isArray(candidate)) {
    throw new KandevProtocolError(
      `${context}.${key} must be an array when present.`,
    );
  }
  return candidate;
}

export function timestamp(
  value: UnknownRecord,
  key: string,
  context: string,
): string {
  const candidate = string(value, key, context);
  if (!Number.isFinite(Date.parse(candidate))) {
    throw new KandevProtocolError(
      `${context}.${key} must be an RFC 3339 timestamp.`,
    );
  }
  return candidate;
}

export function optionalTimestamp(
  value: UnknownRecord,
  key: string,
  context: string,
): string | undefined {
  const candidate = optionalString(value, key, context);
  if (candidate === undefined) return undefined;
  if (!Number.isFinite(Date.parse(candidate))) {
    throw new KandevProtocolError(
      `${context}.${key} must be an RFC 3339 timestamp when present.`,
    );
  }
  return candidate;
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!isRecord(value)) return false;
  return Object.values(value).every(isJsonValue);
}

export function optionalJsonObject(
  value: UnknownRecord,
  key: string,
  context: string,
): JsonObject | undefined {
  const candidate = value[key];
  if (candidate === undefined || candidate === null) return undefined;
  if (!isRecord(candidate) || !isJsonValue(candidate)) {
    throw new KandevProtocolError(
      `${context}.${key} must be a JSON object when present.`,
    );
  }
  return candidate;
}

export function literalTrue(
  value: UnknownRecord,
  key: string,
  context: string,
): true {
  if (value[key] !== true) {
    throw new KandevProtocolError(`${context}.${key} must be true.`);
  }
  return true;
}
