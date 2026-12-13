// Tabelog read-only catalogue for tools/ops.mjs: the public keyword
// suggestions, the area and cuisine listings, and the restaurant page. Every
// read is anonymous: no saved session is sent and no cookie is kept.
import { readJson, XHR_ACCEPT } from "./http.mjs";
import { attr, stripTags as text, withoutScripts } from "./html.mjs";
import {
  availabilityIncomplete,
  availabilityTarget,
  decodeCursor,
  encodeCursor,
  invalid,
  missing,
  notFound,
  presentText,
  providerFailure,
  providerSchema,
  record,
} from "./operations-contract.mjs";
import {
  availability,
  createContext,
  HTML_ACCEPT,
  ORIGIN,
  pace,
  parseShop,
  parseShopUrl,
  RATE_LIMITED_MS,
  requestHeaders,
  SHOP_PATH,
  timezone,
} from "./tabelog-client.mjs";
import { fmtClock, inWindow } from "./time.mjs";

const SUGGEST = `${ORIGIN}/en/suggest/keyword_suggest`;
const AREA = /^([a-z][a-z-]*)\/A\d{4}\/A\d{6}$/;
const PREFECTURE = /^[a-z][a-z-]*$/;
const AREA_CODES = [/^A\d{4}$/, /^A\d{6}$/];
// A bare number is a listing page, not a cuisine.
const CUISINE = /^(?!\d+$)[a-z0-9][a-z0-9_-]*$/;
// One listing page held 20 restaurants on every capture, and says so in its result count.
const LISTING_PAGE = 20;
// Every captured keyword answered 10 restaurants and at most 4 area rows. A
// longer list is not the short suggestion list that was verified.
const SUGGEST_LIMIT = 20;
const CURSOR = "--cursor must be the opaque cursor a previous search returned";

const SEARCH_LIMITATION = `One call returns Tabelog's keyword suggestions for --query, with at most ${SUGGEST_LIMIT} restaurants, areas and cuisines each, or one page of at most ${LISTING_PAGE} restaurants for --area. Continue a listing with --cursor, which is opaque and valid only for the same filters.`;
const CATALOGUE_LIMITATION =
  "Search absence does not prove a restaurant does not exist: suggestions are a short unpaginated list and a listing covers one area. venues get resolves any restaurant page URL.";
const FILTER_LIMITATION =
  "A listing needs --area with the area a suggestion returned, such as tokyo/A1301/A130101, narrowed by --cuisine or by --query, one at a time. A prefecture-wide listing was not verified, and a listing page without restaurant cards is an error, because Tabelog's zero-result page was not captured.";
// One list for `providers list` and for every search answer.
const SEARCH_LIMITATIONS = [SEARCH_LIMITATION, CATALOGUE_LIMITATION, FILTER_LIMITATION];
const AVAILABILITY_LIMITATION =
  "Read anonymously, without a saved session: the Japanese vacancy fallback is never used, so a date the English vacancy call leaves empty while the Japanese calendar lists it is incomplete rather than empty. A date outside the calendar is incomplete. The vacancy path is throttled by IP, so repeated calls can be refused; a refused request fails the read and is not retried.";

// A calendar error is a failed request when the transport, the HTTP status or a
// rate limit caused it, and an invalid response when the client rejected what it read.
const failedRequest = (err) => err.status !== undefined || err instanceof TypeError || err.name === "TimeoutError";

/** One anonymous GET on the calendar's spacing. It follows no redirect: the page must be the one asked for. */
async function anonymous(url, { accept = HTML_ACCEPT, referer } = {}) {
  await pace();
  try {
    return await fetch(url, { headers: requestHeaders(accept, referer), redirect: "error", signal: AbortSignal.timeout(20000) });
  } catch {
    throw providerFailure();
  }
}

async function readPage(url, { absent = false } = {}) {
  const res = await anonymous(url);
  // Only a 404 of the restaurant page means the restaurant is not there; every other failed answer is an error.
  if (res.status === 404 && absent) throw notFound();
  if (!res.ok) throw providerFailure();
  try {
    return await res.text();
  } catch {
    throw providerFailure();
  }
}

async function readSuggest(query) {
  const res = await anonymous(`${SUGGEST}?${new URLSearchParams({ keyword: query })}`, { accept: XHR_ACCEPT, referer: `${ORIGIN}/en/` });
  if (!res.ok) throw providerFailure();
  try {
    return await readJson(res, "Tabelog", RATE_LIMITED_MS);
  } catch (err) {
    throw failedRequest(err) ? providerFailure() : providerSchema();
  }
}

const hasClass = (tag, className) => attr(tag, "class")?.split(/\s+/).includes(className) ?? false;

/** Every element whose class list has `className`: its opening tag and inner HTML, in document order. */
function elements(html, className) {
  const found = [];
  for (const match of html.matchAll(/<([a-z0-9]+)\b[^>]*>/gi)) {
    if (!hasClass(match[0], className)) continue;
    // The element ends at its own closing tag, not at one of the same kind nested in it.
    const pair = new RegExp(`<(/?)${match[1]}(?:\\s[^>]*)?>`, "gi");
    pair.lastIndex = match.index + match[0].length;
    let depth = 1;
    let end = -1;
    for (let token = pair.exec(html); token && depth; token = pair.exec(html)) {
      depth += token[1] ? -1 : 1;
      if (!depth) end = token.index;
    }
    if (end < 0) throw providerSchema();
    found.push({ tag: match[0], html: html.slice(match.index + match[0].length, end) });
  }
  return found;
}

// Categories are comma-separated, but a comma inside parentheses belongs to one category.
function categories(value) {
  const list = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at <= value.length; at++) {
    if (value[at] === "(") depth++;
    if (value[at] === ")" && depth) depth--;
    if (at !== value.length && !(value[at] === "," && !depth)) continue;
    const category = value.slice(start, at).trim();
    if (category) list.push(category);
    start = at + 1;
  }
  return list;
}

// A present number, else null; another type makes the response invalid.
function number(value, pattern) {
  if (value == null) return null;
  if (typeof value !== "number" && !(typeof value === "string" && pattern.test(value))) throw providerSchema();
  const item = Number(String(value).replaceAll(",", ""));
  if (!Number.isFinite(item)) throw providerSchema();
  return item;
}

// "JPY 60,000 - JPY 79,999": the average spend a listing or the restaurant page
// shows. Tabelog's scale is open at both ends ("- JPY 999", "JPY 100,000 -"),
// so either bound may be missing; "-" alone is none.
function priceRange(value) {
  if (value === "" || value === "-") return null;
  const match = /^(?:JPY ([\d,]+) ?)?(?:-|～|~)(?: ?(?:JPY )?([\d,]+))?$/.exec(value);
  if (!match || (match[1] === undefined && match[2] === undefined)) throw providerSchema();
  return { min: number(match[1], /^[\d,]+$/), max: number(match[2], /^[\d,]+$/) };
}

// The dinner and lunch ranges, each asked for once.
function budget(html, labelOf) {
  const meals = { dinner: null, lunch: null };
  for (const [, tag, body] of html.matchAll(/<i\b([^>]*)><\/i>(?:<span|<em)\b[^>]*>([^<]*)<\/(?:span|em)>/g)) {
    const meal = labelOf(attr(tag, "aria-label"));
    if (!meal) continue;
    if (meals[meal] !== null) throw providerSchema();
    meals[meal] = priceRange(text(body));
  }
  return { currency: meals.dinner || meals.lunch ? "JPY" : null, ...meals };
}
const CARD_MEAL = (label) => ({ "Average dinner price": "dinner", "Average lunch price": "lunch" })[label];
const DETAIL_MEAL = (label) => ({ Dinner: "dinner", Lunch: "lunch" })[label];

/** The id, the canonical English page and the listing area (`pal/LstPrf/LstAre`) of a restaurant URL. */
function restaurant(url) {
  let shop;
  try {
    shop = parseShopUrl(url);
  } catch {
    throw providerSchema();
  }
  const [, prefecture, area1, area2] = SHOP_PATH.exec(new URL(shop.url).pathname);
  return { id: shop.rstId, url: shop.url, area: [prefecture, area1, area2].join("/") };
}

const STATION = /^(.+?)\s+([\d,]+)m$/;

// One restaurant card of a listing. The page names the restaurant by its
// detail URL, its id and the name link, and the three must agree.
function listingVenue({ tag, html }) {
  const venue = restaurant(attr(tag, "data-detail-url"));
  if (attr(tag, "data-detail-url") !== venue.url || attr(tag, "data-rst-id") !== venue.id) throw providerSchema();
  const [name] = elements(html, "list-rst__rst-name-target");
  if (!name || !text(name.html) || attr(name.tag, "href") !== venue.url) throw providerSchema();
  const [where] = elements(html, "list-rst__area-genre").map((item) => text(item.html));
  if (where === undefined) throw providerSchema();
  const slash = where.indexOf(" / ");
  const place = slash < 0 ? where : where.slice(0, slash);
  const station = STATION.exec(place);
  const [rating] = elements(html, "list-rst__rating-val").map((item) => text(item.html));
  const [reviews] = elements(html, "cpy-review-count").map((item) => text(item.html));
  const [closed] = elements(html, "list-rst__holiday-text").map((item) => text(item.html));
  return {
    id: venue.id,
    name: text(name.html),
    url: venue.url,
    area: venue.area,
    timezone,
    station: station ? station[1] : place || null,
    distance: station ? number(station[2], /^[\d,]+$/) : null,
    cuisines: categories(slash < 0 ? "" : where.slice(slash + 3)),
    // A restaurant without enough reviews shows "-" for its rating.
    rating: rating === undefined || rating === "" || rating === "-" ? null : number(rating, /^\d+\.\d{2}$/),
    reviewCount: reviews === undefined ? null : number(reviews, /^[\d,]+$/),
    budget: budget(html, CARD_MEAL),
    closed: closed && closed !== "-" ? closed : null,
    facilities: elements(html, "list-rst__search-word-item").map((item) => text(item.html)),
  };
}

function cards(html) {
  const openings = [...html.matchAll(/<div\b[^>]*>/g)].filter((match) => hasClass(match[0], "list-rst"));
  return openings.map((match, index) => ({ tag: match[0], html: html.slice(match.index, openings[index + 1]?.index ?? html.length) }));
}

// The parameters a listing is asked with, which keep its order and its keyword through its pages.
const listingParams = ({ cuisine, query }) => new URLSearchParams(cuisine ? {} : query ? { SrtT: "rt", sw: query } : { SrtT: "rt" });
const listingPath = ({ area, cuisine }) => `/en/${area.join("/")}/rstLst/${cuisine ? `${cuisine}/` : ""}`;

function firstPage(filters) {
  const params = listingParams(filters).toString();
  return `${ORIGIN}${listingPath(filters)}${params ? `?${params}` : ""}`;
}

/** The 1-based page of a listing URL in `filters`: the listing's own path is page 1, and a page number follows it. */
function pageOf(url, filters) {
  return Number(/^(\d{1,6})\/?$/.exec(new URL(url).pathname.slice(listingPath(filters).length))?.[1] ?? 1);
}

/** The next-page link of a listing, when it stays in that listing: the same area and cuisine path, a later page, and the parameters the listing was asked with. Else null. */
function nextPage(href, filters) {
  if (typeof href !== "string") return null;
  let url;
  try {
    url = new URL(href, ORIGIN);
  } catch {
    return null;
  }
  const path = listingPath(filters);
  const page = url.origin === ORIGIN && !url.username && !url.password && !url.hash && url.pathname.startsWith(path)
    ? /^(\d{1,6})\/?$/.exec(url.pathname.slice(path.length))
    : null;
  // Both are compared in one key order.
  url.searchParams.sort();
  const expected = listingParams(filters);
  expected.sort();
  return page && Number(page[1]) >= 2 && url.searchParams.toString() === expected.toString() ? url.href : null;
}

// The page states each filter as a link to the listing without it. A narrowed
// listing is read only while that link is there, so a filter Tabelog dropped
// is not reported as applied.
function statesFilters(html, { area, cuisine, query }) {
  if (!cuisine && !query) return true;
  const path = `/en/${area.join("/")}/rstLst/`;
  return elements(html, "list-condition__condition-target").some(({ tag, html: label }) => {
    let url;
    try {
      url = new URL(attr(tag, "href"), ORIGIN);
    } catch {
      return false;
    }
    return (
      url.origin === ORIGIN &&
      url.pathname.startsWith(path) &&
      /^(?:\d+\/)?$/.test(url.pathname.slice(path.length)) &&
      !url.searchParams.has("sw") &&
      (!query || text(label).toLowerCase() === query.toLowerCase())
    );
  });
}

function parseListing(html, filters, pageNumber) {
  const page = cards(withoutScripts(html));
  const count = elements(html, "c-page-count__num").map((item) => text(item.html));
  const [from, to, total] = count.map((value) => number(value, /^\d+$/));
  // The count must describe the page asked for and the cards on it: its range
  // is the one that page holds, a page is never truncated, and one without
  // cards is not a recognized zero-result page.
  if (
    page.length < 1 ||
    page.length > LISTING_PAGE ||
    count.length !== 3 ||
    !(from >= 1 && from <= to && to <= total) ||
    to - from + 1 !== page.length ||
    from !== (pageNumber - 1) * LISTING_PAGE + 1
  ) {
    throw providerSchema();
  }
  const venues = page.map(listingVenue);
  if (new Set(venues.map((venue) => venue.id)).size !== venues.length || !statesFilters(html, filters)) throw providerSchema();
  const next = [...html.matchAll(/<a\b[^>]*>/g)].map((match) => match[0]).filter((tag) => attr(tag, "rel")?.split(/\s+/).includes("next"));
  // A page with results left must link to the next one, and only such a page does.
  const more = to < total;
  // Tabelog advances in fixed 20-result blocks. A short non-final page would
  // make the next cursor skip every row between this page and that block.
  if (more && to !== pageNumber * LISTING_PAGE) throw providerSchema();
  if (next.length !== (more ? 1 : 0)) throw providerSchema();
  const href = more ? nextPage(attr(next[0], "href"), filters) : null;
  // Any other page than the next one would repeat or skip results.
  if (more && (href === null || pageOf(href, filters) !== pageNumber + 1)) throw providerSchema();
  return { venues, total, next: href };
}

function parseSuggest(body) {
  if (!Array.isArray(body)) throw providerSchema();
  const out = { venues: [], areas: [], cuisines: [] };
  for (const row of body) {
    if (!record(row) || !presentText(row.name) || typeof row.datatype !== "string") throw providerSchema();
    // A datatype that was not observed is skipped; one that was must be complete.
    if (row.datatype === "AreaRestaurant") {
      if (!Number.isSafeInteger(row.id_in_datatype) || row.id_in_datatype <= 0) throw providerSchema();
      const venue = restaurant(row.url);
      if (row.sub_name !== undefined && typeof row.sub_name !== "string") throw providerSchema();
      // "[Tokyo] Higashi Ginza Sta. / Sushi"
      const [, station = null, genres = ""] = /^\[[^\]]+\] (.+?)(?: \/ (.+))?$/.exec(text(row.sub_name)) ?? [];
      if (String(row.id_in_datatype) !== venue.id) throw providerSchema();
      out.venues.push({ id: venue.id, name: text(row.name), url: venue.url, area: venue.area, station, cuisines: categories(genres) });
    } else if (row.datatype === "Prefecture") {
      if (typeof row.pal !== "string" || !PREFECTURE.test(row.pal)) throw providerSchema();
      out.areas.push({ name: text(row.name), prefecture: row.pal, area: null });
    } else if (row.datatype === "RailroadStation") {
      if (typeof row.pal !== "string" || !PREFECTURE.test(row.pal) || ![row.LstPrf, row.LstAre].every((code, index) => typeof code === "string" && AREA_CODES[index].test(code))) throw providerSchema();
      out.areas.push({ name: text(row.name), prefecture: row.pal, area: [row.pal, row.LstPrf, row.LstAre].join("/") });
    } else if (row.datatype === "Genre2") {
      if (typeof row.site_name !== "string" || !CUISINE.test(row.site_name)) throw providerSchema();
      out.cuisines.push({ name: text(row.name), cuisine: row.site_name });
    }
  }
  // An answer longer than the suggestion list that was verified is refused, not cut.
  if (Object.values(out).some((list) => list.length > SUGGEST_LIMIT)) throw providerSchema();
  return out;
}

/** The Restaurant of the page's JSON-LD, also inside an `@graph`: exactly one, and it is the page's own. */
function restaurantSchema(html, url) {
  const found = [];
  const visit = (value) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!record(value)) return;
    if (value["@graph"] !== undefined) visit(value["@graph"]);
    if (value["@type"] === "Restaurant") found.push(value);
  };
  for (const [, tag, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (attr(`<script ${tag}>`, "type")?.toLowerCase() !== "application/ld+json") continue;
    try {
      visit(JSON.parse(body));
    } catch {
      // A block that is not JSON is not read.
    }
  }
  if (found.length !== 1 || found[0]["@id"] !== url || !presentText(found[0].name)) throw providerSchema();
  return found[0];
}

// The restaurant page's information table, one cell per row label.
function detailRows(html) {
  const rows = {};
  for (const table of elements(html, "rstinfo-table__table").map((item) => item.html)) {
    // Rows are split at their opening tag, because the page does not always close one.
    for (const row of table.split(/<tr\b[^>]*>/i).slice(1)) {
      const head = /<th\b[^>]*>([\s\S]*?)<\/th>/.exec(row);
      const cell = /<td\b[^>]*>([\s\S]*?)<\/td>/.exec(row);
      const label = head && text(head[1]).toLowerCase();
      if (label && cell && !Object.hasOwn(rows, label)) rows[label] = cell[1];
    }
  }
  return rows;
}

function parseDetail(html, venue) {
  const canonical = [...html.matchAll(/<link\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => attr(tag, "rel")?.split(/\s+/).includes("canonical"))
    .map((tag) => attr(tag, "href"));
  if (canonical.length !== 1 || canonical[0] !== venue.url) throw providerSchema();
  const schema = restaurantSchema(html, venue.url);
  const rows = detailRows(withoutScripts(html));
  const cell = (label) => rows[label.toLowerCase()];
  const rowText = (label) => (cell(label) === undefined ? null : text(cell(label)));
  const name = text(schema.name);
  const listed = rowText("Restaurant name");
  if (listed !== null && listed !== name) throw providerSchema();

  const rating = schema.aggregateRating == null ? {} : schema.aggregateRating;
  if (!record(rating)) throw providerSchema();
  const geo = schema.geo == null ? {} : schema.geo;
  if (!record(geo)) throw providerSchema();
  const [latitude, longitude] = [number(geo.latitude, /^-?\d+(?:\.\d+)?$/), number(geo.longitude, /^-?\d+(?:\.\d+)?$/)];
  if ((latitude !== null && Math.abs(latitude) > 90) || (longitude !== null && Math.abs(longitude) > 180)) throw providerSchema();

  const [address] = cell("Address") === undefined ? [] : elements(cell("Address"), "rstinfo-table__address").map((item) => text(item.html));
  if (cell("Address") !== undefined && address === undefined) throw providerSchema();
  const access = cell("Transportation");
  const paragraphs = access === undefined ? [] : [...access.replace(/<br\s*\/?>/gi, "\n").matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)].flatMap((match) => match[1].split("\n").map(text)).filter(Boolean);
  const hours = cell("Business hours") === undefined ? [] : elements(cell("Business hours"), "rstinfo-table__business-item").map((item) => {
    const [days] = elements(item.html, "rstinfo-table__business-title").map((entry) => text(entry.html));
    const times = elements(item.html, "rstinfo-table__business-dtl-text").map((entry) => text(entry.html));
    return [days, times.join(", ")].filter(Boolean).join(": ");
  });

  return {
    id: venue.id,
    name,
    url: venue.url,
    area: venue.area,
    timezone,
    latitude,
    longitude,
    cuisines: rowText("Categories") === null ? [] : categories(rowText("Categories")),
    rating: number(rating.ratingValue, /^\d+(?:\.\d+)?$/),
    reviewCount: number(rating.ratingCount ?? rating.reviewCount, /^[\d,]+$/),
    budget: budget(cell("Average price") ?? "", DETAIL_MEAL),
    address: address ?? null,
    transportation: paragraphs.length ? paragraphs : rowText("Transportation"),
    businessHours: hours.length ? hours : rowText("Business hours"),
    reservation: rowText("Reservation availability"),
  };
}

async function searchVenues(args) {
  const query = args.query?.trim() || null;
  if (query === null && args.query !== undefined) throw invalid("--query must not be blank");

  if (args.area === undefined) {
    if (args.cuisine !== undefined || args.cursor !== undefined) throw invalid("--cuisine and --cursor narrow an --area listing");
    if (query === null) throw missing("--query is required for a Tabelog keyword search");
    const { venues, areas, cuisines } = parseSuggest(await readSuggest(query));
    return { source: "suggest", venues, count: venues.length, limit: SUGGEST_LIMIT, areas, cuisines, limitations: SEARCH_LIMITATIONS };
  }

  if (!AREA.test(args.area)) throw invalid("--area must be an area a keyword search returned, such as tokyo/A1301/A130101");
  if (args.cuisine !== undefined && !CUISINE.test(args.cuisine)) throw invalid("--cuisine must be a Tabelog cuisine key such as sushi");
  // A cuisine path and a keyword together were not verified.
  if (args.cuisine !== undefined && query !== null) throw invalid("--cuisine and --query narrow a listing one at a time");
  const filters = { area: args.area.split("/"), cuisine: args.cuisine ?? null, query };
  let url = firstPage(filters);
  if (args.cursor !== undefined) {
    url = decodeCursor(args.cursor, filters);
    // The checksum is not a signature, so the link inside is checked again.
    if (nextPage(url, filters) === null) throw invalid(CURSOR);
  }
  const { venues, total, next } = parseListing(await readPage(url), filters, pageOf(url, filters));
  return {
    source: "listing",
    venues,
    count: venues.length,
    limit: LISTING_PAGE,
    totalCount: total,
    hasMore: next !== null,
    nextCursor: next === null ? null : encodeCursor(filters, next),
    limitations: SEARCH_LIMITATIONS,
  };
}

function venueSelector(args) {
  try {
    return parseShop({ shop: args.url.trim() });
  } catch {
    throw invalid("--url must be a Tabelog restaurant URL");
  }
}

async function getVenue(args) {
  const shop = venueSelector(args);
  return { venue: parseDetail(await readPage(shop.url, { absent: true }), restaurant(shop.url)) };
}

async function searchAvailability(args) {
  const shop = { ...venueSelector(args), partySize: Number(args.party), timezone };
  const target = availabilityTarget(args);
  // No config directory: no saved session is read, and the Japanese vacancy fallback that needs one is never made.
  let answer;
  try {
    answer = await availability(shop, target, { context: createContext() });
  } catch (err) {
    throw failedRequest(err) ? providerFailure() : providerSchema();
  }
  // A date outside the calendar, and a partial read that found nothing, have not answered for the date.
  if (answer.status !== "ok" || (answer.coverage === "partial" && !answer.slots.length)) throw availabilityIncomplete();
  const slots = answer.slots
    .filter((slot) => inWindow(target, slot.seconds))
    .map((slot) => ({
      date: target.date,
      time: fmtClock(slot.seconds),
      timezone,
      epoch: slot.epoch,
      course: null,
      mode: null,
      price: null,
      cancellationFee: null,
      meal: null,
      url: shop.url,
    }));
  // A partial read's slots are real seats; its coverage says what is missing.
  return {
    date: target.date,
    party: target.partySize,
    coverage: answer.coverage ?? "full",
    ...(answer.coverageDetail && { coverageDetail: answer.coverageDetail }),
    slots,
  };
}

/** Read-only handlers in the shape `src/operations.mjs` routes per provider. */
export const operations = {
  "venues.search": {
    options: { query: "string", area: "string", cuisine: "string", cursor: "string" },
    limitations: SEARCH_LIMITATIONS,
    run: searchVenues,
  },
  "venues.get": {
    options: { url: "string" },
    oneOf: ["url"],
    limitations: [CATALOGUE_LIMITATION],
    run: getVenue,
  },
  "availability.search": {
    options: { url: "string", date: "string", party: "string", after: "string", before: "string" },
    required: ["date", "party"],
    oneOf: ["url"],
    limitations: [AVAILABILITY_LIMITATION],
    run: searchAvailability,
  },
};
