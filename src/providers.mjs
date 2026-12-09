// Provider registry. One entry per platform; adding a platform touches this
// map and its own module, nothing else.
import * as tablecheck from "./tablecheck.mjs";
import * as tabelog from "./tabelog.mjs";
import * as pocketconcierge from "./pocketconcierge.mjs";
import * as hotpepper from "./hotpepper.mjs";

export const PROVIDERS = {
  tablecheck: {
    parseShop(raw) {
      if (!raw.shop || typeof raw.shop !== "string") throw new Error("shop is required (the TableCheck slug)");
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(raw.shop)) throw new Error(`shop "${raw.shop}" does not look like a TableCheck slug`);
      return { shop: raw.shop };
    },
    shopUrl: (shop) => tablecheck.shopUrl(shop.shop, shop.locale),
    async availability(shop, target) {
      const result = await tablecheck.fetchTimetable({
        shop: shop.shop,
        locale: shop.locale,
        date: target.date,
        partySize: shop.partySize,
      });
      if (result.status !== "ok") return { status: result.status, slots: [] };
      return { status: "ok", slots: tablecheck.openSlots(result.slots, target.date) };
    },
  },
  tabelog,
  pocketconcierge,
  hotpepper,
};