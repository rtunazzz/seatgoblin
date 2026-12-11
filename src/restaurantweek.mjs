// RestaurantWeek availability, anonymous and read-only. The festival publishes
// its catalog through a GraphQL API that needs no account. A restaurant's catalog
// row is per edition, so the current edition's catalog is what names it: no row
// means "not published yet", never "sold out". A slot counts only when the answer
// lists the watched party size. No voucher, no reservation.
import { epochAt, fmtClock } from "./time.mjs";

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
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`RestaurantWeek HTTP ${res.status}`);
  // Most failures are HTTP 200 with an errors array, so the status alone proves nothing.
  if (Array.isArray(body?.errors) && body.errors.length) {
    throw new Error(`RestaurantWeek: ${body.errors[0]?.message || "GraphQL error"}`);
  }
  if (!body?.data || typeof body.data !== "object") throw new Error("unexpected RestaurantWeek response");
  return body.data;
}

const catalogRows = new Map();

/**
 * The restaurant's row in the current edition's catalog, or null when it is not
 * published there yet. The edition is looked up, never assumed. A row is kept for
 * a minute; a missing one is asked for again on the next check, because the
 * catalog fills in before the sale.
 */
function catalogRow(slug) {
  const kept = catalogRows.get(slug);
  if (kept && Date.now() - kept.at < EDITION_TTL_MS) return kept.promise;
  const promise = (async () => {
    const data = await gql(EDITION);
    const edition = data.currentFestivalEdition?.id;
    if (typeof edition !== "string") throw new Error("unexpected RestaurantWeek edition payload");

    let after = null;
    do {
      const page = (await gql(CATALOG, { edition, after })).festivalEditionRestaurants;
      if (!Array.isArray(page?.nodes)) throw new Error("unexpected RestaurantWeek catalog payload");
      const row = page.nodes.find((item) => item.restaurant?.slug === slug);
      if (row) {
        if (typeof row.id !== "string") throw new Error("unexpected RestaurantWeek catalog payload");
        return row;
      }
      after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    return null;
  })();
  const entry = { at: Date.now(), promise };
  catalogRows.set(slug, entry);
  promise.then(
    (row) => {
      if (!row) catalogRows.delete(slug);
    },
    () => {
      if (catalogRows.get(slug) === entry) catalogRows.delete(slug);
    },
  );
  return promise;
}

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
      epoch: Math.floor(epochAt(date, fmtClock(row.slot * 60), timezone) / 1000),
      seconds: row.slot * 60,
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
const slotRequests = new Map();

function slotGrid(fer, date) {
  const key = `${fer}|${date}`;
  if (!slotRequests.has(key)) {
    const promise = gql(SLOTS, { fer, date }).then((data) => {
      if (!Array.isArray(data.slots)) throw new Error("unexpected RestaurantWeek slots payload");
      return data.slots;
    });
    slotRequests.set(key, promise);
    const clear = () => slotRequests.delete(key);
    promise.then(clear, clear);
  }
  return slotRequests.get(key);
}

export async function availability(shop, target) {
  const row = await catalogRow(shop.shop);
  if (!row) return { status: "ok", slots: [] };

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
