/** Options for validating a trimmed non-empty string field in JSON store files. */
interface TextFieldOptions {
  readonly fieldName: string;
  readonly maxLength: number;
  readonly allowNewlines: boolean;
  readonly context: string;
  readonly createError: (message: string) => Error;
}

/** Validates a required non-empty UTF-8 string field with length, NUL, and optional newline checks. */
export function parseRequiredTextField(raw: unknown, options: TextFieldOptions): string {
  const { fieldName, maxLength, allowNewlines, context, createError } = options;
  if (typeof raw !== "string") {
    throw createError(`Invalid ${context}.${fieldName}: expected non-empty string`);
  }
  if (raw.includes("\0")) {
    throw createError(`Invalid ${context}.${fieldName}: must not contain NUL bytes`);
  }
  if (!allowNewlines && /[\r\n]/.test(raw)) {
    throw createError(`Invalid ${context}.${fieldName}: must be a single line`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw createError(`Invalid ${context}.${fieldName}: must be non-empty`);
  }
  if (trimmed.length > maxLength) {
    throw createError(`Invalid ${context}.${fieldName}: exceeds ${maxLength} characters`);
  }
  return trimmed;
}

/** Validates a non-negative safe integer field (timestamps, revision counters). */
export function parseNonNegativeIntField(
  raw: unknown,
  fieldName: string,
  context: string,
  createError: (message: string) => Error,
  expectedLabel: string = "non-negative integer",
): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw createError(`Invalid ${context}.${fieldName}: expected ${expectedLabel}`);
  }
  return raw;
}
