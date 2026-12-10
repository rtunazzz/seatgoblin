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
