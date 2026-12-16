// The hosted pages a friend manages their alerts on, one screen per route.
// Server-rendered and usable without JavaScript: links, radios, checkboxes and
// form posts do everything, and the nonce'd scripts only add the address
// suggestions, the location button, the copy button and the live summary.
// Every dynamic value is escaped at its HTML sink.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { escapeHTML as esc } from "./html.mjs";
import { MAX_PARTY, WEEKDAYS } from "./targets.mjs";
import { qrSvg } from "./qr.mjs";
import { MAX_AREAS, MAX_DAYS_AHEAD, MAX_RADIUS_KM, MAX_RESTAURANTS } from "./host-store.mjs";
import { MIN_QUERY } from "./host-places.mjs";

/** Gabarito (SIL OFL, fonts/OFL.txt), served by the host itself under a path that changes with the file. */
const fontBytes = fs.readFileSync(new URL("../fonts/gabarito.woff2", import.meta.url));
export const FONT = { bytes: fontBytes, path: `/fonts/gabarito-${createHash("sha256").update(fontBytes).digest("hex").slice(0, 12)}.woff2` };

// The presets each choice offers; "custom" opens a field for any other value.
export const TIMES = { any: ["", ""], lunch: ["11:00", "15:00"], dinner: ["17:00", "22:00"] };
export const AHEAD = [7, 14, 30, 60];
export const RADII = [1, 3, 5, 10];
export const PRICES = [100, 150, 200];
const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

// One colour, one variable: the dark scheme only redefines them.
const STYLE = `
@font-face{font-family:Gabarito;src:url(${FONT.path}) format("woff2");font-weight:500 700;font-display:swap}
:root{color-scheme:light dark;--ground:#fbfcfa;--text:#17211c;--muted:#4f5e56;--line:#dde5df;--control:#6f8479;--field:#fff;--accent:#1d7a45;--on-accent:#fff;--chosen:#10231a;--on-chosen:#fff;--header:#10231a;--on-header:#fff;--header-muted:#c4d6cb;--gold:#f2c14e;--focus:#8a5d00;--table:#c9f3d6;--table-muted:#2f4238;--food:#fbe7b2;--food-muted:#4a3f1d;--toast:#d9f5e2;--danger:#a3221a;--code:#e8eee9}
@media (prefers-color-scheme:dark){:root{--ground:#0e1512;--text:#e4ece7;--muted:#a3b5aa;--line:#24332c;--control:#5c7267;--field:#152019;--accent:#7be495;--on-accent:#10231a;--chosen:#7be495;--on-chosen:#10231a;--header:#17301f;--focus:#f2c14e;--table:#1f4a30;--table-muted:#c4d6cb;--food:#4a3b12;--food-muted:#e8d9b0;--toast:#1f4a30;--danger:#ff9b8f;--code:#1a2620}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--ground);color:var(--text);font:500 17px/1.45 Gabarito,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent);text-underline-offset:2px}
button,input,select{font:inherit;color:inherit}button{cursor:pointer}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.wrap{max-width:600px;margin:0 auto;padding:0 20px}
h1,h2{margin:0;font-weight:700;line-height:1.15}
p{margin:0}
.top{background:var(--header);color:var(--on-header);border-bottom:10px solid var(--gold)}
.top .wrap{display:flex;justify-content:space-between;align-items:flex-end;gap:8px;padding-top:24px}
.top div{padding-bottom:22px;min-width:0}.top h1{font-size:30px;overflow-wrap:anywhere}.top p{margin-top:8px;color:var(--header-muted);font-size:16px}
.goblin{display:block;flex:none;width:140px;height:64px;margin-bottom:-7px}
.bar{border-bottom:4px solid var(--gold)}.bar .wrap{display:flex;align-items:center;gap:4px;padding:10px 8px}.bar h1{font-size:21px}
.back{flex:none;width:44px;height:44px;display:grid;place-items:center;color:var(--text);border-radius:10px}
main.wrap{padding-top:20px;padding-bottom:48px}
.lead{margin:8px 0 16px;color:var(--muted)}.muted{color:var(--muted);font-size:15px}.site{overflow-wrap:anywhere}
.toast{margin:0 0 16px;padding:12px 14px;border-radius:10px;background:var(--toast);font-weight:600}
.error{margin:0 0 16px;color:var(--danger);font-weight:600}
.missing{margin:0 0 20px;padding:16px;border-radius:14px;background:var(--food)}.missing p{margin-bottom:12px}
.watches{list-style:none;margin:0;padding:0}
.watch{display:flex;align-items:center;gap:14px;min-height:76px;padding:14px 0;border-bottom:1px solid var(--line);color:var(--text);text-decoration:none}
.watch .what{flex:1;min-width:0}.watch strong{display:block;font-size:18px;font-weight:600;overflow-wrap:anywhere}.watch .what span{display:block;color:var(--muted);font-size:15px}
.watch .edit{color:var(--accent);font-weight:600;font-size:15px}
.tile{flex:none;width:46px;height:46px;border-radius:12px;display:grid;place-items:center}
.tile.table,.choice.table{background:var(--table)}.tile.food,.choice.food{background:var(--food)}
.primary{display:flex;align-items:center;justify-content:center;width:100%;min-height:54px;margin-top:20px;padding:8px 18px;border:0;border-radius:12px;background:var(--accent);color:var(--on-accent);font-size:18px;font-weight:600;text-decoration:none;text-align:center}
.dark{display:inline-flex;align-items:center;min-height:46px;padding:0 18px;border:0;border-radius:10px;background:var(--chosen);color:var(--on-chosen);font-weight:600;text-decoration:none}
.outline{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 18px;border:2px solid var(--accent);border-radius:10px;background:var(--field);color:var(--accent);font-weight:600;text-decoration:none}
.quiet{min-height:44px;padding:0 4px;border:0;background:none;color:var(--accent);font-weight:600}
.stop{display:block;width:100%;min-height:48px;margin-top:8px;border:0;background:none;color:var(--danger);font-weight:600}
.where{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-top:28px}.where p{color:var(--muted);font-size:15px}.where a{display:inline-flex;align-items:center;min-height:44px;font-weight:600;text-decoration:none}
.choices{display:flex;flex-direction:column;gap:12px}
.choice{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:20px;border-radius:16px;color:var(--text);text-decoration:none}
.choice strong{font-size:21px;font-weight:700}.choice.table span{color:var(--table-muted)}.choice.food span{color:var(--food-muted)}
.choice.full{opacity:.75}
h2{margin:4px 0 14px;font-size:22px}
.fields{display:flex;flex-direction:column;gap:26px}
label.big{display:block;font-size:22px;line-height:1.2;font-weight:700}
.label,legend{display:block;margin:0 0 8px;padding:0;font-weight:600}
fieldset{margin:0;padding:0;border:0;min-width:0}
.input,select{width:100%;height:50px;padding:0 14px;border:2px solid var(--control);border-radius:12px;background:var(--field)}
.input.big{height:54px}
.pills{display:grid;gap:6px}.c2{grid-template-columns:repeat(2,minmax(0,1fr))}.c4{grid-template-columns:repeat(4,minmax(0,1fr))}.c5{grid-template-columns:repeat(5,minmax(0,1fr))}.c7{grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}
.pill{position:relative}.pill input{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.pill span{display:grid;place-items:center;height:48px;padding:0 2px;border:2px solid var(--control);border-radius:10px;background:var(--field);font-size:15px;font-weight:600;text-align:center;line-height:1.1;cursor:pointer}
.pill input:checked+span{background:var(--chosen);border-color:var(--chosen);color:var(--on-chosen)}
.pill input:focus-visible+span{outline:3px solid var(--focus);outline-offset:2px}
.custom{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}.custom label{font-size:15px}.custom .input{display:block;margin-top:4px;height:48px}
.custom.one{grid-template-columns:minmax(0,1fr)}
fieldset:has(input[value=custom]:not(:checked)) .custom{display:none}
.stepper{display:flex;align-items:center;justify-content:space-between;gap:8px}
.stepper span{display:flex;align-items:center;gap:8px}
.stepper button{width:48px;height:48px;border:2px solid var(--control);border-radius:12px;background:var(--field);font-size:24px;line-height:1}
.stepper input{width:64px;height:48px;border:2px solid var(--control);border-radius:12px;background:var(--field);text-align:center;font-size:22px;font-weight:700}
.sentence{margin:28px 0 0;padding-top:18px;border-top:4px solid var(--gold);font-size:18px}
.sentence+.primary{margin-top:14px}
details{margin-top:14px}summary{display:flex;align-items:center;min-height:44px;color:var(--accent);font-weight:600;cursor:pointer}
.combo{position:relative}
.combo ul{list-style:none;margin:6px 0 0;padding:4px;border:2px solid var(--control);border-radius:12px;background:var(--field)}
.combo li{padding:11px 10px;min-height:44px;border-radius:8px;cursor:pointer}
.combo li[aria-selected=true]{background:var(--chosen);color:var(--on-chosen)}
.credit{display:block;margin:6px 4px 2px;font-size:14px;color:var(--muted)}
.results{display:flex;flex-direction:column;gap:6px;margin:0 0 6px}
.results .pill span{place-items:center start;padding:0 14px;min-height:52px;height:auto;font-size:16px;text-align:left}
.locate{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;margin-top:10px}
.status{min-height:1.45em;margin-top:6px}
.steps{margin:0;padding:0 0 0 24px;display:flex;flex-direction:column;gap:22px}.steps strong{font-weight:600}.steps .muted{display:block;font-size:16px}
.channel{display:flex;align-items:center;gap:8px;margin-top:10px}
.channel code{flex:1;min-width:0;padding:11px 12px;border-radius:10px;background:var(--code);overflow-wrap:anywhere;font:inherit;font-size:15px}
.channel button{flex:none;min-width:78px}
.links{display:flex;flex-wrap:wrap;gap:4px 16px;margin-top:8px}.links a{display:inline-flex;align-items:center;min-height:44px;font-weight:600}
.qr-block{display:none}
.qr{width:168px;height:168px;display:block;margin:10px 0 6px;border-radius:6px}
.via{margin-bottom:24px}.via a{display:grid;place-items:center;height:50px;border:2px solid var(--control);border-radius:10px;background:var(--field);color:var(--text);font-weight:600;text-decoration:none}
.via a[aria-current=page]{background:var(--chosen);border-color:var(--chosen);color:var(--on-chosen)}
.gap{margin-top:10px}.later{margin-top:32px}h2.later{margin-top:28px}
.note{margin-top:32px;color:var(--muted);font-size:15px}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
[hidden]{display:none!important}
@media (min-width:700px){.qr-block{display:block}main.wrap{padding-top:28px}}
/* Five or seven pills to a row get too tight for their words below this: five wrap three and two, the days four and three. */
@media (max-width:439px){.c5{display:flex;flex-wrap:wrap}.c5 .pill{flex:1 1 30%}.c7{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media (max-width:359px){.wrap{padding:0 14px}.goblin{width:110px;height:50px;margin-bottom:-6px}.top h1{font-size:26px}.pill span{font-size:14px}}
`;

const GOBLIN = `<svg class="goblin" viewBox="30 204 452 206" aria-hidden="true"><path d="M150 252 C103 243 60 224 34 228 C42 294 88 340 150 344 Z M362 252 C409 243 452 224 478 228 C470 294 424 340 362 344 Z" fill="#3FB36B"/><path d="M116 386 C104 284 160 208 256 208 C352 208 408 284 396 386 Z" fill="#7BE495"/><g fill="#FBF8E9"><circle cx="204" cy="318" r="46"/><circle cx="308" cy="318" r="46"/></g><g fill="#10231A"><circle cx="215" cy="325" r="21"/><circle cx="319" cy="325" r="21"/></g><path d="M84 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M117 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M150 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M334 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M367 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M400 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z" fill="#3FB36B"/></svg>`;
const icon = (kind, size) => kind === "food"
  ? `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8 H19 L18 20 H6 Z M9 8 V6 A3 3 0 0 1 15 6 V8"/></svg>`
  : `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 9 H21 M12 9 V19 M8 19 H16"/></svg>`;
const BACK = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5 L8 12 L15 19"/></svg>`;

/**
 * What a watch is, in words: "Table for 2, Fri or Sat, 17:00 to 22:00, in
 * the next 30 days" or "Food within 3 km, up to 150 Kč". The page's script
 * runs this same source, with its own DAY_NAMES.
 */
function describe(w) {
  if (w.kind === "food") return `Food within ${w.radius || "?"} km${w.price ? `, up to ${w.price} Kč` : ", any price"}`;
  const picked = Object.keys(DAY_NAMES).filter((day) => w.weekdays.includes(day)).map((day) => DAY_NAMES[day]);
  const days = picked.length === 0 || picked.length === 7 ? "any day" : picked.join(", ").replace(/, (\w+)$/, " or $1");
  const time = w.after && w.before ? `${w.after} to ${w.before}` : w.after ? `from ${w.after}` : w.before ? `until ${w.before}` : "any time";
  const ahead = Number(w.ahead) === 1 ? "today" : `in the next ${w.ahead || "?"} days`;
  return `Table for ${w.party || "?"}, ${days}, ${time}, ${ahead}`;
}

/** What a filled-in form will alert on, said above its save button. Self-contained, as `describe`. */
function sentence(w) {
  if (w.kind === "food") return `You'll get an alert when food goes on sale within ${w.radius || "?"} km of ${w.place ? w.place.replace(/^Near /, "") : "the place you pick"}${w.price ? ` for ${w.price} Kč or less` : ""}.`;
  return `You'll get an alert when ${w.name || "this restaurant"} has a ${describe(w).replace("Table", "table")}.`;
}

/** A form's fields as `describe` and `sentence` read them. Self-contained, as they are. */
function formWatch(kind, get, getAll, times) {
  const pick = (name) => (get(name) === "custom" ? get(`${name}-custom`) : get(name));
  if (kind === "food") {
    // Only a place that will be saved: words still to be looked up are not one yet.
    const spot = get("lat") && get("lon") ? (get("picked") && get("picked") === get("place") ? get("place") : "your coordinates") : "";
    return { kind, place: spot, radius: pick("radius"), price: pick("price") === "any" ? "" : pick("price") };
  }
  const [after, before] = get("time") === "custom" ? [get("after"), get("before")] : times[get("time")] ?? ["", ""];
  return { kind, name: get("name"), party: get("party"), weekdays: getAll("weekdays"), after, before, ahead: pick("ahead") };
}

/** What a form's fields will watch, as the server reads them. */
const fieldsWatch = (kind, fields) => formWatch(kind, (name) => fields.get(name) ?? "", (name) => fields.getAll(name), TIMES);

/** A watch's form fields in words, as Home lists it. */
export const summary = (kind, fields) => describe(fieldsWatch(kind, fields));

// Keeps the summary sentence in step with the form, and the people buttons working.
const LIVE = `
${describe}
${sentence}
${formWatch}
const form = document.querySelector("form[data-kind]");
const said = document.getElementById("sentence");
const TIMES = ${JSON.stringify(TIMES)};
const DAY_NAMES = ${JSON.stringify(DAY_NAMES)};
const update = () => {
  const data = new FormData(form);
  said.textContent = sentence(formWatch(form.dataset.kind, (name) => data.get(name) ?? "", (name) => data.getAll(name), TIMES));
};
form.addEventListener("input", update);
form.addEventListener("change", update);
for (const button of form.querySelectorAll("[data-step]")) {
  button.hidden = false;
  button.addEventListener("click", () => {
    const input = document.getElementById("party");
    const next = (Number(input.value) || 0) + Number(button.dataset.step);
    input.value = String(Math.min(Number(input.max), Math.max(Number(input.min), next)));
    update();
  });
}`;

// The address box: suggestions from this server's /places as the friend types,
// a combobox by the ARIA pattern. Picking fills the coordinates and remembers
// what was picked; any later change to the text forgets them, so old
// coordinates are never saved under new words.
const PLACES = `
const input = document.getElementById("place");
const list = document.getElementById("place-list");
const status = document.getElementById("place-status");
const credit = document.getElementById("place-credit");
const [lat, lon, picked, pickedAt] = ["lat", "lon", "picked", "picked-at"].map((id) => document.getElementById(id));
const typed = document.getElementById("coordinates");
// Without this script the box is plain text that posts to a screen of places.
for (const [name, value] of [["role", "combobox"], ["aria-autocomplete", "list"], ["aria-expanded", "false"], ["aria-controls", "place-list"]]) input.setAttribute(name, value);
let places = [];
let active = -1;
let timer;
let pending;
const close = () => {
  list.hidden = true;
  credit.hidden = true;
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
  active = -1;
};
const choose = (place) => {
  input.value = place.label;
  lat.value = String(place.lat);
  lon.value = String(place.lon);
  picked.value = place.label;
  pickedAt.value = lat.value + "," + lon.value;
  status.textContent = "";
  close();
  input.dispatchEvent(new Event("change", { bubbles: true }));
};
const mark = (index) => {
  active = index;
  [...list.children].forEach((item, i) => item.setAttribute("aria-selected", String(i === index)));
  if (index < 0) input.removeAttribute("aria-activedescendant");
  else input.setAttribute("aria-activedescendant", list.children[index].id);
};
const show = (found) => {
  places = found;
  list.replaceChildren(...found.map((place, i) => {
    const item = document.createElement("li");
    item.id = "place-" + i;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", "false");
    item.textContent = place.label;
    item.addEventListener("mousedown", (event) => event.preventDefault());
    item.addEventListener("click", () => choose(place));
    return item;
  }));
  const open = found.length > 0;
  list.hidden = !open;
  credit.hidden = !open;
  input.setAttribute("aria-expanded", String(open));
  active = -1;
  status.textContent = open ? found.length + (found.length === 1 ? " place found." : " places found.") : "Nothing found. Try a street, a district or a town.";
};
const search = async () => {
  const query = input.value.trim();
  pending?.abort();
  if ([...query].length < ${MIN_QUERY}) {
    close();
    status.textContent = "";
    return;
  }
  const controller = new AbortController();
  pending = controller;
  try {
    const response = await fetch("/places?q=" + encodeURIComponent(query), { signal: controller.signal, headers: { Accept: "application/json" } });
    const body = await response.json();
    if (controller !== pending) return;
    if (!response.ok) {
      close();
      status.textContent = body.error;
      typed.open = true;
      return;
    }
    show(body.places.filter((place) => typeof place.label === "string" && Number.isFinite(place.lat) && Number.isFinite(place.lon)));
  } catch (err) {
    if (err.name === "AbortError" || controller !== pending) return;
    close();
    status.textContent = "Address search isn't working right now. Use your location, or enter coordinates below.";
    typed.open = true;
  }
};
input.addEventListener("input", () => {
  if (picked.value && input.value !== picked.value) {
    lat.value = lon.value = picked.value = pickedAt.value = "";
  }
  clearTimeout(timer);
  timer = setTimeout(search, 350);
});
// Typed coordinates forget a pick; once they are a whole pair, they are the
// place, and their own words replace any typed for a lookup.
for (const field of [lat, lon]) field.addEventListener("input", () => {
  picked.value = pickedAt.value = "";
  const typedPair = [lat.value, lon.value].map((value) => value.trim());
  if (!typedPair.every((value) => /^-?\\d+(?:[.,]\\d+)?$/.test(value))) return;
  const [la, lo] = typedPair.map((value) => Number(value.replace(",", ".")));
  if (Math.abs(la) > 90 || Math.abs(lo) > 180) return;
  clearTimeout(timer);
  pending?.abort();
  close();
  input.value = picked.value = "Near " + la + ", " + lo;
  pickedAt.value = la + "," + lo;
});
input.addEventListener("keydown", (event) => {
  const open = !list.hidden && places.length > 0;
  if (event.key === "ArrowDown" && open) mark((active + 1) % places.length);
  else if (event.key === "ArrowUp" && open) mark(active <= 0 ? places.length - 1 : active - 1);
  else if (event.key === "Enter" && open && active >= 0) choose(places[active]);
  else if (event.key === "Escape" && open) close();
  else return;
  event.preventDefault();
});
// Closed by a press or focus outside the box, not on blur: a touch screen
// reader can move focus off the box before its double tap picks an option.
const combo = input.closest(".combo");
const outside = (event) => combo.contains(event.target) || close();
document.addEventListener("pointerdown", outside);
document.addEventListener("focusin", outside);
const locate = document.getElementById("locate");
if (navigator.geolocation) {
  locate.hidden = false;
  locate.addEventListener("click", () => {
    status.textContent = "Finding you…";
    navigator.geolocation.getCurrentPosition((position) => {
      const [la, lo] = [position.coords.latitude.toFixed(4), position.coords.longitude.toFixed(4)];
      choose({ label: "Near " + Number(la) + ", " + Number(lo), lat: Number(la), lon: Number(lo) });
      status.textContent = "Got it.";
    }, () => {
      status.textContent = "Your browser didn't share your location. Type an address instead.";
    }, { timeout: 15000 });
  });
}`;

const COPY = `
for (const button of document.querySelectorAll("[data-copy]")) {
  if (!navigator.clipboard) continue;
  button.hidden = false;
  button.addEventListener("click", () => {
    navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent).then(() => (button.textContent = "Copied"), () => {});
  });
}`;

const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const form = (action, csrf, inner, attrs = "") => `<form method="post" action="${action}"${attrs}>${hidden("csrf", csrf)}${inner}</form>`;
const errorLine = (error) => (error ? `<p class="error" role="alert">${esc(error.message)}</p>` : "");
const focus = (error, field) => (error?.field === field ? " autofocus" : "");
const toast = (notice) => (notice ? `<p class="toast" role="status">${esc(notice)}</p>` : "");

function shell({ nonce, title, header, body, scripts = [], head = "" }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#10231a" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#17301f" media="(prefers-color-scheme: dark)">
<link rel="preload" href="${FONT.path}" as="font" type="font/woff2" crossorigin>${head}
<title>${esc(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body>
${header}
<main class="wrap">${body}</main>${scripts.length ? `\n<script nonce="${nonce}">${scripts.join("\n")}</script>` : ""}
</body></html>`;
}

/** The big green header with the goblin peeking over its gold edge. */
const top = (title, lead) => `<header class="top"><div class="wrap"><div><h1>${esc(title)}</h1>${lead ? `<p>${esc(lead)}</p>` : ""}</div>${GOBLIN}</div></header>`;
/** An inner screen's header: back, and where you are. */
const bar = (title, back) => `<header class="bar"><div class="wrap"><a class="back" href="${esc(back)}" aria-label="Back">${BACK}</a><h1>${esc(title)}</h1></div></header>`;

/** The pills of one choice; `options` are [value, label]. */
const pills = (name, options, chosen, cols, type = "radio") => `<div class="pills c${cols}">${options.map(([value, label]) =>
  `<label class="pill"><input type="${type}" name="${name}" value="${esc(value)}"${(Array.isArray(chosen) ? chosen.includes(value) : chosen === value) ? " checked" : ""}><span>${esc(label)}</span></label>`).join("")}</div>`;

function choices(model) {
  const full = (kind) => (kind === "food" ? model.counts.areas >= MAX_AREAS : model.counts.restaurants >= MAX_RESTAURANTS);
  const choice = (kind, href, title, text) => full(kind)
    ? `<div class="choice ${kind} full">${icon(kind, 40)}<strong>${title}</strong><span>You're watching the most this page allows (${kind === "food" ? MAX_AREAS : MAX_RESTAURANTS}). Stop one to add another.</span></div>`
    : `<a class="choice ${kind}" href="${href}">${icon(kind, 40)}<strong>${title}</strong><span>${text}</span></a>`;
  return `<h2>What do you want to watch?</h2><div class="choices">
${choice("table", "/add/table", "A restaurant table", "Get pinged when a table opens up at a place that's booked out.")}
${choice("food", "/add/food", "Discounted food nearby", "Get pinged when cafés, bakeries and shops near you sell off surplus food on Nesnězeno.")}
</div>`;
}

/** How long ago, in words. */
function ago(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  return `${Math.floor(minutes / 60)} hours ago`;
}

/** What the header says of the friend's checks: only what the runner actually did. */
function checkLine({ alerts, watches, status }) {
  if (!watches.length) return "I keep watch, so you don't have to.";
  if (!alerts.kind) return "I'm not checking yet: your alerts have nowhere to go.";
  const { check, failed, stale, idle, now } = status;
  if (idle) return "Nothing to check yet: none of the days you picked falls within how far ahead you look.";
  if (!check) return failed ? "The first check didn't go through. Trying again soon." : "Not checked yet. The first check is on its way.";
  const when = `Checked ${ago(now - check.at)}`;
  if (failed) return `${when}; the latest check didn't go through.`;
  if (stale) return `${when}, before your latest change.`;
  return check.partial ? `${when}; some sites weren't checked.` : when;
}

/** Home: the friend's watches, or the two choices when there are none. */
export function renderHome(model) {
  const { name, watches, alerts } = model;
  const checking = watches.length && alerts.kind;
  let body = toast(model.notice);
  if (!watches.length) {
    body += choices(model);
  } else {
    if (!alerts.kind) body += `<div class="missing"><p>You won't get any alerts yet. Choose where they should go.</p><a class="dark" href="/alerts">Set up alerts</a></div>`;
    body += `<ul class="watches">${watches.map((w) => `<li><a class="watch" href="/edit?id=${encodeURIComponent(w.id)}"><span class="tile ${w.kind}">${icon(w.kind, 26)}</span><span class="what"><strong>${esc(w.name)}</strong><span>${esc(w.text)}</span></span><span class="edit" aria-hidden="true">Edit</span></a></li>`).join("")}</ul>
<a class="primary" href="/add">Add a watch</a>`;
    if (alerts.kind) body += `<div class="where"><p>Alerts go to ${alerts.kind === "discord" ? "your Discord channel" : "your phone"}</p><a href="/alerts">Change</a></div>`;
  }
  body += `<p class="note">Keep your invite link somewhere safe: it's how you get back here on another phone or browser, and nobody else should have it. SeatGoblin only sends alerts; it never books or pays for anything.</p>`;
  return shell({ nonce: model.nonce, title: "Your alerts · SeatGoblin", header: top(checking ? `I'm on it, ${name}` : `Hi ${name}`, checkLine(model)), body });
}

/** Add: the two kinds of watch. */
export function renderChoose(model) {
  return shell({ nonce: model.nonce, title: "Add a watch · SeatGoblin", header: bar("Add a watch", "/"), body: choices(model) });
}

/** A restaurant's first step: paste its booking page link. */
export function renderTableLink({ nonce, url = "", error, sites }) {
  const body = `<form method="get" action="/add/table">
<label class="big" for="url">Which restaurant?</label>
<p class="lead">Open its booking page, copy the link and paste it here.</p>
${errorLine(error)}<input class="input big" id="url" name="url" type="url" inputmode="url" autocomplete="off" placeholder="https://" required value="${esc(url)}"${error ? " autofocus" : ""}>
<button class="primary" type="submit">Continue</button>
</form>
<details><summary>Which booking sites work?</summary><p class="muted">${esc(sites.join(", "))}. If a link isn't one of them, you'll be told right away.</p></details>`;
  return shell({ nonce, title: "Restaurant table · SeatGoblin", header: bar("Restaurant table", "/add"), body });
}

/** A restaurant's details, to add (`id` absent) or edit. */
export function renderTable(model) {
  const { nonce, csrf, id, site, link, fields, error, timezones } = model;
  const editing = id !== undefined;
  const v = (name) => fields.get(name) ?? "";
  const timeOptions = [["any", "Any"], ["lunch", "Lunch"], ["dinner", "Dinner"], ["custom", "Custom"]];
  const aheadOptions = [...AHEAD.map((n) => [String(n), n === 7 ? "1 week" : n === 14 ? "2 weeks" : `${n} days`]), ["custom", "Custom"]];
  const zone = timezones
    ? `<details${error?.field === "timezone" || v("timezone") ? " open" : ""}><summary>The restaurant's time zone</summary><p class="muted">${esc(site)} doesn't say which time zone its restaurants are in. Automatic means Japan time.</p>
<select id="timezone" name="timezone" aria-label="Time zone"${focus(error, "timezone")}><option value="">Automatic</option>${timezones.map((tz) => `<option${tz === v("timezone") ? " selected" : ""}>${esc(tz)}</option>`).join("")}</select></details>`
    : "";
  const inner = `${editing ? hidden("id", id) : hidden("url", v("url"))}
${errorLine(error)}<div class="fields">
<div><p class="muted site">${esc(site)}: <a href="${esc(link)}" rel="noreferrer">${esc(link)}</a>${editing ? "" : ` <a href="/add/table?change=${encodeURIComponent(v("url"))}">Change</a>`}</p></div>
<div><label class="label" for="name">Restaurant name</label><input class="input" id="name" name="name" maxlength="80" autocomplete="off" value="${esc(v("name"))}"${focus(error, "name")}></div>
<div class="stepper"><label class="label" for="party">People</label><span><button type="button" data-step="-1" aria-label="One person fewer" hidden>−</button><input id="party" name="party" type="number" inputmode="numeric" min="1" max="${MAX_PARTY}" required value="${esc(v("party"))}"${focus(error, "party")}><button type="button" data-step="1" aria-label="One person more" hidden>+</button></span></div>
<fieldset><legend>Days that suit you</legend>${pills("weekdays", WEEKDAYS.map((day) => [day, DAY_NAMES[day]]), fields.getAll("weekdays"), 7, "checkbox")}<p class="muted">None or all of them means any day.</p></fieldset>
<fieldset><legend>Time</legend>${pills("time", timeOptions, v("time"), 4)}
<div class="custom"><label>From<input class="input" id="after" name="after" type="time" value="${esc(v("after"))}"${focus(error, "after")}></label><label>Until<input class="input" id="before" name="before" type="time" value="${esc(v("before"))}"${focus(error, "before")}></label></div></fieldset>
<fieldset><legend>How far ahead</legend>${pills("ahead", aheadOptions, v("ahead"), 5)}
<div class="custom one"><label>Days ahead, 1 to ${MAX_DAYS_AHEAD}<input class="input" id="ahead-custom" name="ahead-custom" inputmode="numeric" value="${esc(v("ahead-custom"))}"${focus(error, "ahead-custom")}></label></div></fieldset>
</div>${zone}
<p class="sentence" id="sentence" aria-live="polite">${esc(sentence(fieldsWatch("table", fields)))}</p>
<button class="primary" type="submit">${editing ? "Save changes" : "Start watching"}</button>
${editing ? `<button class="stop" type="submit" formaction="/remove">Stop watching</button>` : ""}`;
  const body = form(editing ? "/edit" : "/restaurants/add", csrf, inner, ` data-kind="table" novalidate`);
  return shell({ nonce, title: "Restaurant table · SeatGoblin", header: bar("Restaurant table", editing ? "/" : `/add/table?change=${encodeURIComponent(v("url"))}`), body, scripts: [LIVE] });
}

/** A food area, to add or edit. */
export function renderFood(model) {
  const { nonce, csrf, id, fields, error } = model;
  const editing = id !== undefined;
  const v = (name) => fields.get(name) ?? "";
  const radiusOptions = [...RADII.map((n) => [String(n), `${n} km`]), ["custom", "Custom"]];
  const priceOptions = [["any", "Any"], ...PRICES.map((n) => [String(n), `${n} Kč`]), ["custom", "Custom"]];
  const inner = `${editing ? hidden("id", id) : ""}
${errorLine(error)}<div class="fields">
<div><label class="label" for="place">Address or area</label>
<div class="combo"><input class="input" id="place" name="place" autocomplete="off" aria-describedby="place-status" placeholder="A street, a district or a town" value="${esc(v("place"))}"${focus(error, "place")}>
<ul id="place-list" role="listbox" aria-label="Places" hidden></ul><a class="credit" id="place-credit" href="https://www.openstreetmap.org/copyright" hidden>© OpenStreetMap contributors</a></div>
<p class="muted status" id="place-status" role="status"></p>
<input type="hidden" id="picked" name="picked" value="${esc(v("picked"))}"><input type="hidden" id="picked-at" name="picked-at" value="${esc(v("picked-at"))}">
<button class="outline locate" type="button" id="locate" hidden>Use my location</button>
<details id="coordinates"${error?.field === "lat" || (v("lat") && !v("picked")) ? " open" : ""}><summary>Enter coordinates instead</summary>
<p class="muted">On a map app, press and hold a spot to see its two numbers.</p>
<div class="custom"><label>Latitude<input class="input" id="lat" name="lat" inputmode="decimal" placeholder="50.0755" value="${esc(v("lat"))}"${focus(error, "lat")}></label><label>Longitude<input class="input" id="lon" name="lon" inputmode="decimal" placeholder="14.4378" value="${esc(v("lon"))}"></label></div></details></div>
<fieldset><legend>Within</legend>${pills("radius", radiusOptions, v("radius"), 5)}
<div class="custom one"><label>Kilometres, up to ${MAX_RADIUS_KM}<input class="input" id="radius-custom" name="radius-custom" inputmode="decimal" value="${esc(v("radius-custom"))}"${focus(error, "radius-custom")}></label></div></fieldset>
<fieldset><legend>Highest price</legend>${pills("price", priceOptions, v("price"), 5)}
<div class="custom one"><label>Crowns<input class="input" id="price-custom" name="price-custom" inputmode="numeric" value="${esc(v("price-custom"))}"${focus(error, "price-custom")}></label></div></fieldset>
</div>
<p class="sentence" id="sentence" aria-live="polite">${esc(sentence(fieldsWatch("food", fields)))}</p>
<button class="primary" type="submit">${editing ? "Save changes" : "Start watching"}</button>
${editing ? `<button class="stop" type="submit" formaction="/remove">Stop watching</button>` : ""}`;
  const body = form(editing ? "/edit" : "/offers/add", csrf, inner, ` data-kind="food" novalidate`);
  return shell({ nonce, title: "Discounted food · SeatGoblin", header: bar("Discounted food", editing ? "/" : "/add"), body, scripts: [LIVE, PLACES] });
}

/**
 * Without JavaScript, typed words come here: the places they match, to pick
 * one, or why there are none. The distance and price ride along unchanged.
 */
export function renderPlaces(model) {
  const { nonce, csrf, id, action, query, places, refusal, carried } = model;
  const keep = `${id !== undefined ? hidden("id", id) : ""}${carried.map(([name, value]) => hidden(name, value)).join("")}`;
  // Words and coordinates are separate posts, so neither is ever saved over the other.
  const again = `${form(action, csrf, `${keep}
<label class="label" for="place">${places?.length ? "Not there? Try other words" : "Try other words"}</label><input class="input" id="place" name="place" autocomplete="off" value="${esc(query)}"${places?.length ? "" : " autofocus"}>
<button class="outline locate" type="submit">Search</button>`)}
<details${refusal ? " open" : ""}><summary>Enter coordinates instead</summary>${form(action, csrf, `${keep}<p class="muted">On a map app, press and hold a spot to see its two numbers.</p>
<div class="custom"><label>Latitude<input class="input" name="lat" inputmode="decimal" placeholder="50.0755"></label><label>Longitude<input class="input" name="lon" inputmode="decimal" placeholder="14.4378"></label></div>
<button class="outline locate" type="submit">Use these coordinates</button>`)}</details>`;
  let body;
  if (refusal) {
    body = `<p class="error" role="alert">${esc(refusal)}</p>${again}`;
  } else if (!places.length) {
    body = `<p class="lead">Nothing found for “${esc(query)}”. Try a street, a district or a town.</p>${again}`;
  } else {
    body = `${form(action, csrf, `${keep}<fieldset><legend>Which place do you mean?</legend><div class="results">${places.map((place, i) =>
      `<label class="pill"><input type="radio" name="pick" value="${esc(`${place.lat},${place.lon},${place.label}`)}"${i === 0 ? " checked" : ""}><span>${esc(place.label)}</span></label>`).join("")}</div>
<a class="credit" href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a></fieldset>
<button class="primary" type="submit">${id !== undefined ? "Save changes" : "Start watching"}</button>`)}
<div class="later">${again}</div>`;
  }
  return shell({ nonce, title: "Pick a place · SeatGoblin", header: bar("Pick a place", id !== undefined ? `/edit?id=${encodeURIComponent(id)}` : "/add/food"), body });
}

/** Where alerts go: the friend's phone through ntfy, or a Discord channel. */
export function renderAlerts(model) {
  const { nonce, csrf, alerts, via, notice, error } = model;
  const tabs = `<nav class="pills c2 via" aria-label="Where alerts go"><a href="/alerts?via=phone"${via === "phone" ? ` aria-current="page"` : ""}>Phone</a><a href="/alerts?via=discord"${via === "discord" ? ` aria-current="page"` : ""}>Discord</a></nav>`;
  const test = form("/alerts/test", csrf, `<button class="outline" type="submit">Send a test alert</button>`);
  let body;
  if (via === "phone") {
    const ntfy = alerts.ntfy;
    const channel = !ntfy
      ? `<span class="muted">Your channel is made for you and only you.</span>${form("/alerts/ntfy", csrf, `<button class="outline gap" type="submit">Make my channel</button>`)}`
      : `<span class="muted">In ntfy, tap + and paste this name${ntfy.server ? `, with <strong>${esc(ntfy.server)}</strong> as the server (under "Use another server")` : ""}.</span>
<span class="channel"><code id="topic">${esc(ntfy.topic)}</code><button class="outline" type="button" data-copy="topic" hidden>Copy</button></span>
<span class="links"><a href="${esc(ntfy.app)}">Open in the ntfy app (Android)</a><a href="${esc(ntfy.web)}">Open your channel in the browser</a></span>
<span class="qr-block">${qrSvg(ntfy.web, "QR code of your channel's web page")}<span class="muted">On a computer? Scan this with your phone's camera to open your channel there.</span></span>
<span class="muted">Anyone with the channel name can read your alerts, so keep it to yourself.</span>`;
    const tryIt = alerts.kind === "ntfy"
      ? `${test}`
      : ntfy ? form("/alerts/ntfy", csrf, `<span class="muted">Your alerts go to Discord now.</span><button class="outline gap" type="submit">Send them to my phone instead</button>`) : `<span class="muted">Once your channel is made, send yourself a test alert.</span>`;
    body = `<ol class="steps">
<li><strong>Install ntfy</strong><span class="muted">It's a free app that shows the alerts. <a href="https://apps.apple.com/app/ntfy/id1625396347">iPhone</a> or <a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy">Android</a></span></li>
<li><strong>Add your private channel</strong>${channel}</li>
<li><strong>Try it</strong>${tryIt}</li>
</ol>`;
  } else {
    const current = alerts.kind === "discord" ? `<p class="lead">Alerts go to your Discord channel, through the webhook ending in <code>${esc(alerts.masked)}</code>.</p>${test}<h2 class="later">Use a different channel</h2>` : "";
    body = `${current}${form("/alerts/discord", csrf, `<label class="label" for="webhook">Discord webhook link</label><p class="muted">In Discord, open the channel's settings, then Integrations, Webhooks, New Webhook, Copy Webhook URL.</p>
<input class="input gap" id="webhook" name="webhook" type="url" inputmode="url" autocomplete="off" placeholder="https://discord.com/api/webhooks/…" required${error ? " autofocus" : ""}>
<button class="primary" type="submit">Use this channel</button>`)}`;
  }
  const done = alerts.kind ? `<a class="primary later" href="/">Done</a>` : `<p class="note"><a href="/">Back to your watches</a></p>`;
  return shell({ nonce, title: "Your alerts · SeatGoblin", header: bar("Your alerts", "/"), body: `${toast(notice)}${errorLine(error)}${tabs}${body}${done}`, scripts: alerts.ntfy && via === "phone" ? [COPY] : [] });
}

/** A watch the friend opened that is no longer on their list. */
export function renderMissingWatch(nonce) {
  return shell({ nonce, title: "SeatGoblin", header: bar("Not on your list", "/"), body: `<p class="lead">That watch isn't on your list any more. It may have been changed or stopped in another tab.</p><a class="primary" href="/">See your watches</a>` });
}

/** A short page of its own, in the home screen's look. */
const shortPage = (nonce, title, lead, inner = "", head = "") => shell({ nonce, title: "SeatGoblin", header: top(title, lead), body: inner, head });

/** On to `href`: by itself when `refresh`, else when the friend presses the link. */
export function renderContinue(nonce, href, refresh = true) {
  return shortPage(nonce, "SeatGoblin", null, `<a class="primary" href="${esc(href)}">Continue to your alerts</a>`, refresh ? `<meta http-equiv="refresh" content="0;url=${esc(href)}">` : "");
}

/** An invite link opened in a browser already signed in as someone else: nothing changes unless they ask. */
export function renderSwitch({ nonce, csrf, current, next, invite }) {
  return shortPage(nonce, `You're signed in as ${current}`, `This link is ${next}'s.`, `<p class="lead">Switch this browser to ${esc(next)}'s alerts?</p>
${form("/switch", csrf, `${hidden("invite", invite)}<button class="primary" type="submit">Switch to ${esc(next)}</button>`)}
<p class="note"><a href="/">Stay as ${esc(current)}</a></p>`);
}

/** A switch to a link that stopped working: the friend stays who they are. */
export function renderDeadInvite(nonce, current) {
  return shortPage(nonce, "That invite link no longer works", `You're still signed in as ${current}.`, `<p class="lead">Ask whoever invited you for a new link.</p><a class="primary" href="/">Back to your alerts</a>`);
}

/** For a browser whose sign-in was replaced or revoked. */
export function renderGone(nonce) {
  return shortPage(nonce, "Open your invite link again", "This browser's sign-in no longer works.", `<p class="lead">Open the invite link you were sent. If that doesn't work either, ask whoever invited you for a new one.</p>`);
}
