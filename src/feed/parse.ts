import { isRecord } from "../shared/isRecord.ts";

/** Describes a value's type without echoing arbitrary string contents into errors. */
export function describeNonSensitiveValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export function parseRequiredString(
  value: unknown,
  context: string,
  allowEmpty: boolean,
): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new Error(
      `Invalid ${context}: expected ${allowEmpty ? "string" : "non-empty string"}`,
    );
  }
  return value;
}

export function parseNullableString(value: unknown, context: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error(`Invalid ${context}: expected string or null`);
  }
  return value;
}

export function parseNullableTimestampMs(value: unknown, context: string): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid ${context}: timestamp must be finite`);
    }
    return value;
  }
  throw new Error(`Invalid ${context}: expected finite timestamp number or null`);
}

export function parseJsonObject(rawText: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Failed to parse ${label} JSON`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid ${label} payload: expected JSON object`);
  }
  return parsed;
}
