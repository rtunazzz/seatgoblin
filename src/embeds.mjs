// Notification messages, rendered per target by notify.mjs. One place for every
// alert, confirmation and checkout notice so they cannot drift apart: the title
// says where and when, the description leads with what happened, and the
// colour (COLORS) says what it means.
import { money } from "./money.mjs";
import { clip, embed, COLORS } from "./notify.mjs";
import { PROVIDERS } from "./providers.mjs";
import { epochAt, fmtClock, humanDate, isCalendarDate, validClock } from "./time.mjs";

const footer = (shop) => `${PROVIDERS[shop.provider].label} · ${shop.timezone} time`;

const shopName = (shop) => shop.name || shop.shop;

const relative = (epoch) => `<t:${epoch}:R>`;

/** "Sun, Dec 20 · 19:30". */
const when = (date, time, timezone) => `${humanDate(date, timezone)} · ${time}`;

/** "2", or "1 or 2" when several sizes fit the same seating. */
export function partyText(slot, shop) {
  const list = [...new Set(slot.parties?.length ? slot.parties : [slot.party || shop.partySize])].sort((a, b) => a - b);
  if (list.length <= 1) return String(list[0] ?? shop.partySize);
  if (list.length === 2) return `${list[0]} or ${list[1]}`;
  return `${list[0]}–${list.at(-1)}`;
}

const trim = (value, max) => clip(String(value).replace(/\s+/g, " ").trim(), max);

/** The message text of an error, without the "Error: " a String() adds. */
export const errorText = (err) => trim(err?.message ?? err, 1000);

/** A target's time window as text, or null when it has none. */
export function clockWindow({ after, before }) {
  if (before && after) return `${after}–${before}`;
  if (before) return `before ${before}`;
  if (after) return `from ${after}`;
  return null;
}

function windowText(shop, date) {
  const target = shop.targets.find((t) => t.date === date);
  return target ? clockWindow(target) : null;
}

// A seating whose checkout was tried stays a warning of its own: it is never
// folded into a list of fresh openings.
const warning = (slot) => slot.attempted || slot.unknown;

// Every party of the seating came back after being gone, or only some did.
const reopened = (slot) => slot.reopenedKeys.length === slot.keys.length;
const partlyReopened = (slot) => slot.reopenedKeys.length > 0 && !reopened(slot);

/**
 * Slots as Discord alerts: one per shop, mode, and new or reopened, with every
 * warning or partly reopened slot on its own. `slots` is sorted by time, so
 * each group leads with its earliest.
 */
export function groupSlots(slots) {
  const groups = new Map();
  for (const slot of slots) {
    const key =
      warning(slot) || partlyReopened(slot)
        ? slot
        : `${slot.shop.provider}:${slot.shop.shop}:${slot.mode === "waitlist"}:${reopened(slot)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(slot);
  }
  return [...groups.values()];
}

function status(slot) {
  const [label, detail] = slot.unknown
    ? [
        "Payment outcome unknown",
        "This paid checkout may have created a reservation or payment. Automatic booking is paused; use the booking link to check.",
      ]
    : slot.attempted
      ? ["Checkout not confirmed", "Checkout was not confirmed; availability is unknown. Use the booking link to check."]
      : [slot.mode === "waitlist" ? "Waitlist seat" : "New table", PROVIDERS[slot.shop.provider].alertHint];
  // A seating that was gone and came back says so, without hiding a checkout
  // warning; when only some parties came back, it names them.
  if (partlyReopened(slot)) {
    const parties = slot.reopenedKeys.map((key) => Number(key.split("|")[3]));
    return [`**${label}** · available again for party of ${partyText({ parties }, slot.shop)}`, detail];
  }
  if (!reopened(slot)) return [`**${label}**`, detail];
  return [label === "New table" ? "**Available again**" : `**Available again** · ${label}`, detail];
}

function slotColor(slot) {
  if (slot.unknown) return COLORS.action;
  return slot.attempted || slot.mode === "waitlist" ? COLORS.warn : COLORS.slot;
}

/** What a list line says about its slots beyond the time. */
const extras = (slot) =>
  [`party of ${partyText(slot, slot.shop)}`, slot.meal, slot.note && trim(slot.note, 120)].filter(Boolean).join(" · ");

// A list stays well inside one message's 6000 characters, with room for the
// other alerts batched beside it.
const LIST_CHARS = 3000;

/** One line per date and set of extras: "19:30 · [20:15](url) — party of 2 · dinner". */
function slotList(slots, url) {
  const rows = new Map();
  for (const slot of slots) {
    const detail = extras(slot);
    const key = `${slot.date}\n${detail}`;
    if (!rows.has(key)) rows.set(key, { date: slot.date, detail, slots: [] });
    rows.get(key).slots.push(slot);
  }
  const lines = [];
  let length = -1;
  let shown = 0;
  let date = null;
  for (const row of rows.values()) {
    const [first] = row.slots;
    const head = row.date === date ? "" : `**${humanDate(row.date, first.shop.timezone)}** · ${relative(first.epoch)}\n`;
    // A row too long for what is left keeps the times that fit; later, shorter rows still get their turn.
    const times = [];
    for (const slot of row.slots) {
      const time = slot.url && slot.url !== url ? `[${fmtClock(slot.seconds)}](${slot.url})` : fmtClock(slot.seconds);
      if (length + 1 + `${head}${[...times, time].join(" · ")} — ${row.detail}`.length > LIST_CHARS) break;
      times.push(time);
    }
    if (!times.length) continue;
    const text = `${head}${times.join(" · ")} — ${row.detail}`;
    lines.push(text);
    length += 1 + text.length;
    date = row.date;
    shown += times.length;
  }
  if (shown < slots.length) lines.push(`…and ${slots.length - shown} more; the shop page lists them all.`);
  return lines.join("\n");
}

/** Where a group's alert links: the slot's own page, or the shop's when the slots differ. */
function groupUrl(slots) {
  const [first] = slots;
  const own = slots.every((slot) => slot.url === first.url) && first.url;
  return own || PROVIDERS[first.shop.provider].shopUrl(first.shop);
}

/** The alert for one group from `groupSlots`. */
export function slotEmbed(slots, image) {
  const [first] = slots;
  const shop = first.shop;
  const time = fmtClock(first.seconds);
  const waitlist = first.mode === "waitlist";
  const [headline, detail] = status(first);
  const fields = [];

  if (slots.length === 1) {
    if (first.meal) fields.push({ name: "Service", value: first.meal, inline: true });
    const window = windowText(shop, first.date);
    if (window) fields.push({ name: "Window", value: window, inline: true });
    if (first.note) fields.push({ name: "Details", value: trim(first.note, 500) });
    return embed({
      title: trim(
        `${shopName(shop)} — ${when(first.date, time, shop.timezone)} · party of ${partyText(first, shop)}${waitlist ? " · waitlist" : ""}`,
        256,
      ),
      url: groupUrl(slots),
      description: [`${headline} · ${relative(first.epoch)}`, detail].filter(Boolean).join("\n"),
      color: slotColor(first),
      image,
      fields,
      footer: footer(shop),
    });
  }

  const url = groupUrl(slots);
  const dates = new Set(slots.map((slot) => slot.date));
  const what = `${waitlist ? "waitlist seats" : "tables"}${reopened(first) ? " available again" : ""}`;
  return embed({
    title: trim(
      `${shopName(shop)} — ${slots.length} ${what} ${dates.size === 1 ? "on" : "from"} ${humanDate(first.date, shop.timezone)}`,
      256,
    ),
    url,
    description: [detail, slotList(slots, url)].filter(Boolean).join("\n\n"),
    color: slotColor(first),
    image,
    footer: footer(shop),
  });
}

/** A link button, or null when Discord would refuse its URL. */
export function linkButton(label, url) {
  if (!/^https?:\/\//.test(url || "") || url.length > 512) return null;
  return { type: 2, style: 5, label: trim(label, 80), url };
}

/** The book button for each slot group, named by shop when the batch has several. */
export function slotButtons(groups) {
  const shops = new Set(groups.map(([slot]) => `${slot.shop.provider}:${slot.shop.shop}`));
  return groups.map((slots) => {
    const [first] = slots;
    const url = groupUrl(slots);
    const name = shopName(first.shop);
    if (slots.length > 1) return linkButton(`Book at ${name}`, url);
    const time = `${humanDate(first.date, first.shop.timezone).replace(/^\w+, /, "")} ${fmtClock(first.seconds)}`;
    return linkButton(shops.size > 1 ? `${name} · ${time}` : `Book ${time}`, url);
  });
}

function priceText(offer) {
  const { currency } = PROVIDERS[offer.shop.provider];
  const off = Math.round((1 - Number(offer.price) / Number(offer.originalPrice)) * 100);
  const now = `**${money(offer.price, currency)}**`;
  return off > 0 && off < 100 ? `${now}, was ${money(offer.originalPrice, currency)} (−${off}%)` : now;
}

/** When an offer's pickup window closes, in unix seconds, or null when its date or time can't be read. */
export function offerEnds(offer) {
  const end = /(\d{2}:\d{2})\s*$/.exec(offer.pickupWindow ?? "")?.[1];
  return isCalendarDate(offer.pickupDate) && validClock(end)
    ? Math.floor(epochAt(offer.pickupDate, end, offer.shop.timezone) / 1000)
    : null;
}

function pickupText(offer) {
  const tz = offer.shop.timezone;
  const start = /^(\d{2}:\d{2})/.exec(offer.pickupWindow)?.[1];
  const window = offer.pickupWindow.replace(/\s*-\s*/, "–");
  if (!isCalendarDate(offer.pickupDate)) return `${offer.pickupDate} · ${window}`;
  const day = `${humanDate(offer.pickupDate, tz)} · ${window}`;
  return validClock(start) ? `${day}\n${relative(Math.floor(epochAt(offer.pickupDate, start, tz) / 1000))}` : day;
}

/** An offer's shop and name, the shop once when the name already starts with it. */
function offerTitle({ vendor, name }, separator) {
  const [shop, item] = [vendor, name].map((text) => text.toLowerCase());
  const named = item.startsWith(shop) && !/^[\p{L}\p{N}]/u.test(item.slice(shop.length));
  return named ? name : `${vendor}${separator}${name}`;
}

export function offerEmbed(offer) {
  return embed({
    title: trim(offerTitle(offer, ": "), 256),
    url: offer.url,
    description:
      offer.change === "restock" ? `**Restocked** · ${offer.previous} → ${offer.stock} left` : `**New offer** · ${offer.stock} left`,
    color: COLORS.slot,
    image: offer.image,
    fields: [
      { name: "Price", value: priceText(offer), inline: true },
      { name: "Pickup", value: pickupText(offer), inline: true },
    ],
    footer: footer(offer.shop),
  });
}

export const offerButton = (offer) => linkButton(offerTitle(offer, " · "), offer.url);

function reservationId(result) {
  const r = result.reservation || {};
  return r.id || r.reservation_id || r.confirmation_id || null;
}

/**
 * A checkout event for one seating: "Payment failed — Ginza X", with the
 * seating it concerns on the first line. `time` is the shop's HH:MM.
 */
export function noticeEmbed({ shop, date, time, party, epoch, title, description, color, url, fields, image }) {
  const seating = [
    date && time ? `**${when(date, time, shop.timezone)}**` : date,
    party ? `party of ${party}` : null,
    epoch ? relative(epoch) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return embed({
    title: trim(`${title} — ${shopName(shop)}`, 256),
    url: url === undefined ? PROVIDERS[shop.provider].shopUrl(shop) : url,
    description: [seating, description].filter(Boolean).join("\n"),
    color,
    image,
    fields,
    footer: footer(shop),
  });
}

export function bookingEmbed({ shop, slot, summary = {}, result = {}, image }) {
  const date = summary.date || slot.date;
  const time = summary.time || slot.time;
  const fields = [];
  const id = reservationId(result);
  if (id) fields.push({ name: "Reservation", value: String(id), inline: true });
  if (summary.price != null && summary.price !== "")
    fields.push({ name: "Price", value: money(summary.price, PROVIDERS[shop.provider].currency), inline: true });
  if (summary.card && summary.card !== "none on file") fields.push({ name: "Card", value: summary.card, inline: true });
  if (summary.course) fields.push({ name: "Course", value: trim(summary.course, 250) });
  if (summary.cancelPolicy) fields.push({ name: "Cancellation", value: trim(summary.cancelPolicy, 500) });

  return noticeEmbed({
    shop,
    date,
    time,
    party: summary.party || partyText(slot, shop),
    epoch: slot.epoch,
    title: "Booked",
    description: "**Reservation confirmed.**",
    color: COLORS.booked,
    url: PROVIDERS[shop.provider].reservationsUrl || PROVIDERS[shop.provider].shopUrl(shop),
    fields,
    image,
  });
}

export function bookingButton(url) {
  return linkButton(url?.includes("/account/") || url?.includes("/mypage") ? "Your reservations" : "View reservation", url);
}
