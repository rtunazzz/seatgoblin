// Discord payloads. One place for the slot and booking embeds so the alert and
// the confirmation cannot drift apart.
import { embed, COLORS } from "./notify.mjs";
import { PROVIDERS } from "./providers.mjs";
import { fmtClock, humanDate, weekday } from "./time.mjs";

const LABELS = {
  tablecheck: "TableCheck",
  tabelog: "Tabelog",
  pocketconcierge: "Pocket Concierge",
  hotpepper: "Hot Pepper",
  resy: "Resy",
  dishcult: "Dish Cult",
  restaurantweek: "RestaurantWeek",
  nesnezeno: "Nesnězeno",
};

const providerLabel = (provider) => LABELS[provider] || provider;

// Where a signed-in user finds the booking when the provider gives no direct
// reservation URL. Resy's route comes from its own bundle; Pocket Concierge's
// member area is the Rails /mypage tree.
const RESERVATIONS = {
  resy: "https://resy.com/account/reservations",
  pocketconcierge: "https://www.pocket-concierge.jp/mypage/reservations",
};

const shopName = (shop) => shop.name || shop.shop;

/** "2", or "1 or 2" when several sizes fit the same seating. */
export function partyText(slot, shop) {
  const list = [...new Set(slot.parties?.length ? slot.parties : [slot.party || shop.partySize])].sort((a, b) => a - b);
  if (list.length <= 1) return String(list[0] ?? shop.partySize);
  if (list.length === 2) return `${list[0]} or ${list[1]}`;
  return `${list[0]}–${list.at(-1)}`;
}

const trim = (value, max) => {
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

function windowText(shop, date) {
  const target = shop.targets.find((t) => t.date === date);
  if (!target) return null;
  if (target.before && target.after) return `between ${target.after} and ${target.before}`;
  if (target.before) return `before ${target.before}`;
  if (target.after) return `after ${target.after}`;
  return null;
}

function slotDescription(slot, shop) {
  if (slot.unknown) {
    return "A previous paid checkout for this shop and date may have created a reservation or payment. Automatic booking is paused; use the booking link to check.";
  }
  if (slot.attempted) return "Checkout was not confirmed; availability is unknown. Use the booking link to check.";
  if (slot.mode === "waitlist") return "A waitlist seat just opened.";
  if (shop.provider === "tabelog") return "A table just opened. Sign in to Tabelog to finish the booking.";
  return "A table just opened.";
}

export function slotEmbed(slot, image) {
  const shop = slot.shop;
  const time = fmtClock(slot.seconds);
  const waitlist = slot.mode === "waitlist";
  const url = slot.url || PROVIDERS[shop.provider].shopUrl(shop);

  const fields = [
    {
      name: "Date",
      value: `${weekday(slot.date, shop.timezone)} ${slot.date} · <t:${slot.epoch}:R>`,
      inline: true,
    },
    { name: "Time", value: `${time} (${shop.timezone})`, inline: true },
  ];

  const window = windowText(shop, slot.date);
  if (window) fields.push({ name: "Window", value: window, inline: true });
  if (slot.meal) fields.push({ name: "Service", value: slot.meal, inline: true });
  if (slot.note) fields.push({ name: "Option", value: trim(slot.note, 200), inline: true });

  return embed({
    title: `${shopName(shop)}: ${humanDate(slot.date, shop.timezone)} ${time} — party of ${partyText(slot, shop)}${
      waitlist ? " (waitlist)" : ""
    }`,
    url,
    description: slotDescription(slot, shop),
    color: waitlist || slot.attempted || slot.unknown ? COLORS.warn : COLORS.slot,
    thumbnail: image ? { url: image } : undefined,
    fields,
    footer: `${providerLabel(shop.provider)} · SeatGoblin`,
  });
}

const czk = (value) => `${Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 })} CZK`;

export function offerEmbed(offer) {
  return embed({
    title: trim(`${offer.vendor}: ${offer.name}`, 256),
    url: offer.url,
    description: offer.change === "restock" ? `Offer restocked: ${offer.previous} → ${offer.stock} available.` : "A new discounted offer is available.",
    color: COLORS.slot,
    thumbnail: offer.image ? { url: offer.image } : undefined,
    fields: [
      { name: "Vendor", value: trim(offer.vendor, 1024), inline: true },
      { name: "Stock", value: `${offer.stock} available`, inline: true },
      { name: "Price", value: `${czk(offer.price)} (was ${czk(offer.originalPrice)})`, inline: true },
      { name: "Pickup window", value: `${offer.pickupDate} · ${offer.pickupWindow} (${offer.shop.timezone})` },
    ],
    footer: `${providerLabel(offer.shop.provider)} · SeatGoblin`,
  });
}

/** A link button per offer, up to Discord's five-button limit. */
export function offerButtons(found) {
  if (!found.length || found.length > 5 || found.some((item) => !item.url)) return undefined;
  return [{ type: 1, components: found.map((item) => ({ type: 2, style: 5, label: "View offer", url: item.url })) }];
}

/** A link button per slot, up to Discord's five-button limit. */
export function slotButtons(found) {
  if (!found.length || found.length > 5) return undefined;
  const components = found.map((slot) => ({
    type: 2,
    style: 5,
    label: fmtClock(slot.seconds),
    url: slot.url,
  }));
  if (components.some((c) => !c.url)) return undefined;
  return [{ type: 1, components }];
}

function priceText(summary, provider) {
  const price = summary.price;
  if (price == null || price === "") return null;
  const n = Number(price);
  if (!Number.isFinite(n)) return String(price);
  return provider === "resy" ? `$${n.toLocaleString("en-US")}` : `¥${n.toLocaleString("ja-JP")}`;
}

function reservationId(result) {
  const r = result.reservation || {};
  return r.id || r.reservation_id || r.confirmation_id || null;
}

export function bookingEmbed({ shop, slot, summary = {}, result = {}, image }) {
  const date = summary.date || slot.date;
  const time = summary.time || slot.time;
  const direct = result.url || null;
  const url = direct || RESERVATIONS[shop.provider] || null;

  const fields = [
    {
      name: "Date",
      value: `${weekday(date, shop.timezone)} ${date}${slot.epoch ? ` · <t:${slot.epoch}:R>` : ""}`,
      inline: true,
    },
    { name: "Time", value: `${time} (${shop.timezone})`, inline: true },
    { name: "Party", value: String(summary.party || partyText(slot, shop)), inline: true },
  ];

  if (summary.course) fields.push({ name: "Course", value: trim(summary.course, 250), inline: false });
  const price = priceText(summary, shop.provider);
  if (price) fields.push({ name: "Price", value: price, inline: true });
  if (summary.card && summary.card !== "none on file") fields.push({ name: "Card", value: summary.card, inline: true });
  const id = reservationId(result);
  if (id) fields.push({ name: "Reservation", value: String(id), inline: true });
  if (summary.cancelPolicy) fields.push({ name: "Cancellation", value: trim(summary.cancelPolicy, 500), inline: false });

  return embed({
    title: `Booked: ${shopName(shop)}`,
    url,
    description: `Reservation confirmed for ${date} at ${time}, party of ${summary.party || partyText(slot, shop)}.`,
    color: COLORS.booked,
    thumbnail: image ? { url: image } : undefined,
    fields,
    footer: `${providerLabel(shop.provider)} · SeatGoblin`,
  });
}

export function bookingButtons(url, label) {
  if (!url) return undefined;
  const text = label || (url.includes("/account/") || url.includes("/mypage") ? "Your reservations" : "View reservation");
  return [{ type: 1, components: [{ type: 2, style: 5, label: text, url }] }];
}