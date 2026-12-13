// HTML form parsing for the common TableCheck storefront: the reserve page's
// courses and questions, the review form, and its error text. No requests.
import { attr, decodeEntities, hasAttr, stripTags } from "./html.mjs";

export function formBlock(html, id) {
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

export function formEntries(form) {
  return [...inputEntries(form), ...selectEntries(form), ...textareaEntries(form)];
}

export function csrfToken(html) {
  const meta = html.match(/<meta[^>]+name="csrf-token"[^>]+content="([^"]+)"/i);
  if (meta) return meta[1];
  const input = html.match(/<input[^>]+name="authenticity_token"[^>]+value="([^"]+)"/i) ||
    html.match(/<input[^>]+value="([^"]+)"[^>]+name="authenticity_token"/i);
  return input?.[1] ?? null;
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
      name: attr(tag, "data-name") || "",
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
    const selected = /<input\b[^>]*name="reservation\[enquete_drafts_attributes\]\[\d+\]\[is_selected\]"[^>]*>/.test(block);
    const kind = ["checkboxes", "checkbox", "radio", "textarea"].find((name) => block.includes(`question-item-${name}`)) ??
      (selected ? "checkbox" : "other");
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

// A page excerpt quoted into a diagnostic reaches the log and every sink, and
// a storefront page can echo a session-bound link in its visible text, so no
// URL is quoted: what the page says about the failure is kept, not where it is.
export const NO_LINK = /https?:\/\/\S+/gi;

export function createError(html) {
  const normalized = html.replace(/\\"/g, '"');
  const messages = [...normalized.matchAll(/<li class="message">([\s\S]*?)<\/li>/gi)].map((m) => stripTags(m[1]));
  if (messages.length) return messages.join("; ").replace(NO_LINK, "[link]");
  const alert = normalized.match(/<div class="alert alert-danger"[\s\S]*?<\/div>/i);
  if (alert) return stripTags(alert[0]).replace(NO_LINK, "[link]").slice(0, 300);
  return stripTags(normalized).replace(NO_LINK, "[link]").slice(0, 300);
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
