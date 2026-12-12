import fs from "node:fs";
import { writeFileAtomic } from "./auth.mjs";

export const STATUS_VERSION = 1;
const SUMMARY_KEYS = ["planned", "complete", "partial", "failed", "disabled", "deferred"];
const HEALTH = new Set(["healthy", "degraded", "disabled", "unknown"]);

/** The allowlisted v1 document; no provider errors, URLs, config, or slot data. */
export function statusDocument(health, summary, { now, nextCheckAt = null, freshUntil }) {
  return {
    version: STATUS_VERSION,
    updatedAt: new Date(now).toISOString(),
    freshUntil: new Date(freshUntil).toISOString(),
    nextCheckAt: nextCheckAt === null ? null : new Date(nextCheckAt).toISOString(),
    summary: Object.fromEntries(SUMMARY_KEYS.map((key) => [key, summary[key] ?? 0])),
    shops: health.shops.map((shop) => ({
      id: shop.id,
      provider: shop.provider,
      health: shop.health,
      consecutiveUnsuccessfulRounds: shop.consecutiveUnsuccessfulRounds,
      lastAttemptAt: shop.lastAttemptAt,
      lastSuccessAt: shop.lastSuccessAt,
      retryAt: shop.retryAt,
    })),
    providers: health.providers.map((provider) => ({
      provider: provider.provider,
      health: provider.health,
      consecutiveUnsuccessfulRounds: provider.consecutiveUnsuccessfulRounds,
      lastAttemptAt: provider.lastAttemptAt,
      lastSuccessAt: provider.lastSuccessAt,
      retryAt: provider.retryAt,
    })),
  };
}

export function writeStatus(file, document) {
  writeFileAtomic(file, JSON.stringify(document, null, 2) + "\n");
}

const timestamp = (value) => value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
function validEntity(entity, shop) {
  if (!entity || typeof entity !== "object" || Array.isArray(entity)) return false;
  const keys = ["health", "consecutiveUnsuccessfulRounds", "lastAttemptAt", "lastSuccessAt", "retryAt", "provider", ...(shop ? ["id"] : [])];
  return Object.keys(entity).every((key) => keys.includes(key)) &&
    Object.keys(entity).length === keys.length &&
    typeof entity.provider === "string" && (!shop || typeof entity.id === "string") &&
    HEALTH.has(entity.health) && Number.isInteger(entity.consecutiveUnsuccessfulRounds) && entity.consecutiveUnsuccessfulRounds >= 0 &&
    [entity.lastAttemptAt, entity.lastSuccessAt, entity.retryAt].every(timestamp);
}

function validDocument(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== STATUS_VERSION) return false;
  const rootKeys = ["version", "updatedAt", "freshUntil", "nextCheckAt", "summary", "shops", "providers"];
  if (Object.keys(raw).some((key) => !rootKeys.includes(key)) || Object.keys(raw).length !== rootKeys.length) return false;
  if (typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt)) ||
      typeof raw.freshUntil !== "string" || !Number.isFinite(Date.parse(raw.freshUntil)) || !timestamp(raw.nextCheckAt)) return false;
  if (!raw.summary || typeof raw.summary !== "object" || Array.isArray(raw.summary) ||
      Object.keys(raw.summary).length !== SUMMARY_KEYS.length ||
      !SUMMARY_KEYS.every((key) => Number.isInteger(raw.summary[key]) && raw.summary[key] >= 0)) return false;
  return Array.isArray(raw.shops) && raw.shops.every((shop) => validEntity(shop, true)) &&
    Array.isArray(raw.providers) && raw.providers.every((provider) => validEntity(provider, false));
}

/** Missing or malformed data is null; stale health is unknown, never healthy. */
export function readStatus(file, now = Date.now()) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!validDocument(raw)) return null;
  if (Date.parse(raw.freshUntil) > now) return raw;
  return {
    ...raw,
    shops: raw.shops.map((shop) => ({ ...shop, health: "unknown" })),
    providers: raw.providers.map((provider) => ({ ...provider, health: "unknown" })),
  };
}
