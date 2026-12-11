import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export const CONTRACT_VERSION = 1;

export const EXIT = {
  INTERNAL: 1,
  SUCCESS: 0,
  INVALID: 2,
  UNSUPPORTED: 3,
  NOT_FOUND: 4,
  PROVIDER: 5,
};

export class OperationError extends Error {
  constructor(code, message, exit, details = undefined) {
    super(message);
    this.name = "OperationError";
    this.code = code;
    this.exit = exit;
    this.details = details;
  }
}

export const invalid = (message) => new OperationError("INVALID_ARGUMENT", message, EXIT.INVALID);
export const missing = (message) => new OperationError("MISSING_REQUIREMENT", message, EXIT.UNSUPPORTED);
export const unsupported = (provider, operation) =>
  new OperationError("UNSUPPORTED_CAPABILITY", `${provider} does not support ${operation}`, EXIT.UNSUPPORTED, {
    provider,
    capability: operation,
  });
export const unsupportedOption = (provider, option) =>
  new OperationError("UNSUPPORTED_OPTION", `${provider} does not support ${option}`, EXIT.UNSUPPORTED, {
    provider,
    option,
  });
export const notFound = (message = "venue not found") => new OperationError("NOT_FOUND", message, EXIT.NOT_FOUND);
export const lookupLimited = (limit) =>
  new OperationError(
    "VENUE_LOOKUP_LIMITED",
    `exact slug is absent from the first ${limit} Resy search hits; lookup is inconclusive`,
    EXIT.UNSUPPORTED,
    { limit },
  );
export const ambiguous = (message = "venue slug resolved to more than one venue") =>
  new OperationError("AMBIGUOUS_VENUE", message, EXIT.INVALID);
export const providerFailure = () =>
  new OperationError("PROVIDER_REQUEST_FAILED", "provider request failed", EXIT.PROVIDER);
export const providerSchema = () =>
  new OperationError("PROVIDER_RESPONSE_INVALID", "provider returned an invalid response", EXIT.PROVIDER);
export const availabilityDisabled = () =>
  new OperationError("AVAILABILITY_DISABLED", "availability is disabled for this venue", EXIT.PROVIDER);
export const availabilityIncomplete = () =>
  new OperationError("AVAILABILITY_INCOMPLETE", "provider returned incomplete availability", EXIT.PROVIDER);

export function success(operation, data) {
  return { version: CONTRACT_VERSION, ok: true, operation, data };
}

export function failure(operation, err) {
  const error =
    err instanceof OperationError
      ? err
      : new OperationError("INTERNAL_ERROR", "internal error", EXIT.INTERNAL);
  return {
    version: CONTRACT_VERSION,
    ok: false,
    operation: operation || null,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
  };
}

export function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validClock(value) {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return false;
  const [hour, minute] = value.split(":").map(Number);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

export function validTimezone(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

// A cursor the CLI issues is `1.<payload>.<checksum>` in base64url. The payload
// holds the normalized filters it was issued for and the provider's own page
// cursor. The checksum catches a damaged or edited cursor; it is not a
// signature, so a cursor rebuilt with a recomputed checksum is accepted for
// the filters it names.
const CLIENT_CURSOR = /^1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const checksum = (payload) => createHash("sha256").update(payload).digest("base64url");

function cursorPayload(segment) {
  try {
    const { filters, value } = JSON.parse(Buffer.from(segment, "base64url").toString());
    return filters && typeof filters === "object" && !Array.isArray(filters) && typeof value === "string" && value ? { filters, value } : null;
  } catch {
    return null;
  }
}

/** A cursor that stays valid only while a search repeats `filters`, which must already be normalized. */
export function encodeCursor(filters, value) {
  const payload = Buffer.from(JSON.stringify({ filters, value })).toString("base64url");
  return `1.${payload}.${checksum(payload)}`;
}

/** The provider cursor inside one issued for `filters`. */
export function decodeCursor(cursor, filters) {
  const match = typeof cursor === "string" ? CLIENT_CURSOR.exec(cursor) : null;
  // A cursor of another shape or version, damaged, or edited is not one this CLI issued.
  const payload = match && checksum(match[1]) === match[2] ? cursorPayload(match[1]) : null;
  if (!payload) throw invalid("--cursor must be the opaque cursor a previous search returned");
  if (!isDeepStrictEqual(payload.filters, filters)) throw invalid("--cursor was issued for different filters; continue with the filters of the search that returned it");
  return payload.value;
}

/** The --date, --party, --after and --before every availability read shares. `after` is inclusive, `before` exclusive. */
export function availabilityTarget(args) {
  if (!validDate(args.date)) throw invalid("--date must be a real date in YYYY-MM-DD form");
  if (!/^\d+$/.test(args.party)) throw invalid("--party must be an integer from 1 to 20");
  const partySize = Number(args.party);
  if (partySize < 1 || partySize > 20) throw invalid("--party must be an integer from 1 to 20");
  for (const key of ["after", "before"]) {
    if (args[key] !== undefined && !validClock(args[key])) throw invalid(`--${key} must be HH:MM`);
  }
  if (args.after && args.before && args.after >= args.before) throw invalid("--after must be earlier than --before");
  return { date: args.date, partySize, after: args.after, before: args.before };
}
