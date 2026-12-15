// RestaurantWeek availability, anonymous and read-only. The festival publishes
// its catalog through a GraphQL API that needs no account. A restaurant's catalog
// row is per edition, so the current edition's catalog is what names it: no row
// means "not published yet", never "sold out". A slot counts only when the answer
// lists the watched party size. No voucher, no reservation.
import { memoAsync, memoCycle, readJson } from "./http.mjs";
import { fmtClock, slotTime } from "./time.mjs";

export const label = "RestaurantWeek";
export const hosts = /(^|\.)restaurant-week\.cz$/i;
export const features = { link: true };
// Every venue is in Prague; a shop that names no timezone takes it.
export const timezone = "Europe/Prague";

const API = "https://api.restaurant-week.cz/graphql";
const SITE = "https://restaurant-week.cz";
const SLUG = /^[a-z0-9][a-z0-9-]*$/i;
const EDITION_TTL_MS = 60_000;

const EDITION = "query { currentFestivalEdition(code: rw) { id } }";
// No region_id: it searches every region, where an explicit null finds nothing.
const CATALOG = `query ($edition: ID!, $after: String) {
  festivalEditionRestaurants(festival_edition_id: $edition, first: 150, after: $after) {
    pageInfo { endCursor hasNextPage }
    nodes { id reservationFeeUnitPrice restaurant { slug } }
  }
}`;
const SLOTS = `query ($fer: ID!, $date: Date!) {
  slots(reservables: [{ id: $fer, type: FestivalEditionRestaurant }], dates: { startsOn: $date, endsOn: $date }) {
    date slot price primeTimeFee voucherRequired runningOut sizes
  }
}`;

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the RestaurantWeek restaurant slug or URL)");
  const value = String(raw.shop).trim();
  const path = /^https?:\/\//i.test(value) ? new URL(value).pathname : "";
  const slug = SLUG.test(value) ? value : /^\/([a-z0-9][a-z0-9-]*)\/?$/i.exec(path)?.[1];
  if (!slug) throw new Error(`shop "${raw.shop}" is not a RestaurantWeek restaurant slug or restaurant-week.cz URL`);
  return { shop: slug };
}

export function shopUrl(shop) {
  return `${SITE}/${shop.shop}`;
}

/** The frontend's own booking link for one date, slot, and party. */
export function slotUrl(shop, date, minutes, partySize) {
  const params = { date, slot: String(minutes), peopleCount: String(partySize) };
  return `${shopUrl(shop)}?${new URLSearchParams(params)}`;
}

async function gql(query, variables) {
  const res = await fetch(API, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await readJson(res, "RestaurantWeek");
  // Most failures are HTTP 200 with an errors array, so the status alone proves nothing.
  if (Array.isArray(body?.errors) && body.errors.length) {
    throw new Error(`RestaurantWeek: ${body.errors[0]?.message || "GraphQL error"}`);
  }
  if (!body?.data || typeof body.data !== "object") throw new Error("unexpected RestaurantWeek response");
  return body.data;
}

/**
 * The restaurant's row in the current edition's catalog, or null when it is not
 * published there yet. The edition is looked up, never assumed. A row is kept for
 * a minute; a missing one is asked for again on the next cycle, because the
 * catalog fills in before the sale.
 */
const catalogRow = memoAsync(
  async (slug) => {
    const data = await gql(EDITION);
    const edition = data.currentFestivalEdition?.id;
    if (typeof edition !== "string") throw new Error("unexpected RestaurantWeek edition payload");

    // A truncated catalog must fail, not read as "not published": that empty
    // answer would mark the restaurant's slots gone.
    let after = null;
    const cursors = new Set();
    do {
      const page = (await gql(CATALOG, { edition, after })).festivalEditionRestaurants;
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean") {
        throw new Error("unexpected RestaurantWeek catalog payload");
      }
      const row = page.nodes.find((item) => item.restaurant?.slug === slug);
      if (row) {
        if (typeof row.id !== "string") throw new Error("unexpected RestaurantWeek catalog payload");
        return row;
      }
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      if (page.pageInfo.hasNextPage && (typeof after !== "string" || !after || cursors.has(after))) {
        throw new Error("unexpected RestaurantWeek catalog pagination");
      }
      cursors.add(after);
    } while (after);
    return null;
  },
  { ttlMs: EDITION_TTL_MS, keep: Boolean },
);

const czk = (amount) => String(Number(amount));

/** The slots the answer supports for `partySize`; `slot` is minutes from local midnight. */
export function availabilitySlots(rows, { date, partySize, timezone, fee, url }) {
  const slots = [];
  for (const row of rows) {
    if (
      !Array.isArray(row.sizes) ||
      !Number.isInteger(row.slot) ||
      row.date !== date ||
      row.slot < 0 ||
      row.slot >= 1440
    ) {
      throw new Error("unexpected RestaurantWeek slot payload");
    }
    if (!row.sizes.includes(partySize)) continue;

    const note = [];
    if (row.price > 0) note.push(`${czk(row.price)} CZK per guest`);
    if (row.primeTimeFee > 0) note.push(`+ ${czk(row.primeTimeFee)} CZK prime-time surcharge`);
    if (fee > 0) note.push(`+ ${czk(fee)} CZK reservation fee`);
    if (row.voucherRequired === true) note.push("voucher required");
    if (row.runningOut === true) note.push("running out");

    slots.push({
      ...slotTime(date, fmtClock(row.slot * 60), timezone),
      meal: null,
      mode: "instant",
      note: note.join(" · ") || null,
      url: url(date, row.slot),
    });
  }
  return slots.sort((a, b) => a.epoch - b.epoch);
}

// Party jobs run together and share the party-independent grid. Completed grids
// are not retained: the next poll must observe fresh inventory.
const grid = memoAsync(
  async (key, fer, date) => {
    const data = await gql(SLOTS, { fer, date });
    if (!Array.isArray(data.slots)) throw new Error("unexpected RestaurantWeek slots payload");
    return data.slots;
  },
  { ttlMs: 0 },
);
const slotGrid = (fer, date) => grid(`${fer}|${date}`, fer, date);

const UNPUBLISHED = "not in the current RestaurantWeek edition";

/** Per-cycle state: one catalog lookup per slug, shared by its dates and parties whether it finds a row, none, or fails. */
export function createContext() {
  return { catalogRow: memoCycle(catalogRow) };
}

export async function availability(shop, target, { context = createContext() } = {}) {
  const row = await context.catalogRow(shop.shop);
  // An unpublished restaurant says nothing about its seatings, so it cannot
  // mark a seen slot gone.
  if (!row) return { status: "ok", slots: [], coverage: "partial", coverageDetail: UNPUBLISHED };

  const rows = await slotGrid(row.id, target.date);
  return {
    status: "ok",
    slots: availabilitySlots(rows, {
      date: target.date,
      partySize: shop.partySize,
      timezone: shop.timezone,
      fee: row.reservationFeeUnitPrice,
      url: (date, minutes) => slotUrl(shop, date, minutes, shop.partySize),
    }),
  };
}
