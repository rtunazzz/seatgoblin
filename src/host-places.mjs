// The hosted page's address lookup for food areas. A friend's browser asks
// this server, and this server asks Photon (OpenStreetMap data), so nothing of
// the friend's (address, name, cookie) goes along. Photon's public server is
// for occasional searches, so every lookup is bounded, cached and rate-limited
// here, and what a friend types is never logged. docs/hosting.md owns the rules.
import { retryAfterMs } from "./http.mjs";
const PHOTON = "https://photon.komoot.io/api/";
const PHOTON_REVERSE = "https://photon.komoot.io/reverse";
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
// Lookups a minute: one friend's searches, and apart their reverse lookups, so moving
// an area on the map never uses up their search (cached ones included), and so one
// friend can't use all of the whole server's asks of Photon.
const FRIEND_PER_MINUTE = { search: 30, reverse: 15 };
const SERVER_PER_MINUTE = 60;
const MAX_PLACES = 8;

/** Why a lookup gave no places: `short`, `long`, `invalid` (not coordinates), `limited` or `down`. */
export class LookupRefusal extends Error {
  constructor(code) {
    super(`place lookup: ${code}`);
    this.code = code;
  }
}

/**
 * A coordinate rounded to two decimals, about a kilometre: the most precise
 * spot a food area keeps or sends anywhere. It moves a point at most about
 * 0.8 km, so an area of MIN_RADIUS_KM around it still holds the point.
 */
export const approximate = (n) => Math.round(n * 100) / 100;
export const MIN_RADIUS_KM = 1;

/**
 * Whether an area of `km` around `spot` surely holds someone whose location,
 * rounded by `approximate`, is `here`: they are anywhere within half a
 * rounding step of it. Self-contained, as the page's script runs its source.
 */
export function holds(spot, km, here) {
  const toKm = 111.32;
  const cos = (a, b) => Math.cos(((a + b) / 2) * (Math.PI / 180));
  const slack = Math.hypot(0.005, 0.005 * cos(here.lat, here.lat)) * toKm;
  return Math.hypot((spot.lon - here.lon) * cos(spot.lat, here.lat), spot.lat - here.lat) * toKm + slack <= km;
}

/** Whether `lat`, `lon` are coordinates. */
export const validCoordinates = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

// A returned string as display text: no control characters, one line, bounded.
const text = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim().slice(0, 60) : "");

/** A label that tells similar places apart: the place or street and number, then its district and town. */
export function placeLabel(properties) {
  const [name, street, number, district, city, county] = ["name", "street", "housenumber", "district", "city", "county"].map((key) =>
    text(properties?.[key]),
  );
  const address = street && number ? `${street} ${number}` : "";
  const parts = [];
  for (const part of [name, address || (name ? "" : street), district, city || county]) {
    // "Praha 8" already says Praha.
    if (part && !parts.some((seen) => seen.toLowerCase() === part.toLowerCase() || (part === city && seen.startsWith(`${part} `))))
      parts.push(part);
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
    if (!label || places.some((seen) => seen.label === label || (seen.name && seen.name === place.name && metres(seen, place) < 1000)))
      continue;
    places.push(place);
    if (places.length === MAX_PLACES) break;
  }
  return places.map(({ label, lat, lon }) => ({ label, lat: approximate(lat), lon: approximate(lon) }));
}

/**
 * The name of the area around a spot, from Photon's reverse answer: the town,
 * or in a city its quarter and district ("Karlín, Praha 8"), never a street.
 * Empty when the spot is not in Czechia or has no such name.
 */
export function areaName(body) {
  const properties = Array.isArray(body?.features)
    ? body.features.find((feature) => feature?.properties?.countrycode === "CZ")?.properties
    : null;
  if (!properties) return "";
  const [locality, district, city] = ["locality", "district", "city"].map((key) => text(properties[key]));
  // "Praha 8" or "Brno-střed" is a city's district; elsewhere the district is a hill or a housing estate.
  const quarter = city && district.startsWith(city) && /[ -]/.test(district.charAt(city.length)) ? district : "";
  const parts = [];
  for (const part of [locality, quarter, quarter ? "" : city || district]) if (part && !parts.includes(part)) parts.push(part);
  return parts.join(", ").slice(0, 80);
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
 * The lookup: `search(user, query)` resolves to places, and `reverse(user,
 * lat, lon)` to the area around a spot (`{ label, lat, lon }`, or null when
 * it has no Czech name), asked only with the spot rounded by `approximate`.
 * Either rejects with a LookupRefusal. Each friend's answers are cached apart,
 * so no friend learns from the speed or the answer what another asked.
 */
export function createPlaceLookup({ log, now = Date.now }) {
  const cache = new Map();
  const friend = { search: perMinute(FRIEND_PER_MINUTE.search), reverse: perMinute(FRIEND_PER_MINUTE.reverse) };
  const server = perMinute(SERVER_PER_MINUTE);
  let pausedUntil = 0;

  async function ask(url) {
    // No header of the friend's or the operator's: Photon sees this server ask, nothing more.
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status !== 429) throw new LookupRefusal("down");
      pausedUntil = now() + Math.min(Math.max(retryAfterMs(response, 0, now()), PAUSE_MS[0]), PAUSE_MS[1]);
      throw new LookupRefusal("limited");
    }
    return JSON.parse(await cappedText(response));
  }

  /** `user`'s answer to `key`, from the cache or from asking `url` and reading the body with `read`; `kind` is the friend's allowance it counts against. */
  async function answer(user, kind, key, url, read) {
    const at = now();
    if (!friend[kind](user, at)) throw new LookupRefusal("limited");
    const cached = `${user}\0${key}`;
    const hit = cache.get(cached);
    if (hit && at - hit.at < CACHE_MS) return hit.value;
    if (at < pausedUntil || !server("", at)) throw new LookupRefusal("limited");
    let value;
    try {
      value = read(await ask(url));
    } catch (err) {
      // Never the words, the spot or Photon's own message, which may quote them.
      log.warn("place-lookup-failed", { reason: err instanceof LookupRefusal ? err.code : err.name });
      throw err instanceof LookupRefusal ? err : new LookupRefusal("down");
    }
    cache.delete(cached);
    cache.set(cached, { at, value });
    if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
    return value;
  }

  return {
    search(user, input) {
      const query = String(input ?? "")
        .normalize("NFC")
        .replace(/\s+/g, " ")
        .trim();
      if ([...query].length < MIN_QUERY) return Promise.reject(new LookupRefusal("short"));
      if ([...query].length > MAX_QUERY) return Promise.reject(new LookupRefusal("long"));
      const url = new URL(PHOTON);
      url.search = new URLSearchParams({ q: query, limit: "12", bbox: CZECHIA }).toString();
      return answer(user, "search", query.toLowerCase(), url, placesFrom);
    },
    reverse(user, latitude, longitude) {
      const [lat, lon] = [latitude, longitude].map(Number).map(approximate);
      if (!validCoordinates(lat, lon)) return Promise.reject(new LookupRefusal("invalid"));
      const url = new URL(PHOTON_REVERSE);
      url.search = new URLSearchParams({ lat: String(lat), lon: String(lon) }).toString();
      return answer(user, "reverse", `\0${lat},${lon}`, url, (body) => {
        const label = areaName(body);
        return label ? { label, lat, lon } : null;
      });
    },
  };
}
