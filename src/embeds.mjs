// Discord payloads. One place for the slot and booking embeds so the alert and
// the confirmation cannot drift apart.
import { embed, COLORS } from "./notify.mjs";
import { PROVIDERS } from "./providers.mjs";
import { fmtClock, humanDate, weekday } from "./time.mjs";

const footer = (shop) => `${PROVIDERS[shop.provider].label} · SeatGoblin`;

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
  return ["A table just opened.", PROVIDERS[shop.provider].alertHint].filter(Boolean).join(" ");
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
    footer: footer(shop),
  });
}

/** An amount in the provider's currency, or as given when it is not a number. */
function money(value, provider) {
  const n = Number(value);
  const currency = PROVIDERS[provider].currency;
  if (!Number.isFinite(n) || !currency) return String(value);
  return n.toLocaleString("en-US", { style: "currency", currency, minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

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
      { name: "Price", value: `${money(offer.price, offer.shop.provider)} (was ${money(offer.originalPrice, offer.shop.provider)})`, inline: true },
      { name: "Pickup window", value: `${offer.pickupDate} · ${offer.pickupWindow} (${offer.shop.timezone})` },
    ],
    footer: footer(offer.shop),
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

function reservationId(result) {
  const r = result.reservation || {};
  return r.id || r.reservation_id || r.confirmation_id || null;
}

export function bookingEmbed({ shop, slot, summary = {}, result = {}, image }) {
  const date = summary.date || slot.date;
  const time = summary.time || slot.time;
  const direct = result.url || null;
  const url = direct || PROVIDERS[shop.provider].reservationsUrl || null;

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
  if (summary.price != null && summary.price !== "") fields.push({ name: "Price", value: money(summary.price, shop.provider), inline: true });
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
    footer: footer(shop),
  });
}

export function bookingButtons(url, label) {
  if (!url) return undefined;
  const text = label || (url.includes("/account/") || url.includes("/mypage") ? "Your reservations" : "View reservation");
  return [{ type: 1, components: [{ type: 2, style: 5, label: text, url }] }];
}