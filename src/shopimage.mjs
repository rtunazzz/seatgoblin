// Shop photo for alert thumbnails. One fetch per shop per process, cached, and
// never allowed to delay or fail a notification.
import { PROVIDERS } from "./providers.mjs";

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Resy's venue page ships the site-wide preview, not the restaurant.
const GENERIC = /facebook-preview\.png/i;
const OG_A = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i;
const OG_B = /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i;
const RST_PHOTO = /class="p-main-photos__slider-image"[^>]*src="([^"]+)"/i;
// TableCheck's reserve page is a shell with no og:image; the header photo is
// referenced from its CDN directly.
const TC_HEADER = /https:\/\/cdn\d\.tablecheck\.com\/shops\/[a-f0-9]{20,26}\/tc_header_images\/[a-z]+\/[^"'\s<>]+/i;

const decode = (value) =>
  String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .trim();

// Angular shells ship the expression, not a URL.
const usable = (url) => !!url && !/\{\{|\{%/.test(url) && !GENERIC.test(url);

/** The shop photo in a page's HTML, or null when it only has a site preview. */
export function parseImage(provider, html) {
  if (provider === "tablecheck") {
    const header = decode((TC_HEADER.exec(html) || [])[0]);
    if (header) return header;
  }
  const og = decode((OG_A.exec(html) || OG_B.exec(html))?.[1]);
  if (usable(og)) return og;
  if (provider === "tabelog") {
    const photo = decode((RST_PHOTO.exec(html) || [])[1]);
    if (usable(photo)) return photo;
  }
  return null;
}

const cache = new Map();

async function fetchImage(shop) {
  let url;
  try {
    url = PROVIDERS[shop.provider].shopUrl(shop);
  } catch {
    return null;
  }
  if (!url) return null;
  try {
    const res = await fetch(url, {
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return parseImage(shop.provider, await res.text());
  } catch {
    return null;
  }
}

export async function shopImage(shop) {
  const key = `${shop.provider}:${shop.shop}`;
  if (!cache.has(key)) cache.set(key, fetchImage(shop));
  return cache.get(key);
}