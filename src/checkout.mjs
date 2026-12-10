// HTTP checkout for the common TableCheck storefront.
// Creates the hold, reads the review form, tokenizes the card with GMO, and
// submits payment. The browser is only used when the gateway asks for 3-D Secure.
import { fetchTimetable, openSlots, shopUrl, USER_AGENT } from "./tablecheck.mjs";
import { gmoCard, tokenizeCard } from "./gmo.mjs";

const BASE = "https://www.tablecheck.com";

/* ------------------------------------------------------------------ cookies */

function splitSetCookie(header) {
  if (!header) return [];
  const out = [];
  let start = 0;
  for (let i = 0; i < header.length; i++) {
    if (header[i] === "," && /^\s*[A-Za-z0-9_!#$%&'*+.^`|~-]+=/.test(header.slice(i + 1))) {
      out.push(header.slice(start, i));
      start = i + 1;
    }
  }
  out.push(header.slice(start));
  return out;
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  update(res, requestUrl) {
    const raw = res.headers.getSetCookie?.() ?? splitSetCookie(res.headers.get("set-cookie"));
    const host = new URL(requestUrl).hostname;
    for (const line of raw) {
      const parts = line.split(";");
      const pair = parts.shift() || "";
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = host;
      let hostOnly = true;
      let path = "/";
      for (const attr of parts) {
        const [key, ...rest] = attr.trim().split("=");
        const val = rest.join("=");
        if (/^domain$/i.test(key) && val) {
          domain = val.replace(/^\./, "");
          hostOnly = false;
        } else if (/^path$/i.test(key) && val) {
          path = val;
        }
      }
      this.cookies.set(`${domain}|${path}|${name}`, { name, value, domain, path, hostOnly });
    }
  }

  header(url) {
    const host = new URL(url).hostname;
    return [...this.cookies.values()]
      .filter((c) => host === c.domain || (!c.hostOnly && host.endsWith(`.${c.domain}`)))
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  playwrightCookies() {
    return [...this.cookies.values()].map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.hostOnly ? c.domain : `.${c.domain}`,
      path: c.path,
    }));
  }
}

/* ------------------------------------------------------------------ session */

class Session {
  constructor() {
    this.jar = new CookieJar();
  }

  async request(url, { method = "GET", form, headers = {}, timeoutMs = 30000 } = {}) {
    const target = new URL(url, BASE).href;
    const h = {
      "User-Agent": USER_AGENT,
      Accept: "*/*",
      ...headers,
    };
    const cookie = this.jar.header(target);
    if (cookie) h.Cookie = cookie;
    let body;
    if (form) {
      body = new URLSearchParams(form).toString();
      h["Content-Type"] = "application/x-www-form-urlencoded";
    }
    const res = await fetch(target, {
      method,
      headers: h,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    this.jar.update(res, target);
    const text = await res.text();
    return {
      status: res.status,
      location: res.headers.get("location"),
      contentType: res.headers.get("content-type") || "",
      text,
      url: target,
    };
  }

  get(url, opts) {
    return this.request(url, opts);
  }

  post(url, form, opts = {}) {
    return this.request(url, { ...opts, method: "POST", form });
  }

  put(url, form, opts = {}) {
    return this.request(url, { ...opts, method: "PUT", form });
  }
}

/* --------------------------------------------------------------------- html */

function attr(tag, name) {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i"));
  return match ? match[1] : undefined;
}

function hasAttr(tag, name) {
  return new RegExp(`(?:^|\\s)${name}(?:\\s|=|/|$)`, "i").test(tag);
}

function decodeEntities(value = "") {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripTags(html) {
  return decodeEntities(
    String(html)
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function formBlock(html, id) {
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return null;
  const start = html.lastIndexOf("<form", at);
  const end = html.indexOf("</form>", at);
  if (start < 0 || end < 0) return null;
  return html.slice(start, end + 7);
}

function inputEntries(form) {
  const entries = [];
  for (const match of form.matchAll(/<input\b[^>]*>/gi)) {
    const tag = match[0];
    const type = (attr(tag, "type") || "text").toLowerCase();
    if (["submit", "button", "image", "reset", "file"].includes(type)) continue;
    if (hasAttr(tag, "disabled")) continue;
    const name = attr(tag, "name");
    if (!name) continue;
    if (type === "checkbox" || type === "radio") {
      if (!hasAttr(tag, "checked")) continue;
      entries.push([name, attr(tag, "value") ?? "on"]);
    } else {
      entries.push([name, attr(tag, "value") ?? ""]);
    }
  }
  return entries;
}

function selectEntries(form) {
  const entries = [];
  for (const match of form.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const tag = `<select ${match[1]}>`;
    if (hasAttr(tag, "disabled")) continue;
    const name = attr(tag, "name");
    if (!name) continue;
    const options = [...match[2].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)];
    if (!options.length) continue;
    const chosen =
      options.find((o) => hasAttr(`<option ${o[1]}>`, "selected")) ||
      options.find((o) => !hasAttr(`<option ${o[1]}>`, "disabled")) ||
      options[0];
    const value = attr(`<option ${chosen[1]}>`, "value") ?? stripTags(chosen[2]);
    entries.push([name, value]);
  }
  return entries;
}

function textareaEntries(form) {
  const entries = [];
  for (const match of form.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const tag = `<textarea ${match[1]}>`;
    if (hasAttr(tag, "disabled")) continue;
    const name = attr(tag, "name");
    if (name) entries.push([name, decodeEntities(match[2])]);
  }
  return entries;
}

function formEntries(form) {
  return [...inputEntries(form), ...selectEntries(form), ...textareaEntries(form)];
}

function csrfToken(html) {
  const meta = html.match(/<meta[^>]+name="csrf-token"[^>]+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = html.match(/<input[^>]+name="authenticity_token"[^>]+value="([^"]+)"/i) ||
    html.match(/<input[^>]+value="([^"]+)"[^>]+name="authenticity_token"/i);
  return input ? input[1] : null;
}

export function parseMenuItems(html) {
  const items = [];
  for (const match of html.matchAll(/<div class="menu-item-data"([^>]*)>/gi)) {
    const tag = `<div ${match[1]}>`;
    const object = html.slice(match.index + match[0].length, match.index + match[0].length + 1200);
    const hidden = object.match(/name="reservation\[orders_attributes\]\[(\d+)\]\[menu_item_id\]"/);
    if (!hidden) continue;
    items.push({
      index: Number(hidden[1]),
      id: attr(tag, "data-id"),
      name: decodeEntities(attr(tag, "data-name") || ""),
      paymentType: attr(tag, "data-payment-type"),
      minTimeCutoffAt: Number(attr(tag, "data-min-time-cutoff-at") || 0),
      maxTimeCutoffAt: Number(attr(tag, "data-max-time-cutoff-at") || 0) || Infinity,
    });
  }
  return items;
}

export function parseQuestions(html) {
  const questions = [];
  for (const block of html.split(/(?=<div class="form-group reserveform-question")/)) {
    const open = block.match(/^<div class="form-group reserveform-question"([^>]*)>/);
    if (!open) continue;
    const tag = `<div ${open[1]}>`;
    const idInput = block.match(/<input\b[^>]*name="reservation\[enquete_drafts_attributes\]\[(\d+)\]\[question_id\]"[^>]*>/);
    if (!idInput) continue;
    const qid = attr(idInput[0], "value");
    if (!qid) continue;
    const selected = block.match(/<input\b[^>]*name="reservation\[enquete_drafts_attributes\]\[\d+\]\[is_selected\]"[^>]*>/);
    const kind = /question-item-checkboxes/.test(block)
      ? "checkboxes"
      : /question-item-checkbox/.test(block)
        ? "checkbox"
        : /question-item-radio/.test(block)
          ? "radio"
          : /question-item-textarea/.test(block)
            ? "textarea"
            : selected
              ? "checkbox"
              : "other";
    questions.push({
      index: Number(idInput[1]),
      qid,
      menuId: attr(tag, "data-menu-item-id") || null,
      required: /question-item-required/.test(block),
      kind,
    });
  }
  return questions;
}

/* -------------------------------------------------------------------- flow */

function menuEntries({ menuItems, htmlItems, epoch, courseId }) {
  const available = (menuItems || []).filter((item) =>
    (item.online_time_steps || []).some((step) => Number(step[0]) === Number(epoch)),
  );
  if (!available.length) throw new Error("no menu item is available for this slot");

  if (courseId) {
    const wanted = available.find((item) => item.id === courseId);
    if (!wanted) throw new Error(`course ${courseId} is not available for this slot`);
    const html = htmlItems.find((item) => item.id === courseId);
    if (!html) throw new Error(`course ${courseId} was not found on the reserve page`);
    return html;
  }

  const allowed = new Set(available.map((item) => item.id));
  const candidates = htmlItems.filter(
    (item) =>
      allowed.has(item.id) &&
      item.paymentType === "prepay_required" &&
      epoch >= item.minTimeCutoffAt &&
      epoch <= item.maxTimeCutoffAt &&
      !/\bonly\b/i.test(item.name),
  );
  const regular = candidates.find((item) => /regular|standard|normal/i.test(item.name));
  const chosen = regular || candidates[0];
  if (!chosen) throw new Error("no bookable prepaid course for this slot");
  return chosen;
}

function questionEntries(questions, menuId) {
  const entries = [];
  for (const question of questions) {
    if (!question.required) continue;
    if (question.menuId && question.menuId !== menuId) continue;
    if (question.kind !== "checkbox") {
      throw new Error(`required question ${question.qid} is ${question.kind}; only checkbox questions are supported`);
    }
    entries.push(
      [`reservation[enquete_drafts_attributes][${question.index}][question_id]`, question.qid],
      [`reservation[enquete_drafts_attributes][${question.index}][menu_item_id]`, ""],
      [`reservation[enquete_drafts_attributes][${question.index}][is_selected]`, "true"],
    );
  }
  return entries;
}

function createError(html) {
  const normalized = html.replace(/\\"/g, '"');
  const messages = [...normalized.matchAll(/<li class="message">([\s\S]*?)<\/li>/gi)].map((m) => stripTags(m[1]));
  if (messages.length) return messages.join("; ");
  const alert = normalized.match(/<div class="alert alert-danger"[\s\S]*?<\/div>/i);
  if (alert) return stripTags(alert[0]).slice(0, 300);
  return stripTags(normalized).slice(0, 300);
}

export function parseReview(html) {
  const form = formBlock(html, "resreview-form");
  if (!form) throw new Error("review form not found");
  const entries = formEntries(form);
  const data = Object.fromEntries(entries);
  const csrf = data.authenticity_token || csrfToken(html);
  if (!csrf) throw new Error("review csrf token not found");
  return { form, entries, data, csrf };
}

/**
 * Create a real hold and return the review session.
 * Throws { code: "SLOT_GONE" } when the slot disappeared before the hold.
 */
export async function createHold({ shop, locale = "en", date, epoch, partySize, customer, courseId, timeoutMs = 30000 }) {
  const session = new Session();
  const reserveUrl = shopUrl(shop, locale);
  const reserve = await session.get(reserveUrl, { headers: { Accept: "text/html" }, timeoutMs });
  if (reserve.status !== 200) throw new Error(`reserve page HTTP ${reserve.status}`);

  const form = formBlock(reserve.text, "new_reservation");
  if (!form) throw new Error("reserve form not found");
  const csrf = csrfToken(form) || csrfToken(reserve.text);
  if (!csrf) throw new Error("reserve csrf token not found");

  const timetable = await fetchTimetable({ shop, locale, date, partySize, timeoutMs });
  const slot = openSlots(timetable.slots, date).find((item) => item.epoch === Number(epoch));
  if (!slot) {
    const err = new Error(`slot ${date} ${epoch} is no longer available`);
    err.code = "SLOT_GONE";
    throw err;
  }

  const menuUrl = new URL(`/${locale}/shops/${shop}/menu_items`, BASE);
  menuUrl.search = new URLSearchParams({
    num_people: String(partySize),
    date,
    duration: "",
    service_category_id: "",
  }).toString();
  const menuRes = await session.get(menuUrl, {
    headers: {
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-Token": csrf,
    },
    timeoutMs,
  });
  if (menuRes.status !== 200) throw new Error(`menu_items HTTP ${menuRes.status}`);
  let menuJson;
  try {
    menuJson = JSON.parse(menuRes.text);
  } catch {
    throw new Error("menu_items returned non-JSON");
  }

  const menu = menuEntries({
    menuItems: menuJson.menu_items,
    htmlItems: parseMenuItems(reserve.text),
    epoch: Number(epoch),
    courseId,
  });

  const data = Object.fromEntries(formEntries(form));
  for (const key of Object.keys(data)) {
    if (/^reservation\[orders_attributes\]/.test(key) || /^reservation\[enquete_drafts_attributes\]/.test(key)) {
      delete data[key];
    }
    if (/^reservation\[customer\]/.test(key)) delete data[key];
  }

  data.authenticity_token = csrf;
  data.return_to_shop = data.return_to_shop || shop;
  data["reservation[shop_id]"] = shop;
  data.reservation_confirm_shop_note = "true";
  data["reservation[start_date]"] = date;
  data["reservation[start_at_epoch]"] = String(epoch);
  data["reservation[num_people_adult]"] = String(partySize);
  data["reservation[visit_history]"] = data["reservation[visit_history]"] ?? "";
  data["reservation[customer][first_name]"] = customer.first;
  data["reservation[customer][last_name]"] = customer.last;
  data["reservation[customer][phone]"] = customer.phone;
  data["reservation[customer][email]"] = customer.email;
  data["reservation[customer_request]"] = data["reservation[customer_request]"] ?? "";
  data[`reservation[orders_attributes][${menu.index}][menu_item_id]`] = menu.id;
  data[`reservation[orders_attributes][${menu.index}][is_group_order]`] = "true";
  for (const [key, value] of questionEntries(parseQuestions(reserve.text), menu.id)) data[key] = value;

  const created = await session.post(new URL(`/${locale}/shops/${shop}/reserve/create`, BASE), data, {
    headers: {
      Accept: "text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-Token": csrf,
      Referer: reserveUrl,
      Origin: BASE,
    },
    timeoutMs,
  });

  let reviewLocation = created.location;
  if (!(created.status >= 300 && created.status < 400 && created.location)) {
    reviewLocation = jsRedirect(created.text);
    if (!reviewLocation) throw new Error(`reservation create failed: ${createError(created.text)}`);
  }

  const reviewUrl = new URL(reviewLocation, created.url).href;
  const review = await session.get(reviewUrl, { headers: { Accept: "text/html" }, timeoutMs });
  if (review.status !== 200) throw new Error(`review page HTTP ${review.status}`);
  if (!/id="resreview-form"/.test(review.text)) {
    throw new Error(`unexpected review page: ${stripTags(review.text).slice(0, 200)}`);
  }

  return {
    session,
    shop,
    locale,
    date,
    epoch: Number(epoch),
    partySize,
    customer,
    reviewUrl,
    review: parseReview(review.text),
  };
}

/** Release an unpaid hold. Safe to call after a failed payment. */
export async function expireHold(hold) {
  try {
    await hold.session.get(new URL(`/${hold.locale}/shops/${hold.shop}/reserve/expire`, BASE), {
      headers: { Accept: "text/html" },
      timeoutMs: 10000,
    });
  } catch {
    // The hold expires on its own; this is best-effort cleanup.
  }
}

/* ----------------------------------------------------------------- payment */

export function cardBrand(number) {
  const digits = String(number).replace(/\D/g, "");
  if (/^4/.test(digits)) return "visa";
  if (/^5[1-5]/.test(digits)) return "mastercard";
  const bin = Number(digits.slice(0, 4));
  if (bin >= 2221 && bin <= 2720) return "mastercard";
  if (/^3[47]/.test(digits)) return "amex";
  if (/^35/.test(digits)) return "jcb";
  if (/^3(?:0[0-5]|[68])/.test(digits)) return "diners";
  if (/^(?:6011|65|64[4-9])/.test(digits)) return "discover";
  const err = new Error(`unsupported card brand (BIN ${digits.slice(0, 6)})`);
  err.code = "CARD_VALIDATION";
  throw err;
}

function isTableCheck(url) {
  try {
    const host = new URL(url).hostname;
    return host === "tablecheck.com" || host.endsWith(".tablecheck.com");
  } catch {
    return false;
  }
}

function looks3ds(url, text = "") {
  if (url && !isTableCheck(url)) return true;
  return /3d[-\s]?secure|\bacs\b|challenge|authentication required|verify your card/i.test(`${url} ${text}`);
}

function jsRedirect(html) {
  const direct =
    html.match(/(?:window(?:\.top)?|document)\.location(?:\.href)?\s*=\s*["']([^"']+)["']/i) ||
    html.match(/(?:window(?:\.top)?|document)\.location\.(?:assign|replace)\(\s*["']([^"']+)["']\s*\)/i);
  if (direct) return direct[1];
  const refresh = html.match(/<meta[^>]+http-equiv="refresh"[^>]+content="[^;]+;\s*url=([^"]+)"/i);
  return refresh ? refresh[1] : null;
}

// Only provider-supported clauses from captures and regression evidence belong
// here. Exact clause matching keeps negations and unfamiliar wording out of
// both success and known-unpaid outcomes; a success-shaped URL is not evidence.
const NEGATIVE_RESERVATION = new Set([
  "your reservation is not yet booked",
  "time remaining to confirm: 5:00 your reservation is not yet booked",
  "your reservation is not confirmed",
  "your booking was not confirmed",
  "your booking has not been completed",
  "your reservation could not be completed",
  "your booking couldn't be completed",
  "your reservation is incomplete",
  "booking incomplete",
  "your booking is unconfirmed",
  "your reservation has not yet been confirmed",
  "your booking has not yet been confirmed",
  "your reservation hasn't been confirmed",
  "your booking hasn't been confirmed",
  "your reservation isn't confirmed",
  "your booking isn't confirmed",
  "your reservation wasn't confirmed",
  "your booking wasn't confirmed",
  "予約は未確定です",
  "ご予約はまだ確定していません",
  "ご予約は確定しておりません",
  "予約は未完了です",
  "予約はまだ完了していません",
  "予約を完了できませんでした",
  "予約を完了することができませんでした",
  "ご予約が完了しませんでした",
]);
const AFFIRMATIVE_RESERVATION = new Set([
  "your reservation is confirmed",
  "your reservation has been confirmed",
  "your reservation has now been confirmed",
  "your reservation for two at 19:00 is confirmed",
  "your booking is complete",
  "your booking is now complete",
  "your booking was successfully completed",
  "reservation confirmed",
  "thank you for your reservation",
  "thank you for your booking",
  "ご予約ありがとうございます",
  "予約が完了しました",
  "ご予約の手続きが完了しました",
  "ご予約は確定いたしました",
  "予約確定のお知らせ",
  "予約完了",
  "予約確定",
]);
const PAYMENT_FAILURE = new Map([
  ["failed to create payment", "gateway rejected the payment"],
  ["your payment failed", "payment declined or expired"],
  ["your payment was declined", "payment declined or expired"],
  ["your card has expired", "payment declined or expired"],
  ["決済に失敗しました", "payment failed"],
  ["お支払いに失敗しました", "payment failed"],
  ["カードが拒否されました", "payment declined or expired"],
]);

function classifyOutcome({ url, text }) {
  // innerText retains visual line breaks; evidence phrases are logical text.
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  const clauses = normalized
    .split(/[.!?。！？]+/)
    .map((clause) => clause.trim().toLowerCase())
    .filter(Boolean);
  const negative = clauses.some((clause) => NEGATIVE_RESERVATION.has(clause));
  const confirmed = clauses.some((clause) => AFFIRMATIVE_RESERVATION.has(clause));
  const failure = clauses.find((clause) => PAYMENT_FAILURE.has(clause));
  const explicit = negative || confirmed || failure !== undefined;

  // Explicit negative status and contradictory evidence never establish either
  // a booking or a known-unpaid outcome, including on a completion URL.
  if (negative || (confirmed && failure !== undefined)) return { outcome: { status: "unconfirmed", url }, explicit };
  if (failure !== undefined) {
    return { outcome: { status: "failed", definite: true, reason: PAYMENT_FAILURE.get(failure), url }, explicit };
  }
  if (looks3ds(url, normalized) && !isTableCheck(url)) return { outcome: { status: "3ds", url }, explicit };
  if (confirmed) return { outcome: { status: "booked", url }, explicit };
  return { outcome: { status: "unconfirmed", url }, explicit };
}

export function paymentOutcome(input) {
  return classifyOutcome(input).outcome;
}

function classifyPage(page, url) {
  const { outcome, explicit } = classifyOutcome({ url, text: stripTags(page.text) });
  if (explicit || outcome.status !== "unconfirmed") return outcome;
  if (/id="resreview-form"/.test(page.text)) {
    return { status: "failed", reason: "still on the review page", url };
  }
  return outcome;
}

async function classifyPayment(session, response, timeoutMs) {
  let current = response;
  for (let hop = 0; hop < 5; hop++) {
    if (current.status >= 300 && current.status < 400) {
      if (!current.location) return { status: "failed", reason: "redirect without a location" };
      const next = new URL(current.location, current.url).href;
      if (!isTableCheck(next)) return { status: "3ds", url: next };
      current = await session.get(next, { headers: { Accept: "text/html" }, timeoutMs });
      continue;
    }

    if (current.status !== 200) return { status: "failed", reason: `HTTP ${current.status}` };

    const redirect = jsRedirect(current.text);
    if (redirect) {
      const next = new URL(redirect, current.url).href;
      if (!isTableCheck(next)) return { status: "3ds", url: next };
      current = await session.get(next, { headers: { Accept: "text/html" }, timeoutMs });
      continue;
    }

    const externalForm = current.text.match(/<form\b[^>]*action="(https?:\/\/[^"]+)"[^>]*>/i);
    if (externalForm && !isTableCheck(externalForm[1])) {
      return { status: "3ds", html: current.text, url: externalForm[1] };
    }

    return classifyPage(current, current.url);
  }
  return { status: "failed", reason: "too many redirects" };
}

/** Pay an existing hold. Returns { status: booked | 3ds | failed, ... }. */
export async function payHold(hold, { card, country, postalCode, timeoutMs = 60000 }) {
  const brand = cardBrand(card.number);
  const headers = {
    Accept: "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    "X-CSRF-Token": hold.review.csrf,
    Referer: hold.reviewUrl,
  };
  const gatewayUrl = new URL(`/${hold.locale}/shops/${hold.shop}/payment_gateways_v2`, BASE);
  gatewayUrl.search = new URLSearchParams({ brand }).toString();
  const gatewayRes = await hold.session.get(gatewayUrl, { headers, timeoutMs });
  if (gatewayRes.status !== 200) throw new Error(`payment_gateways_v2 HTTP ${gatewayRes.status}`);
  let gateway;
  try {
    gateway = JSON.parse(gatewayRes.text).payment_gateway;
  } catch {
    throw new Error("payment_gateways_v2 returned non-JSON");
  }
  if (!gateway) throw new Error("payment gateway is not configured for this shop");
  if (gateway.gateway !== "gmo") throw new Error(`unsupported payment gateway: ${gateway.gateway}`);

  const token = await tokenizeCard({
    card: gmoCard({ ...card, name: card.name || `${hold.customer.first} ${hold.customer.last}`.toUpperCase() }),
    publicKey: gateway.encryption_public_key,
    timeoutMs,
  });
  if (token.resultCode !== "000" || !token.tokenObject?.token) {
    throw new Error(`GMO tokenization failed (${token.resultCode || "unknown"})`);
  }

  const data = { ...hold.review.data };
  delete data.commit;
  delete data["reservation_draft[payment_profile_proxy_attributes][card_number]"];
  delete data["reservation_draft[payment_profile_proxy_attributes][security_code]"];

  const prefix = "reservation_draft[payment_profile_proxy_attributes]";
  data._method = "put";
  data.authenticity_token = hold.review.csrf;
  data[`${prefix}[name_on_card]`] = card.name || `${hold.customer.first} ${hold.customer.last}`.toUpperCase();
  data[`${prefix}[expiry_month]`] = String(card.month).padStart(2, "0");
  data[`${prefix}[expiry_year]`] = String(card.year);
  data[`${prefix}[brand]`] = brand;
  data[`${prefix}[is_smbc_card]`] = "false";
  data[`${prefix}[country]`] = country || gateway.shop_country || "JP";
  data[`${prefix}[postal_code]`] = postalCode ?? "";
  data[`${prefix}[gateway_token]`] = token.tokenObject.token;
  data[`${prefix}[card_digits]`] = String(card.number).replace(/\D/g, "").slice(-4);
  data[`${prefix}[payment_gateway_id_or_ref]`] = gateway.id;

  const paid = await hold.session.put(hold.reviewUrl, data, {
    headers: {
      Accept: "text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-Token": hold.review.csrf,
      Referer: hold.reviewUrl,
      Origin: BASE,
    },
    timeoutMs,
  });

  return classifyPayment(hold.session, paid, timeoutMs);
}