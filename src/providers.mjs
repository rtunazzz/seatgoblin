// Provider registry. One entry per platform; adding a platform touches this
// map and its own module, nothing else. `booking` present means the platform
// can be auto-booked (book.mjs owns the TableCheck-specific implementation).
import * as tablecheck from "./tablecheck.mjs";
import * as tabelog from "./tabelog.mjs";
import * as pocketconcierge from "./pocketconcierge.mjs";
import * as hotpepper from "./hotpepper.mjs";
import * as resy from "./resy.mjs";
import * as dishcult from "./dishcult.mjs";
import * as restaurantweek from "./restaurantweek.mjs";
import * as nesnezeno from "./nesnezeno.mjs";

// A pasted URL decides the platform. Bare strings still default to tablecheck.
const HOSTS = [
  [/(^|\.)tablecheck\.com$/i, "tablecheck"],
  [/(^|\.)tabelog\.com$/i, "tabelog"],
  [/(^|\.)pocket-concierge\.jp$/i, "pocketconcierge"],
  [/(^|\.)hotpepper\.jp$/i, "hotpepper"],
  [/(^|\.)resy\.com$/i, "resy"],
  [/(^|\.)dishcult\.com$/i, "dishcult"],
  [/(^|\.)restaurant-week\.cz$/i, "restaurantweek"],
  [/(^|\.)nesnezeno\.eco$/i, "nesnezeno"],
];

/** The provider a shop URL belongs to, or null when it is not a URL we know. */
export function detectProvider(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  return HOSTS.find(([re]) => re.test(url.hostname))?.[1] || null;
}

// What a platform can answer at watch time. A filter is rejected at config time
// when the provider cannot evaluate it.
export const FEATURES = {
  tablecheck: { meal: true },
  tabelog: { minPollSeconds: 120 },
  pocketconcierge: { meal: true, price: true, waitlist: true },
  hotpepper: { seats: true },
  resy: { waitlist: true },
  dishcult: {},
  restaurantweek: {},
  nesnezeno: { price: true, minPollSeconds: 60 },
};

const TABLE_CHECK_URL = /^https?:\/\/(?:www\.)?tablecheck\.com\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?shops\/([a-z0-9][a-z0-9-]*)(?:[/?#]|$)/i;
const TABLE_CHECK_HUB_URL = /^https?:\/\/(?:www\.)?tablecheck\.com\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?([a-z0-9][a-z0-9-]*)\/reserve\/landing\/?(?:[?#].*)?$/i;

export const PROVIDERS = {
  tablecheck: {
    parseShop(raw) {
      if (!raw.shop || typeof raw.shop !== "string") throw new Error("shop is required (the TableCheck slug or shop URL)");
      const fromUrl = TABLE_CHECK_URL.exec(raw.shop.trim()) || TABLE_CHECK_HUB_URL.exec(raw.shop.trim());
      if (fromUrl) return { shop: fromUrl[2].toLowerCase(), locale: fromUrl[1]?.toLowerCase() };
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(raw.shop.trim())) {
        throw new Error(`shop "${raw.shop}" is not a TableCheck slug or tablecheck.com shop URL`);
      }
      return { shop: raw.shop.trim().toLowerCase() };
    },
    shopUrl: (shop) => shop.v2Url || tablecheck.shopUrl(shop.shop, shop.locale),
    async availability(shop, target, { hubContext = tablecheck.createTableCheckContext() } = {}) {
      const result = await tablecheck.fetchTimetable({
        shop: shop.shop,
        locale: shop.locale,
        date: target.date,
        partySize: shop.partySize,
      });
      if (result.status === "disabled") return tablecheck.fetchHubAvailability(shop, target, { context: hubContext });
      if (result.status !== "ok") return { status: result.status, slots: [] };
      return { status: "ok", slots: tablecheck.openSlots(result.slots, target.date) };
    },
    booking: true,
  },
  tabelog,
  pocketconcierge,
  hotpepper,
  resy,
  // A platform whose venues sit in one timezone lends it to shops that name none.
  dishcult: { ...dishcult, timezone: "Europe/Prague" },
  restaurantweek: { ...restaurantweek, timezone: "Europe/Prague" },
  nesnezeno,
};