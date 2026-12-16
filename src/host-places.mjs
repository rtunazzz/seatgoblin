// The hosted page's address lookup for food areas. A friend's browser asks
// this server, and this server asks Photon (OpenStreetMap data), so nothing of
// the friend's (address, name, cookie) goes along. Photon's public server is
// for occasional searches, so every lookup is bounded, cached and rate-limited
// here, and what a friend types is never logged. docs/hosting.md owns the rules.
import { retryAfterMs } from "./http.mjs";
const PHOTON = "https://photon.komoot.io/api/";
// Nesnězeno is Czech only: results are asked for inside Czechia and kept only there.
const CZECHIA = "12.09,48.55,18.87,51.06";
export const MIN_QUERY = 3;
const MAX_QUERY = 100;
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 5000;
// After Photon says too many, nobody's lookup asks it again for its Retry-After, within these bounds.
const PAUSE_MS = [60_000, 15 * 60_000];
const CACHE_SIZE = 500;
const CACHE_MS = 24 * 60 * 60 * 1000;
// Lookups a minute: one friend's (cached ones included), and the whole server's asks of Photon.
const FRIEND_PER_MINUTE = 30;
const SERVER_PER_MINUTE = 60;
const MAX_PLACES = 8;

/** Why a lookup gave no places: `short`, `long`, `limited` or `down`. */
export class LookupRefusal extends Error {
  constructor(code) {
    super(`place lookup: ${code}`);
    this.code = code;
  }
}

/** Whether `lat`, `lon` are coordinates. */
export const validCoordinates = (lat, lon) =>
  Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

// A returned string as display text: no control characters, one line, bounded.
const text = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim().slice(0, 60) : "");

/** A label that tells similar places apart: the place or street and number, then its district and town. */
export function placeLabel(properties) {
  const [name, street, number, district, city, county] = ["name", "street", "housenumber", "district", "city", "county"].map((key) => text(properties?.[key]));
  const address = street && number ? `${street} ${number}` : "";
  const parts = [];
  for (const part of [name, address || (name ? "" : street), district, city || county]) {
    // "Praha 8" already says Praha.
    if (part && !parts.some((seen) => seen.toLowerCase() === part.toLowerCase() || (part === city && seen.startsWith(`${part} `)))) parts.push(part);
  }
  return parts.join(", ").slice(0, 80);
}

// Metres between two points, near enough for telling duplicates apart.
const metres = (a, b) => {
  const x = (b.lon - a.lon) * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  return Math.hypot(x, b.lat - a.lat) * 111_320;
};

/** Photon's answer as places to pick: Czech only, labelled, without ones that would look the same. */
export function placesFrom(body) {
  const places = [];
  for (const feature of Array.isArray(body?.features) ? body.features : []) {
    const properties = feature?.properties;
    const [lon, lat] = Array.isArray(feature?.geometry?.coordinates) ? feature.geometry.coordinates : [];
    if (properties?.countrycode !== "CZ" || !validCoordinates(lat, lon)) continue;
    const label = placeLabel(properties);
    const place = { label, lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5, name: text(properties.name) };
    // One place often comes back as its suburb and its land registry area, metres apart.
    if (!label || places.some((seen) => seen.label === label || (seen.name && seen.name === place.name && metres(seen, place) < 1000))) continue;
    places.push(place);
    if (places.length === MAX_PLACES) break;
  }
  return places.map(({ label, lat, lon }) => ({ label, lat, lon }));
}

async function cappedText(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("answer too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** At most `max` per minute for each key; a key's minute starts at its first use. */
function perMinute(max) {
  const windows = new Map();
  return (key, now) => {
    const window = windows.get(key);
    if (!window || now - window.start >= 60_000) {
      windows.set(key, { start: now, count: 1 });
      return true;
    }
    return ++window.count <= max;
  };
}

/**
 * The lookup: `lookup(user, query)` resolves to places, or rejects with a
 * LookupRefusal. Each friend's answers are cached apart, so no friend learns
 * from the speed or the answer what another typed.
 */
export function createPlaceLookup({ log, now = Date.now }) {
  const cache = new Map();
  const friend = perMinute(FRIEND_PER_MINUTE);
  const server = perMinute(SERVER_PER_MINUTE);
  let pausedUntil = 0;

  async function ask(query) {
    const url = new URL(PHOTON);
    url.search = new URLSearchParams({ q: query, limit: "12", bbox: CZECHIA }).toString();
    // No header of the friend's or the operator's: Photon sees this server ask, nothing more.
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" } });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status !== 429) throw new LookupRefusal("down");
      pausedUntil = now() + Math.min(Math.max(retryAfterMs(response, 0, now()), PAUSE_MS[0]), PAUSE_MS[1]);
      throw new LookupRefusal("limited");
    }
    return placesFrom(JSON.parse(await cappedText(response)));
  }

  return async function lookup(user, input) {
    const query = String(input ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
    if ([...query].length < MIN_QUERY) throw new LookupRefusal("short");
    if ([...query].length > MAX_QUERY) throw new LookupRefusal("long");
    const at = now();
    if (!friend(user, at)) throw new LookupRefusal("limited");
    const key = `${user}\0${query.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit && at - hit.at < CACHE_MS) return hit.places;
    if (at < pausedUntil || !server("", at)) throw new LookupRefusal("limited");
    let places;
    try {
      places = await ask(query);
    } catch (err) {
      // Never the query or Photon's own message, which may quote it.
      log.warn("place-lookup-failed", { reason: err instanceof LookupRefusal ? err.code : err.name });
      throw err instanceof LookupRefusal ? err : new LookupRefusal("down");
    }
    cache.delete(key);
    cache.set(key, { at, places });
    if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
    return places;
  };
}
