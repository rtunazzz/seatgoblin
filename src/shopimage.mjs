// Shop photo for alert thumbnails. One fetch per shop per process, cached, and
// never allowed to delay or fail a notification.
import { USER_AGENT } from "./http.mjs";
import { PROVIDERS } from "./providers.mjs";

// Resy's venue page ships the site-wide preview, not the restaurant.
const GENERIC = /facebook-preview\.png/i;
const OG_A = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i;
const OG_B = /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i;

const decode = (value) =>
  String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .trim();

// Angular shells ship the expression, not a URL.
const usable = (url) => !!url && !/\{\{|\{%/.test(url) && !GENERIC.test(url);

/** The shop photo in a page's HTML: og:image, else the provider's own photo, else null. */
export function parseImage(provider, html) {
  const og = decode((OG_A.exec(html) || OG_B.exec(html))?.[1]);
  if (usable(og)) return og;
  const own = decode(PROVIDERS[provider].imageFrom?.(html));
  return usable(own) ? own : null;
}

const cache = new Map();

function pageUrl(shop) {
  try {
    return PROVIDERS[shop.provider].shopUrl(shop);
  } catch {
    return null;
  }
}

async function fetchImage(provider, url) {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return parseImage(provider, await res.text());
  } catch {
    return null;
  }
}

export async function shopImage(shop) {
  const url = pageUrl(shop);
  // A shop rebuilt without its page (a pending alert) caches nothing, so the
  // full shop's later alerts still get the photo.
  if (!url) return null;
  const key = `${shop.provider}:${shop.shop}`;
  if (!cache.has(key)) cache.set(key, fetchImage(shop.provider, url));
  return cache.get(key);
}
