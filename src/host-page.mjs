// The hosted pages a friend manages their alerts on, one screen per route.
// Server-rendered and usable without JavaScript: links, radios, checkboxes and
// form posts do everything, and the nonce'd scripts only add the address
// suggestions, the location button, the copy buttons, the busy buttons and
// the live summary. Every dynamic value is escaped at its HTML sink.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { escapeHTML as esc } from "./html.mjs";
import { MAX_PARTY, WEEKDAYS } from "./targets.mjs";
import { MAX_AREAS, MAX_DAYS_AHEAD, MAX_RADIUS_KM, MAX_RESTAURANTS } from "./host-store.mjs";
import { MIN_QUERY, MIN_RADIUS_KM, approximate, holds } from "./host-places.mjs";
import { addDays, humanDate, localParts } from "./time.mjs";

/** A file of the checkout the host serves itself, under a path that changes with its bytes, so a browser keeps it for good. */
function asset(file, type) {
  const bytes = fs.readFileSync(new URL(`../${file}`, import.meta.url));
  return { bytes, type, path: `/${file.replace(/(\.\w+)$/, `-${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}$1`)}` };
}
/** Gabarito (SIL OFL, fonts/OFL.txt). */
export const FONT = asset("fonts/gabarito.woff2", "font/woff2");
// Leaflet 1.9.4 (BSD-2-Clause, vendor/leaflet/LICENSE), its dist files byte for byte from npm's
// leaflet-1.9.4.tgz, integrity sha512-nxS1ynzJOmOlHp+iL3FyWqK89GtNL8U8rvlMOsQdTTssxZwCXh8N2NB3GDQOL+YR3XnWyZAxwQixURb+FA74PA==.
// Only the screens with a map load it.
const LEAFLET = { js: asset("vendor/leaflet/leaflet.js", "text/javascript; charset=utf-8"), css: asset("vendor/leaflet/leaflet.css", "text/css; charset=utf-8") };
export const ASSETS = [FONT, LEAFLET.js, LEAFLET.css];
/** Where a map's tiles come from: OpenStreetMap's own, asked by the friend's browser. */
export const TILES = "https://tile.openstreetmap.org";

// The presets each choice offers; "custom" opens a field for any other value.
export const TIMES = { any: ["", ""], lunch: ["11:00", "15:00"], dinner: ["17:00", "22:00"] };
export const AHEAD = [7, 14, 30, 60];
export const RADII = [1, 3, 5, 10];
export const PRICES = [100, 150, 200];
const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
// The zone a restaurant on a site without one of its own is read in, unless the friend picks another.
export const DEFAULT_ZONE = "Asia/Tokyo";

// One colour, one variable: the dark scheme only redefines them.
const STYLE = `
@font-face{font-family:Gabarito;src:url(${FONT.path}) format("woff2");font-weight:500 700;font-display:swap}
:root{color-scheme:light dark;--ground:#fbfcfa;--text:#17211c;--muted:#4f5e56;--line:#dde5df;--control:#6f8479;--field:#fff;--accent:#1d7a45;--on-accent:#fff;--chosen:#10231a;--on-chosen:#fff;--header:#10231a;--on-header:#fff;--header-muted:#c4d6cb;--gold:#f2c14e;--focus:#8a5d00;--table:#c9f3d6;--table-muted:#2f4238;--food:#fbe7b2;--food-muted:#4a3f1d;--toast:#d9f5e2;--danger:#a3221a;--code:#e8eee9}
@media (prefers-color-scheme:dark){:root{--ground:#0e1512;--text:#e4ece7;--muted:#a3b5aa;--line:#24332c;--control:#5c7267;--field:#152019;--accent:#7be495;--on-accent:#10231a;--chosen:#7be495;--on-chosen:#10231a;--header:#17301f;--focus:#f2c14e;--table:#1f4a30;--table-muted:#c4d6cb;--food:#4a3b12;--food-muted:#e8d9b0;--toast:#1f4a30;--danger:#ff9b8f;--code:#1a2620}.map .leaflet-tile-pane{filter:brightness(.6) contrast(1.2) saturate(.6)}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--ground);color:var(--text);font:500 17px/1.45 Gabarito,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent);text-underline-offset:2px}
button,input,select{font:inherit;color:inherit}button{cursor:pointer}button:disabled{cursor:default;opacity:.7}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.wrap{max-width:600px;margin:0 auto;padding:0 20px}
h1,h2{margin:0;font-weight:700;line-height:1.15}
p{margin:0}
.top{background:var(--header);color:var(--on-header);border-bottom:10px solid var(--gold)}
.top .wrap{display:flex;justify-content:space-between;align-items:flex-end;gap:8px;padding-top:24px}
.top div{padding-bottom:22px;min-width:0}.top h1{font-size:30px;overflow-wrap:anywhere}.top p{margin-top:8px;color:var(--header-muted);font-size:16px}
.goblin{display:block;flex:none;width:140px;height:64px;margin-bottom:-7px}
.bar{border-bottom:4px solid var(--gold)}.bar .wrap{display:flex;align-items:center;gap:4px;padding:10px 8px}.bar h1{font-size:21px;overflow-wrap:anywhere}
.back{flex:none;width:44px;height:44px;display:grid;place-items:center;color:var(--text);border-radius:10px}
main.wrap{padding-top:20px;padding-bottom:48px}
.lead{margin:8px 0 16px;color:var(--muted)}.muted{color:var(--muted);font-size:15px}.site{overflow-wrap:anywhere}
.toast{margin:0 0 16px;padding:12px 14px;border-radius:10px;background:var(--toast);font-weight:600}
.error{margin:6px 0 0;color:var(--danger);font-weight:600}.error.top-error{margin:0 0 16px}
[aria-invalid=true]{border-color:var(--danger)!important;outline:2px solid var(--danger);outline-offset:1px}
.setup{margin:0 0 20px;padding:16px;border-radius:14px;background:var(--code)}.setup strong{display:block;font-size:19px;font-weight:700}.setup p{margin-top:4px;color:var(--muted)}.setup .primary{margin-top:14px}
.watches{list-style:none;margin:0;padding:0}
.watch{display:flex;align-items:center;gap:14px;min-height:76px;padding:14px 0;border-bottom:1px solid var(--line);color:var(--text);text-decoration:none}
.watch .what{flex:1;min-width:0}.watch strong{display:block;font-size:18px;font-weight:600;overflow-wrap:anywhere}.watch .what span{display:block;color:var(--muted);font-size:15px}
.watch .what .now{margin-top:2px;color:var(--text);font-weight:600}.watch .go{flex:none;color:var(--accent)}
.now{font-weight:600}
.seen{list-style:none;margin:8px 0 0;padding:0}.seen li{border-bottom:1px solid var(--line)}
.seen a,.seen .item{display:block;padding:12px 0;color:var(--text);text-decoration:none}.seen strong{display:block;font-weight:600;overflow-wrap:anywhere}.seen span{display:block;color:var(--muted);font-size:15px;overflow-wrap:anywhere}
.seen a strong{color:var(--accent)}
.tile{flex:none;width:46px;height:46px;border-radius:12px;display:grid;place-items:center}
.tile.table,.choice.table{background:var(--table)}.tile.food,.choice.food{background:var(--food)}
.primary{display:flex;align-items:center;justify-content:center;width:100%;min-height:54px;margin-top:20px;padding:8px 18px;border:0;border-radius:12px;background:var(--accent);color:var(--on-accent);font-size:18px;font-weight:600;text-decoration:none;text-align:center}
.outline{display:inline-flex;align-items:center;justify-content:center;min-height:48px;padding:0 18px;border:2px solid var(--accent);border-radius:10px;background:var(--field);color:var(--accent);font-weight:600;text-decoration:none}
.outline.wide{display:flex;width:100%;min-height:52px;margin-top:12px}
.quiet{display:inline-flex;align-items:center;min-height:44px;padding:0;border:0;background:none;color:var(--accent);font-weight:600;text-decoration:underline;text-underline-offset:2px}
.stop{display:block;width:100%;min-height:48px;margin-top:8px;border:0;background:none;color:var(--danger);font-weight:600}
.where{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:0 0 8px}.where p{color:var(--muted);font-size:15px}.where a{display:inline-flex;align-items:center;min-height:44px;font-weight:600;text-decoration:none}
.choices{display:flex;flex-direction:column;gap:12px}
.choice{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:20px;border-radius:16px;color:var(--text);text-decoration:none}
.choice strong{font-size:21px;font-weight:700}.choice.table span{color:var(--table-muted)}.choice.food span{color:var(--food-muted)}
.choice.full{opacity:.75}
h2{margin:4px 0 14px;font-size:22px}
.fields{display:flex;flex-direction:column;gap:22px}
label.big{display:block;font-size:22px;line-height:1.2;font-weight:700}
.label,legend{display:block;margin:0 0 8px;padding:0;font-weight:600}
fieldset{margin:0;padding:0;border:0;min-width:0}
.input,select{width:100%;height:50px;padding:0 14px;border:2px solid var(--control);border-radius:12px;background:var(--field)}
.input.big{height:54px}
.pills{display:grid;gap:6px}.c2{grid-template-columns:repeat(2,minmax(0,1fr))}.c4{grid-template-columns:repeat(4,minmax(0,1fr))}.c5{grid-template-columns:repeat(5,minmax(0,1fr))}.c7{grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}
.pill{position:relative}.pill input{position:absolute;opacity:0;width:1px;height:1px;margin:0}
.pill span{display:flex;align-items:center;justify-content:center;gap:3px;height:48px;padding:0 2px;border:2px solid var(--control);border-radius:10px;background:var(--field);font-size:15px;font-weight:600;text-align:center;line-height:1.1;cursor:pointer}
.pill input:checked+span{background:var(--chosen);border-color:var(--chosen);color:var(--on-chosen)}
.pill input:checked+span::before{content:"✓";content:"✓" / "";flex:none}
.pill input:focus-visible+span{outline:3px solid var(--focus);outline-offset:2px}
.custom{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}.custom label{font-size:15px}.custom .input{display:block;margin-top:4px;height:48px}
.custom.one{grid-template-columns:minmax(0,1fr)}
fieldset:has(input[value=custom]:not(:checked)) .custom{display:none}
.stepper{display:flex;align-items:center;justify-content:space-between;gap:8px}
.stepper span{display:flex;align-items:center;gap:8px}
.stepper button{width:48px;height:48px;border:2px solid var(--control);border-radius:12px;background:var(--field);font-size:24px;line-height:1}
.stepper input{width:64px;height:48px;border:2px solid var(--control);border-radius:12px;background:var(--field);text-align:center;font-size:22px;font-weight:700}
.sentence{margin:24px 0 0;padding-top:16px;border-top:1px solid var(--line);font-size:18px}
.next{margin-top:20px;color:var(--muted);font-size:15px}
.sentence+.primary,.next+.primary{margin-top:12px}
details{margin-top:14px}summary{display:flex;align-items:center;min-height:44px;color:var(--accent);font-weight:600;cursor:pointer}
.combo{position:relative}
.combo ul{list-style:none;margin:6px 0 0;padding:4px;border:2px solid var(--control);border-radius:12px;background:var(--field)}
.combo li{padding:11px 10px;min-height:44px;border-radius:8px;cursor:pointer}
.combo li[aria-selected=true]{background:var(--chosen);color:var(--on-chosen)}
.credit{display:block;margin:6px 4px 2px;font-size:14px;color:var(--muted)}
.results{display:flex;flex-direction:column;gap:6px;margin:0 0 6px}
.results .pill span{justify-content:flex-start;padding:0 14px;min-height:52px;height:auto;font-size:16px;text-align:left}
.locate{display:flex;align-items:center;justify-content:center;width:100%;min-height:52px;margin-top:10px}
.status{margin-top:6px}
.area-map{margin:12px 0 16px}
.map{height:min(60vw,280px);border:2px solid var(--line);border-radius:12px;isolation:isolate;background:var(--code)}
.map .area{stroke:var(--accent);stroke-width:3;fill:var(--accent);fill-opacity:.12}.map .you{stroke:var(--field);stroke-width:3;fill:var(--text);fill-opacity:1}
.handle{touch-action:none;cursor:grab}.handle::after{content:"";position:absolute;inset:9px;border-radius:50%;background:var(--accent);border:4px solid var(--field);box-shadow:0 1px 4px #0008}
.area-map p{display:flex;justify-content:space-between;flex-wrap:wrap;gap:0 12px;margin-top:4px}.area-map .credit{margin:0}
.steps{margin:0;padding:0 0 0 24px;display:flex;flex-direction:column;gap:22px}.steps strong{display:block;font-weight:600}.steps .muted{display:block;font-size:16px}
.steps .done{color:var(--muted)}
.channel{display:flex;flex-direction:column;align-items:flex-start;gap:8px;margin-top:10px}
.channel code{align-self:stretch;padding:11px 12px;border-radius:10px;background:var(--code);overflow-wrap:anywhere;font:inherit;font-size:15px;user-select:all;-webkit-user-select:all}
.fixes{margin:8px 0 0;padding-left:20px;display:flex;flex-direction:column;gap:6px}
.phones{margin-top:28px}
.gap{margin-top:10px}.later{margin-top:28px}h2.later{margin-top:28px}
.note{margin-top:32px;color:var(--muted);font-size:15px}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
[hidden]{display:none!important}
@media (min-width:700px){main.wrap{padding-top:28px}}
/* Pills get too tight for their words and a checkmark below this: four go two to a row, five three, the days four. */
@media (max-width:439px){.c4{grid-template-columns:repeat(2,minmax(0,1fr))}.c5{grid-template-columns:repeat(3,minmax(0,1fr))}.c7{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media (max-width:359px){.wrap{padding:0 14px}.goblin{width:110px;height:50px;margin-bottom:-6px}.top h1{font-size:26px}.pill span{font-size:14px}}
`;

const GOBLIN = `<svg class="goblin" viewBox="30 204 452 206" aria-hidden="true"><path d="M150 252 C103 243 60 224 34 228 C42 294 88 340 150 344 Z M362 252 C409 243 452 224 478 228 C470 294 424 340 362 344 Z" fill="#3FB36B"/><path d="M116 386 C104 284 160 208 256 208 C352 208 408 284 396 386 Z" fill="#7BE495"/><g fill="#FBF8E9"><circle cx="204" cy="318" r="46"/><circle cx="308" cy="318" r="46"/></g><g fill="#10231A"><circle cx="215" cy="325" r="21"/><circle cx="319" cy="325" r="21"/></g><path d="M84 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M117 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M150 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M334 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M367 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z M400 374 a14 14 0 0 1 28 0 v22 a14 14 0 0 1 -28 0 Z" fill="#3FB36B"/></svg>`;
const icon = (kind, size) => kind === "food"
  ? `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8 H19 L18 20 H6 Z M9 8 V6 A3 3 0 0 1 15 6 V8"/></svg>`
  : `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 9 H21 M12 9 V19 M8 19 H16"/></svg>`;
const NEXT = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5 L16 12 L9 19"/></svg>`;
const BACK = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5 L8 12 L15 19"/></svg>`;

/**
 * What a watch is, in words: "Table for 2, Fri or Sat, 17:00 to 22:00, next
 * 30 days" or "Food within 3 km, up to 150 Kč". Empty while its times are no
 * range. The page's script runs this same source, with its own DAY_NAMES.
 */
function describe(w) {
  if (w.kind === "food") return `Food within ${w.radius || "?"} km${w.price ? `, up to ${w.price} Kč` : ", any price"}`;
  if (w.after && w.before && w.after >= w.before) return "";
  const picked = Object.keys(DAY_NAMES).filter((day) => w.weekdays.includes(day)).map((day) => DAY_NAMES[day]);
  const days = picked.length === 0 || picked.length === 7 ? "any day" : picked.join(", ").replace(/, (\w+)$/, " or $1");
  const time = w.after && w.before ? `${w.after} to ${w.before}` : w.after ? `from ${w.after}` : w.before ? `until ${w.before}` : "any time";
  const ahead = Number(w.ahead) === 1 ? "today" : `next ${w.ahead || "?"} days`;
  return `Table for ${w.party || "?"}, ${days}, ${time}, ${ahead}`;
}

/** A form's fields as `describe` reads them. Self-contained, as it is. */
function formWatch(kind, get, getAll, times) {
  const pick = (name) => (get(name) === "custom" ? get(`${name}-custom`) : get(name));
  if (kind === "food") return { kind, radius: pick("radius"), price: pick("price") === "any" ? "" : pick("price") };
  const [after, before] = get("time") === "custom" ? [get("after"), get("before")] : times[get("time")] ?? ["", ""];
  return { kind, party: get("party"), weekdays: getAll("weekdays"), after, before, ahead: pick("ahead") };
}

/** What a form's fields will watch, as the server reads them. */
const fieldsWatch = (kind, fields) => formWatch(kind, (name) => fields.get(name) ?? "", (name) => fields.getAll(name), TIMES);

/** A watch's form fields in words, as Home lists it. */
export const summary = (kind, fields) => describe(fieldsWatch(kind, fields));

// Keeps the restaurant's summary in step with its form, and the people buttons working.
const LIVE = `
${describe}
${formWatch}
const form = document.querySelector("form[data-kind]");
const said = document.getElementById("sentence");
const TIMES = ${JSON.stringify(TIMES)};
const DAY_NAMES = ${JSON.stringify(DAY_NAMES)};
const update = () => {
  const data = new FormData(form);
  said.textContent = describe(formWatch(form.dataset.kind, (name) => data.get(name) ?? "", (name) => data.getAll(name), TIMES));
  said.hidden = !said.textContent;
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
// a combobox by the ARIA pattern. Picking fills the spot and remembers what
// was picked; any later change to the text forgets it, so an old spot is
// never saved under new words. The browser's location is rounded here, before
// anything sees it, and named by this server's /places/reverse.
const PLACES = `
const input = document.getElementById("place");
const list = document.getElementById("place-list");
const status = document.getElementById("place-status");
const credit = document.getElementById("place-credit");
const [lat, lon, picked, pickedAt] = ["lat", "lon", "picked", "picked-at"].map((id) => document.getElementById(id));
const typed = document.getElementById("coordinates");
const say = (text) => {
  status.textContent = text;
  status.hidden = !text;
};
// Two decimals, about a kilometre: the most this page ever keeps of a spot.
const rough = ${approximate};
// The friend's own location, rounded, while the spot came from it.
let here = null;
// How many times the friend has changed the place: a name arriving for a spot is not one.
let acts = 0;
/** The typed coordinates, rounded, once they are a whole pair. */
const spotOf = () => {
  const pair = [lat.value, lon.value].map((value) => value.trim());
  if (!pair.every((value) => /^-?\\d+(?:[.,]\\d+)?$/.test(value))) return null;
  const [la, lo] = pair.map((value) => rough(Number(value.replace(",", "."))));
  return Math.abs(la) <= 90 && Math.abs(lo) <= 180 ? { lat: la, lon: lo } : null;
};
/** The area around a rounded spot, by its town or quarter, else "Near …". */
const nameOf = async (spot) => {
  try {
    const response = await fetch("/places/reverse?lat=" + spot.lat + "&lon=" + spot.lon, { headers: { Accept: "application/json" } });
    const body = await response.json();
    if (response.ok && typeof body.place?.label === "string") return body.place.label;
  } catch {}
  return "Near " + spot.lat + ", " + spot.lon;
};
// Without this script the box is plain text that posts to a screen of places.
for (const [name, value] of [["role", "combobox"], ["aria-autocomplete", "list"], ["aria-expanded", "false"], ["aria-controls", "place-list"]]) input.setAttribute(name, value);
let places = [];
let active = -1;
let timer;
let pending;
const close = () => {
  list.hidden = true;
  credit.hidden = true;
  list.replaceChildren();
  places = [];
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
  active = -1;
};
/** Fills the spot and its name, and the friend's own location when the spot came from it. */
const choose = (place, location = null) => {
  acts++;
  here = location;
  input.value = place.label;
  lat.value = String(rough(place.lat));
  lon.value = String(rough(place.lon));
  picked.value = place.label;
  pickedAt.value = lat.value + "," + lon.value;
  say("");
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
  say(open ? "" : "No matches. Try a nearby street or town.");
  if (!open) typed.open = true;
};
const failed = (text) => {
  close();
  say(text);
  typed.open = true;
};
const search = async () => {
  const query = input.value.trim();
  pending?.abort();
  if ([...query].length < ${MIN_QUERY}) return say("");
  const controller = new AbortController();
  pending = controller;
  say("Searching…");
  try {
    const response = await fetch("/places?q=" + encodeURIComponent(query), { signal: controller.signal, headers: { Accept: "application/json" } });
    const body = await response.json();
    if (controller !== pending) return;
    if (!response.ok) return failed(body.error);
    show(body.places.filter((place) => typeof place.label === "string" && Number.isFinite(place.lat) && Number.isFinite(place.lon)));
  } catch (err) {
    if (err.name === "AbortError" || controller !== pending) return;
    failed("Address search isn't working right now. Use your location, or enter coordinates.");
  }
};
input.addEventListener("input", () => {
  acts++;
  if (picked.value && input.value !== picked.value) {
    lat.value = lon.value = picked.value = pickedAt.value = "";
    here = null;
  }
  pending?.abort();
  close();
  say("");
  clearTimeout(timer);
  timer = setTimeout(search, 350);
});
// Typed coordinates forget a pick; once they are a whole pair, they are the
// place, and their own words replace any typed for a lookup.
for (const field of [lat, lon]) field.addEventListener("input", () => {
  acts++;
  picked.value = pickedAt.value = "";
  here = null;
  const spot = spotOf();
  if (!spot) return;
  clearTimeout(timer);
  pending?.abort();
  close();
  input.value = picked.value = "Near " + spot.lat + ", " + spot.lon;
  pickedAt.value = spot.lat + "," + spot.lon;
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
    // Anything the friend does to the place while the answer is on its way wins over it.
    const asked = acts;
    const still = () => acts === asked || (status.textContent === "Finding you…" && say(""));
    say("Finding you…");
    navigator.geolocation.getCurrentPosition(async (position) => {
      const spot = { lat: rough(position.coords.latitude), lon: rough(position.coords.longitude) };
      const label = still() && (await nameOf(spot));
      if (label && still()) choose({ ...spot, label }, spot);
    }, () => still() && say("Location unavailable. Enter an address instead."), { timeout: 15000 });
  });
}`;

// The area on a map, an extra: its box stays hidden until Leaflet's script and
// style are in, and hides for good when either is missing or the first tile
// fails, leaving the page as it is without it. The map pans only to fit the
// area, so a finger on it scrolls the page; two zoom it about the area's
// centre, which stays in view. The tiles are asked with this page's origin, never its path.
const AREA_MAP = `
const withLeaflet = (run) => (window.L ? run() : document.getElementById("leaflet").addEventListener("load", run));
/** Draws into \`wrap\` as \`show(spot, km, here)\`; with \`moved\`, a handle moves the spot and \`moved\` gets it, rounded. */
const areaMap = (wrap, moved) => {
  let map, circle, handle, you, loaded = false, broken = false, fitted = false;
  const off = () => {
    broken = true;
    wrap.hidden = true;
    map.remove();
  };
  const build = () => {
    // Leaflet cancels a tile by loading a data: image into it, which this
    // page's policy refuses; taking its src away cancels it as well.
    const Tiles = L.TileLayer.extend({
      _removeTile(key) {
        this._tiles[key]?.el.removeAttribute("src");
        return L.GridLayer.prototype._removeTile.call(this, key);
      },
      _abortLoading() {
        for (const key in this._tiles) {
          const { coords, el } = this._tiles[key];
          if (coords.z === this._tileZoom) continue;
          el.onload = el.onerror = null;
          if (el.complete) continue;
          el.removeAttribute("src");
          el.remove();
          delete this._tiles[key];
        }
      },
    });
    const zoom = moved ? "center" : false;
    map = L.map(wrap.querySelector(".map"), { zoomSnap: 0.5, zoomControl: false, attributionControl: false, keyboard: false, dragging: false, scrollWheelZoom: false, boxZoom: false, doubleClickZoom: zoom, touchZoom: zoom });
    // A style that failed to load can still leave a sheet behind: Leaflet's own rule is the test.
    if (getComputedStyle(map.getPane("mapPane")).position !== "absolute") return off();
    new Tiles("${TILES}/{z}/{x}/{y}.png", { maxZoom: 19, referrerPolicy: "strict-origin" })
      .on("tileload", () => (loaded = true))
      .on("tileerror", () => loaded || broken || off())
      .addTo(map);
    circle = L.circle([0, 0], { radius: 1, className: "area", interactive: false }).addTo(map);
    you = L.circleMarker([0, 0], { radius: 7, className: "you", interactive: false });
    if (!moved) return;
    handle = L.marker([0, 0], { icon: L.divIcon({ className: "handle", iconSize: [44, 44] }), draggable: true, keyboard: false }).addTo(map);
    handle.on("drag", () => circle.setLatLng(handle.getLatLng()));
    handle.on("dragend", () => {
      const at = handle.getLatLng();
      moved({ lat: rough(at.lat), lon: rough(at.lng) });
    });
  };
  return (spot, km, here) => {
    if (broken || !window.L) return;
    wrap.hidden = !spot;
    if (!spot) return;
    if (map) map.invalidateSize();
    else build();
    if (broken) return;
    const at = L.latLng(spot.lat, spot.lon);
    handle?.setLatLng(at);
    if (here) you.setLatLng([here.lat, here.lon]).addTo(map);
    else you.remove();
    // Without a distance the form takes, no circle, and the map stays as it is so the form below it doesn't move.
    if (!km) {
      circle.remove();
      // Kept at its zoom, centred on the spot, so zooming about the centre keeps the dot in view.
      map.setView(at, fitted ? map.getZoom() : 13);
      fitted = true;
      return;
    }
    circle.setLatLng(at).setRadius(km * 1000).addTo(map);
    map.fitBounds(at.toBounds(km * 2000), { padding: [10, 10] });
    fitted = true;
  };
};`;

// The form's area follows its spot and distance as they change. A drag moves
// the spot as picking does: rounded, snapped there, named "Near …" at once and
// by its town once the lookup answers. Moving it or a smaller distance never
// leaves the friend's own location outside without saying so.
const FORM_MAP = `
${AREA_MAP}
${holds}
const away = document.getElementById("away");
let naming;
/** The distance the form holds, or null when it holds none the server takes. */
const distance = () => {
  const data = new FormData(input.form);
  const value = String((data.get("radius") === "custom" ? data.get("radius-custom") : data.get("radius")) ?? "").trim();
  const n = Number(value.replace(",", "."));
  return /^\\d+(?:[.,]\\d+)?$/.test(value) && n >= ${MIN_RADIUS_KM} && n <= ${MAX_RADIUS_KM} ? n : null;
};
const draw = areaMap(document.getElementById("area-map"), (spot) => {
  const near = "Near " + spot.lat + ", " + spot.lon;
  choose({ ...spot, label: near }, here);
  clearTimeout(naming);
  naming = setTimeout(async () => {
    const label = await nameOf(spot);
    if (input.value === near && picked.value === near && pickedAt.value === spot.lat + "," + spot.lon) input.value = picked.value = label;
  }, 600);
});
const redraw = () => {
  const [spot, size] = [spotOf(), distance()];
  away.hidden = !(here && spot && size && !holds(spot, size, here));
  draw(spot, size, here);
};
input.form.addEventListener("input", redraw);
input.form.addEventListener("change", redraw);
withLeaflet(redraw);`;

// A watch's area, to look at.
const VIEW_MAP = `
${AREA_MAP}
const wrap = document.getElementById("area-map");
withLeaflet(() => areaMap(wrap)({ lat: Number(wrap.dataset.lat), lon: Number(wrap.dataset.lon) }, Number(wrap.dataset.km)));`;

/** The box a map draws into, hidden until it does, with OpenStreetMap's credit and at most one instruction. */
const mapBox = (data, instruction = "") => `<div class="area-map" id="area-map"${data} hidden><div class="map" aria-hidden="true"></div><p class="muted"><span>${instruction}</span><a class="credit" href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a></p></div>`;

// A copy button copies its element's text; where the clipboard is refused, it says how to copy by hand.
const COPY = `
for (const button of document.querySelectorAll("[data-copy]")) {
  button.hidden = false;
  button.addEventListener("click", () => {
    const text = document.getElementById(button.dataset.copy).textContent;
    const help = () => (document.getElementById(button.dataset.copy + "-help").hidden = false);
    if (!navigator.clipboard) return help();
    navigator.clipboard.writeText(text).then(() => (button.textContent = "Copied"), help);
  });
}`;

// A posted form's buttons say what they are doing and take no second press;
// a page brought back from the history gets them back.
const BUSY = `
for (const form of document.querySelectorAll("form[method=post]")) {
  form.addEventListener("submit", (event) => {
    const pressed = event.submitter;
    setTimeout(() => {
      for (const button of form.querySelectorAll("button")) button.disabled = true;
      if (pressed?.dataset.busy) {
        pressed.dataset.label = pressed.textContent;
        pressed.textContent = pressed.dataset.busy;
      }
    });
  });
}
addEventListener("pageshow", () => {
  for (const button of document.querySelectorAll("form[method=post] button")) {
    button.disabled = false;
    if (button.dataset.label) button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
});`;

// iPadOS names itself a Mac; its touch points give it away, and it gets the iPhone's steps.
const IPAD = `
if (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) {
  const url = new URL(location.href);
  url.searchParams.set("phone", "iphone");
  location.replace(url);
}`;

const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const form = (action, csrf, inner, attrs = "") => `<form method="post" action="${action}"${attrs}>${hidden("csrf", csrf)}${inner}</form>`;
const button = (cls, label, busy, attrs = "") => `<button class="${cls}" type="submit"${busy ? ` data-busy="${esc(busy)}"` : ""}${attrs}>${esc(label)}</button>`;
/** An error with no field of its own, above the form. */
const topError = (error) => (error && !error.field ? `<p class="error top-error" role="alert">${esc(error.message)}</p>` : "");
/** The error about `field`, right under it. */
const fieldError = (error, field) => (error?.field === field ? `<p class="error" id="${field}-error" role="alert">${esc(error.message)}</p>` : "");
/** A field's attributes when the error is about it: focused, marked and described by it. */
const invalid = (error, field) => (error?.field === field ? ` autofocus aria-invalid="true" aria-describedby="${field}-error"` : "");
const toast = (notice) => (notice ? `<p class="toast" role="status">${esc(notice)}</p>` : "");

/** A screen; with `map`, Leaflet too, which its scripts wait for. */
function shell({ nonce, title, header, body, scripts = [], head = "", map = false }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#10231a" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#17301f" media="(prefers-color-scheme: dark)">
<link rel="preload" href="${FONT.path}" as="font" type="font/woff2" crossorigin>${head}${map ? `<link rel="stylesheet" id="leaflet-css" href="${LEAFLET.css.path}" nonce="${nonce}">` : ""}
<title>${esc(title)}</title><style nonce="${nonce}">${STYLE}</style></head><body>
${header}
<main class="wrap">${body}</main>${map ? `\n<script nonce="${nonce}" id="leaflet" src="${LEAFLET.js.path}" async></script>` : ""}
<script nonce="${nonce}">${[BUSY, ...scripts].join("\n")}</script>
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
  return `<div class="choices">
${choice("table", "/add/table", "Restaurant table", "When a table becomes available.")}
${choice("food", "/add/food", "Discounted food nearby", "Surplus food from Nesnězeno.")}
</div>`;
}

/** How long ago, in words. */
function ago(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  return `${Math.floor(minutes / 60)} hours ago`;
}

/** Where notifications go, in a few words. */
const destination = (alerts) => (alerts.kind === "discord" ? "your Discord channel" : "your phone");

/** What the header says of the friend's checks: only what the runner actually did. */
function checkLine({ alerts, watches, status }) {
  if (!watches.length) return "Get notified when a table or food deal becomes available.";
  if (!alerts.kind) return "Not watching yet.";
  const { check, failed, stale, idle, now } = status;
  if (idle) return "No selected days in range. Try looking further ahead.";
  if (!check) return failed ? "Couldn't check yet. Retrying soon." : "Waiting for the first check.";
  const when = `Checked ${ago(now - check.at)}`;
  if (failed) return `${when}; the latest check didn't go through.`;
  if (stale) return `${when}, before your latest change.`;
  return check.partial ? `${when}; some sites weren't checked.` : `${when}.`;
}

// The most matches one watch's screen lists.
const MAX_SHOWN = 20;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const crowns = (n) => `${Math.round(n * 100) / 100} Kč`;
/** A link only to an https page: anything else from a provider stays text. */
const httpsUrl = (url) => (typeof url === "string" && URL.canParse(url) && new URL(url).protocol === "https:" ? url : null);

/** A sight's matches still on offer at `now`, and how many it found in all. */
function live(sight, now) {
  const items = sight.items.filter((item) => item.ends > now);
  return { items, count: items.length + sight.total - sight.items.length };
}

/** "Today", "Tomorrow" or "Fri, Dec 19", in the watch's own time zone. */
function day(date, timezone, now) {
  const today = localParts(now, timezone).date;
  return date === today ? "Today" : date === addDays(today, 1) ? "Tomorrow" : humanDate(date, timezone);
}

/**
 * What a watch sees, in one line: only what its last answer of this exact
 * version said, and that it is not watched at all while alerts have nowhere to go.
 */
export function sightLine({ kind, site, sight }, now, watching = true) {
  if (!watching) return "Not being watched yet";
  if (sight?.failed) return `${site} didn't answer last time`;
  if (sight?.idle) return "No selected days in range";
  if (!sight?.at) return "Waiting for the first check";
  const { items, count } = live(sight, now);
  const [fresh, old] = sight.old ? ["", `, as of ${ago(now - sight.at)}`] : [" right now", ""];
  if (kind === "food") {
    if (count) return `${plural(count, "offer")}${fresh}${items.length ? `, from ${crowns(Math.min(...items.map((item) => item.price)))}` : ""}${old}`;
    return sight.partial ? `No offers found, but ${site} didn't answer in full${old}` : `Nothing on sale${fresh}${old}`;
  }
  if (count) return `${plural(count, "table")} free${fresh}${old}`;
  return sight.partial ? `No free table found, but not every date could be checked${old}` : `Nothing free${fresh}${old}`;
}

function seenItem(item, timezone, now) {
  const url = httpsUrl(item.url);
  const [title, lines] = item.kind === "offer"
    ? [item.vendor, [item.name, `${crowns(item.price)}${item.originalPrice > item.price ? ` instead of ${crowns(item.originalPrice)}` : ""}. Pick up ${day(item.pickupDate, timezone, now).toLowerCase()} ${item.pickupWindow.replace(" - ", " to ")}. ${item.stock} left.`]]
    : [`${day(item.date, timezone, now)} at ${item.time}`, item.mode === "waitlist" ? ["Waitlist only."] : []];
  const inner = `<strong>${esc(title)}</strong>${lines.map((line) => `<span>${esc(line)}</span>`).join("")}`;
  return `<li>${url ? `<a href="${esc(url)}" rel="noreferrer">${inner}</a>` : `<div class="item">${inner}</div>`}</li>`;
}

/** A sight's matches, capped, with how many more there are and where to see them. */
function seenList(watch, sight, now) {
  const { items, count } = live(sight, now);
  if (!count) return "";
  const shown = items.slice(0, MAX_SHOWN);
  const site = httpsUrl(sight.link);
  const more = count - shown.length;
  const rest = more ? `<p class="muted gap">And ${more} more.${site ? ` <a href="${esc(site)}" rel="noreferrer">See them on ${esc(watch.site)}</a>` : ""}</p>` : "";
  return `<ul class="seen">${shown.map((item) => seenItem(item, sight.timezone, now)).join("")}</ul>${rest}`;
}

/** The unfinished notification setup, as the most prominent thing on Home. */
function setupBlock(alerts) {
  if (alerts.confirmed) return `<div class="where"><p>Notifications go to ${destination(alerts)}.</p><a href="/alerts">Change</a></div>`;
  const [title, text, action] = alerts.kind
    ? ["Finish setting up notifications", "Send a test and confirm it arrived.", "Finish setup"]
    : ["One more step: get notifications on your phone", "Nothing is watched until you do.", "Set up notifications"];
  return `<div class="setup"><strong>${title}</strong><p>${text}</p><a class="primary" href="/alerts">${action}</a></div>`;
}

/** One watch: what it looks for, what it sees now, and a way to change it. */
export function renderWatch(model) {
  const { nonce, watch, now, notice, alerts } = model;
  const { sight } = watch;
  const food = watch.kind === "food";
  let seen;
  if (!alerts.kind) {
    seen = `<p>Not being watched yet: notifications aren't set up.</p><a class="primary" href="/alerts">Set up notifications</a>`;
  } else if (sight?.idle) {
    seen = `<p>No selected days in range. Try looking further ahead.</p>`;
  } else if (!sight?.at && !sight?.failed) {
    seen = `<p>Waiting for the first check. ${food ? "What's on sale nearby" : "Free tables"} will show here.</p>`;
  } else {
    const failed = sight.failed ? `<p class="error top-error">${esc(watch.site)} didn't answer the last check. Retrying soon.</p>` : "";
    const answer = !sight.at ? ""
      : `${sight.failed ? `<p>What it showed ${esc(ago(now - sight.at))}:</p>` : `<p class="now">${esc(sightLine(watch, now))}.</p>`}${seenList(watch, sight, now)}${
        sight.partial && live(sight, now).count ? `<p class="muted gap">${food ? `${esc(watch.site)} didn't answer in full` : "Not every date could be checked"}, so there may be more.</p>` : ""}${
        sight.failed ? "" : `<p class="muted gap">Checked ${esc(ago(now - sight.at))}.</p>`}`;
    seen = `${failed}${answer}`;
  }
  const area = food ? mapBox(` data-lat="${watch.area.lat}" data-lon="${watch.area.lon}" data-km="${watch.area.radius}"`) : "";
  const body = `${toast(notice)}<p class="lead">${esc(watch.text)}. On ${esc(watch.site)}.</p>${area}
${seen}
<a class="outline wide later" href="/edit?id=${encodeURIComponent(watch.id)}">Change or stop this watch</a>`;
  return shell({ nonce, title: `${watch.name}, SeatGoblin`, header: bar(watch.name, "/"), body, map: food, scripts: food ? [VIEW_MAP] : [] });
}

/** Home: the friend's watches, or the two choices when there are none. */
export function renderHome(model) {
  const { name, watches, alerts } = model;
  let body = toast(model.notice);
  if (!watches.length) {
    body += choices(model);
  } else {
    body += `${setupBlock(alerts)}<ul class="watches">${watches.map((w) => `<li><a class="watch" href="/watch?id=${encodeURIComponent(w.id)}"><span class="tile ${w.kind}">${icon(w.kind, 26)}</span><span class="what"><strong>${esc(w.name)}</strong><span>${esc(w.text)}</span><span class="now">${esc(sightLine(w, model.status.now, Boolean(alerts.kind)))}</span></span><span class="go">${NEXT}</span></a></li>`).join("")}</ul>
<a class="${alerts.confirmed ? "primary" : "outline wide later"}" href="/add">Add a watch</a>`;
  }
  body += `<p class="note">Keep your invite link private. You'll need it to get back here.</p>`;
  return shell({ nonce: model.nonce, title: "Your alerts, SeatGoblin", header: top(watches.length && alerts.confirmed ? `I'm on it, ${name}` : `Hi ${name}`, checkLine(model)), body });
}

/** Add: the two kinds of watch. */
export function renderChoose(model) {
  return shell({ nonce: model.nonce, title: "Add a watch, SeatGoblin", header: bar("Add a watch", "/"), body: choices(model) });
}

/** A restaurant's first step: paste its booking page link. */
export function renderTableLink({ nonce, url = "", error, sites }) {
  const body = `<form method="get" action="/add/table">
<label class="big" for="url">Which restaurant?</label>
<p class="lead">Paste the restaurant's booking link.</p>
<input class="input big" id="url" name="url" type="url" inputmode="url" autocomplete="off" placeholder="https://" required value="${esc(url)}"${invalid(error, "url")}>${fieldError(error, "url")}
<button class="primary" type="submit">Continue</button>
</form>
<details${error?.sites ? " open" : ""}><summary>Which booking sites work?</summary><p class="muted">${esc(sites.join(", "))}.</p></details>`;
  return shell({ nonce, title: "Restaurant table, SeatGoblin", header: bar("Restaurant table", "/add"), body });
}

/** The quiet line above a save button while notifications are not set up. */
const nextStep = (confirmed) => (confirmed ? "" : `<p class="next">Next, set up phone notifications.</p>`);

/** A restaurant's details, to add (`id` absent) or edit. */
export function renderTable(model) {
  const { nonce, csrf, id, site, link, fields, error, timezones, confirmed } = model;
  const editing = id !== undefined;
  const v = (name) => fields.get(name) ?? "";
  const timeOptions = [["any", "Any time"], ["lunch", "Lunch"], ["dinner", "Dinner"], ["custom", "Custom"]];
  const aheadOptions = [...AHEAD.map((n) => [String(n), n === 7 ? "1 week" : n === 14 ? "2 weeks" : `${n} days`]), ["custom", "Custom"]];
  const zone = timezones
    ? `<details${error?.field === "timezone" ? " open" : ""}><summary>Time zone: ${esc(v("timezone") || `${DEFAULT_ZONE} (automatic)`)}</summary>
<select id="timezone" name="timezone" aria-label="Time zone"${invalid(error, "timezone")}><option value="">Automatic (${DEFAULT_ZONE})</option>${timezones.map((tz) => `<option${tz === v("timezone") ? " selected" : ""}>${esc(tz)}</option>`).join("")}</select>${fieldError(error, "timezone")}</details>`
    : "";
  const said = summary("table", fields);
  const inner = `${editing ? hidden("id", id) : hidden("url", v("url"))}
${topError(error)}<div class="fields">
<div><p class="muted site">${esc(site)}: <a href="${esc(link)}" rel="noreferrer">${esc(link)}</a>${editing ? "" : ` <a href="/add/table?change=${encodeURIComponent(v("url"))}">Change</a>`}</p></div>
<div><label class="label" for="name">Restaurant name</label><input class="input" id="name" name="name" maxlength="80" autocomplete="off" value="${esc(v("name"))}"${invalid(error, "name")}>${fieldError(error, "name")}</div>
<div><div class="stepper"><label class="label" for="party">People</label><span><button type="button" data-step="-1" aria-label="One person fewer" hidden>−</button><input id="party" name="party" type="number" inputmode="numeric" min="1" max="${MAX_PARTY}" required value="${esc(v("party"))}"${invalid(error, "party")}><button type="button" data-step="1" aria-label="One person more" hidden>+</button></span></div>${fieldError(error, "party")}</div>
<fieldset><legend>Days</legend>${pills("weekdays", WEEKDAYS.map((day) => [day, DAY_NAMES[day]]), fields.getAll("weekdays"), 7, "checkbox")}<p class="muted gap">Leave blank for any day.</p></fieldset>
<fieldset><legend>Time</legend>${pills("time", timeOptions, v("time"), 4)}
<div class="custom"><label>From<input class="input" id="after" name="after" type="time" value="${esc(v("after"))}"${invalid(error, "after")}></label><label>Until<input class="input" id="before" name="before" type="time" value="${esc(v("before"))}"${invalid(error, "before")}></label></div>${fieldError(error, "after")}${fieldError(error, "before")}</fieldset>
<fieldset><legend>Look ahead</legend>${pills("ahead", aheadOptions, v("ahead"), 5)}
<div class="custom one"><label>Days ahead, 1 to ${MAX_DAYS_AHEAD}<input class="input" id="ahead-custom" name="ahead-custom" inputmode="numeric" value="${esc(v("ahead-custom"))}"${invalid(error, "ahead-custom")}></label></div>${fieldError(error, "ahead-custom")}</fieldset>
</div>${zone}
<p class="sentence" id="sentence" aria-live="polite"${said ? "" : " hidden"}>${esc(said)}</p>
${nextStep(confirmed)}${button("primary", editing ? "Save changes" : "Start watching", "Saving…")}
${editing ? `<button class="stop" type="submit" formaction="/remove">Stop watching</button>` : ""}`;
  const body = form(editing ? "/edit" : "/restaurants/add", csrf, inner, ` data-kind="table" novalidate`);
  return shell({ nonce, title: "Restaurant table, SeatGoblin", header: bar("Restaurant table", editing ? `/watch?id=${encodeURIComponent(id)}` : `/add/table?change=${encodeURIComponent(v("url"))}`), body, scripts: [LIVE] });
}

/** "Can't find your area?": typed coordinates, open when a search came to nothing or they are already in use. */
const coordinates = (open, inner) => `<details id="coordinates"${open ? " open" : ""}><summary>Can't find your area?</summary><p class="muted">Enter its latitude and longitude.</p>${inner}</details>`;

/** A food area, to add or edit. */
export function renderFood(model) {
  const { nonce, csrf, id, fields, error, confirmed } = model;
  const editing = id !== undefined;
  const v = (name) => fields.get(name) ?? "";
  const radiusOptions = [...RADII.map((n) => [String(n), `${n} km`]), ["custom", "Custom"]];
  const priceOptions = [["any", "Any price"], ...PRICES.map((n) => [String(n), `${n} Kč`]), ["custom", "Custom"]];
  const inner = `${editing ? hidden("id", id) : ""}
${topError(error)}<div class="fields">
<div><label class="label" for="place">Address or area</label>
<div class="combo"><input class="input" id="place" name="place" autocomplete="off"${error?.field === "place" ? "" : ` aria-describedby="place-note"`} placeholder="A street, a district or a town" value="${esc(v("place"))}"${invalid(error, "place")}>${fieldError(error, "place")}
<ul id="place-list" role="listbox" aria-label="Places" hidden></ul><a class="credit" id="place-credit" href="https://www.openstreetmap.org/copyright" hidden>© OpenStreetMap contributors</a></div>
<p class="muted status" id="place-status" role="status" hidden></p>
<p class="muted gap" id="place-note">Kept approximate, to about 1 km.</p>
<input type="hidden" id="picked" name="picked" value="${esc(v("picked"))}"><input type="hidden" id="picked-at" name="picked-at" value="${esc(v("picked-at"))}">
<button class="outline locate" type="button" id="locate" hidden>Use my location</button>
${mapBox("", "Drag the dot to move the area.")}<p class="error" id="away" role="status" hidden>Your location may be outside this area now.</p>
${coordinates(error?.field === "lat" || (v("lat") && !v("picked")), `<div class="custom"><label>Latitude<input class="input" id="lat" name="lat" inputmode="decimal" placeholder="50.08" value="${esc(v("lat"))}"${invalid(error, "lat")}></label><label>Longitude<input class="input" id="lon" name="lon" inputmode="decimal" placeholder="14.44" value="${esc(v("lon"))}"></label></div>${fieldError(error, "lat")}`)}</div>
<fieldset><legend>Distance</legend>${pills("radius", radiusOptions, v("radius"), 5)}
<div class="custom one"><label>Kilometres, ${MIN_RADIUS_KM} to ${MAX_RADIUS_KM}<input class="input" id="radius-custom" name="radius-custom" inputmode="decimal" value="${esc(v("radius-custom"))}"${invalid(error, "radius-custom")}></label></div>${fieldError(error, "radius-custom")}</fieldset>
<fieldset><legend>Max price</legend>${pills("price", priceOptions, v("price"), 5)}
<div class="custom one"><label>Price (Kč)<input class="input" id="price-custom" name="price-custom" inputmode="numeric" value="${esc(v("price-custom"))}"${invalid(error, "price-custom")}></label></div>${fieldError(error, "price-custom")}</fieldset>
</div>
${nextStep(confirmed)}${button("primary", editing ? "Save changes" : "Start watching", "Saving…")}
${editing ? `<button class="stop" type="submit" formaction="/remove">Stop watching</button>` : ""}`;
  // Not restored by the browser after Back: it would bring back some fields and not
  // others, after the script has drawn them. A page from the back/forward cache is whole.
  const body = form(editing ? "/edit" : "/offers/add", csrf, inner, ` data-kind="food" novalidate autocomplete="off"`);
  return shell({ nonce, title: "Discounted food, SeatGoblin", header: bar("Discounted food", editing ? `/watch?id=${encodeURIComponent(id)}` : "/add"), body, scripts: [PLACES, FORM_MAP], map: true });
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
<label class="label" for="place">Search again</label><input class="input" id="place" name="place" autocomplete="off" value="${esc(query)}"${places?.length ? "" : " autofocus"}>
${button("outline locate", "Search", "Searching…")}`)}
${coordinates(!places?.length, form(action, csrf, `${keep}<div class="custom"><label>Latitude<input class="input" name="lat" inputmode="decimal" placeholder="50.08"></label><label>Longitude<input class="input" name="lon" inputmode="decimal" placeholder="14.44"></label></div>
${button("outline locate", "Use these coordinates", "Saving…")}`))}`;
  let body;
  if (refusal) {
    body = `<p class="error top-error" role="alert">${esc(refusal)}</p>${again}`;
  } else if (!places.length) {
    body = `<p class="lead">No matches. Try a nearby street or town.</p>${again}`;
  } else {
    body = `${form(action, csrf, `${keep}<fieldset><legend>Which place do you mean?</legend><div class="results">${places.map((place) =>
      `<label class="pill"><input type="radio" name="pick" required value="${esc(`${place.lat},${place.lon},${place.label}`)}"${places.length === 1 ? " checked" : ""}><span>${esc(place.label)}</span></label>`).join("")}</div>
<a class="credit" href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a></fieldset>
${button("primary", id !== undefined ? "Save changes" : "Start watching", "Saving…")}`)}
<div class="later">${again}</div>`;
  }
  return shell({ nonce, title: "Pick a place, SeatGoblin", header: bar("Pick a place", id !== undefined ? `/edit?id=${encodeURIComponent(id)}` : "/add/food"), body });
}

const STORES = {
  iphone: `<a href="https://apps.apple.com/app/ntfy/id1625396347">Get ntfy from the App Store</a>`,
  android: `<a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy">Get ntfy from Google Play</a>`,
};

/** A value to copy: shown, selectable, with a copy button once the script runs. */
const copyable = (id, value, label) => `<span class="channel"><code id="${id}">${esc(value)}</code><button class="outline" type="button" data-copy="${id}" hidden>${esc(label)}</button></span><span class="muted" id="${id}-help" hidden>Press and hold it to copy it.</span>`;

/** The phone steps' "add your topic": only what this phone does. */
function topicStep({ ntfy }, phone) {
  const server = ntfy.server
    ? `<span class="muted gap">In ntfy, turn on "Use another server" and paste this server:</span>${copyable("server", ntfy.server, "Copy")}`
    : "";
  const topic = copyable("topic", ntfy.topic, "Copy topic");
  if (phone === "android") {
    return `<strong>Add your topic</strong><a class="outline wide" href="${esc(ntfy.app)}">Open my topic in ntfy</a>
<span class="muted gap">If that doesn't open it: copy the topic, then in ntfy tap + and paste it.</span>${topic}${server}`;
  }
  if (phone === "iphone") return `<strong>Add your topic</strong><span class="muted">Copy it, then in ntfy tap + and paste it.</span>${topic}${server}`;
  return `<strong>Add your topic</strong><span class="muted">On a computer? Open your invite link on your phone to set this up there.</span>
<span class="muted gap">On your phone, in ntfy, tap + and paste this topic.</span>${topic}${server}`;
}

/** Test, then ask whether it arrived; with `trouble`, what to check before trying again. */
function testStep(model, where) {
  const { csrf, alerts, tested, trouble, keep, again } = model;
  const test = (cls, label) => form("/alerts/test", csrf, `${keep}${button(cls, label, "Sending…")}`);
  if (alerts.confirmed) return test("quiet", "Send another test");
  if (trouble) {
    const fixes = alerts.kind === "discord"
      ? ["The webhook still exists: in Discord, the channel's settings, Integrations, Webhooks.", "You're looking at the channel the webhook posts to."]
      : ["In ntfy, you added the topic you copied, exactly.", "Notifications are allowed for ntfy in your phone's settings.",
        ...(alerts.ntfy?.server ? [`ntfy uses the server ${alerts.ntfy.server}.`] : [])];
    return `<span class="muted">Check that:</span><ul class="fixes">${fixes.map((fix) => `<li>${esc(fix)}</li>`).join("")}</ul>${test("primary", "Send another test")}`;
  }
  if (tested) {
    return `<p class="gap">Did it appear on ${where}?</p>${form("/alerts/confirm", csrf, `${keep}${hidden("sent", tested)}${button("primary", "Yes, I got it", "Saving…")}`)}<a class="quiet gap" href="${esc(again(alerts.kind === "discord" ? "discord" : "phone"))}&amp;trouble">Nothing arrived</a>`;
  }
  return test("primary", "Send a test notification");
}

/** Where notifications go: the friend's phone through ntfy, or a Discord channel. */
export function renderAlerts(input) {
  const { nonce, csrf, alerts, via, phone, asked, first, notice, error } = input;
  // A phone picked by hand stays picked through every step.
  const keep = asked ? hidden("phone", phone) : "";
  const again = (to) => `/alerts?via=${to}${asked ? `&phone=${phone}` : ""}`;
  const model = { ...input, keep, again };
  let body;
  if (via === "phone") {
    const ntfy = alerts.ntfy;
    const phones = [["iphone", "iPhone"], ["android", "Android"], ["other", "a computer"]].filter(([key]) => key !== phone);
    const install = `<strong>Install ntfy</strong><span class="muted">${phone === "other" ? `${STORES.iphone} or ${STORES.android}` : STORES[phone]}</span>`;
    let topic;
    if (!ntfy) topic = `<strong>Get your topic</strong>${form("/alerts/ntfy", csrf, `${keep}${button("primary", "Create my topic", "Creating…")}`)}`;
    else topic = topicStep(alerts, phone);
    let test;
    if (!ntfy) test = `<strong class="done">Test it</strong>`;
    else if (alerts.kind !== "ntfy") test = `<strong>Use your phone</strong><span class="muted">Notifications go to Discord now.</span>${form("/alerts/ntfy", csrf, `${keep}${button("primary", "Send them to my phone instead", "Saving…")}`)}`;
    else test = `<strong>Test it</strong>${testStep(model, "your phone")}`;
    // Once confirmed, the steps shrink to the topic, to set up another phone, and another test.
    const steps = alerts.confirmed && alerts.kind === "ntfy"
      ? `<h2>Notifications go to your phone</h2><p class="muted">Your topic in ntfy:</p>${copyable("topic", ntfy.topic, "Copy topic")}${ntfy.server ? `<p class="muted gap">On the server:</p>${copyable("server", ntfy.server, "Copy")}` : ""}<div class="gap">${testStep(model, "your phone")}</div>`
      : `<h2>${first ? "One more step: get notifications on your phone" : "Get notifications on your phone"}</h2>
<ol class="steps">
<li>${install}</li>
<li>${topic}</li>
<li>${test}</li>
</ol>`;
    body = `${steps}
<p class="muted phones">Using a different phone? ${phones.map(([key, label]) => `<a href="/alerts?via=phone&amp;phone=${key}">${label === "a computer" ? "A computer" : label}</a>`).join(" or ")}</p>
<p><a class="quiet" href="/alerts?via=discord">Use Discord instead</a></p>`;
  } else {
    const current = alerts.kind === "discord"
      ? `<p class="lead">Notifications go to your Discord channel, through the webhook ending in <code>${esc(alerts.masked)}</code>.</p>${testStep(model, "your Discord channel")}<h2 class="later">Use a different webhook</h2>`
      : `<h2>Get notifications in Discord</h2>`;
    body = `${current}${form("/alerts/discord", csrf, `<label class="label" for="webhook">Discord webhook link</label><p class="muted">In Discord: the channel's settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.</p>
<input class="input gap" id="webhook" name="webhook" type="url" inputmode="url" autocomplete="off" placeholder="https://discord.com/api/webhooks/…" required${invalid(error, "webhook")}>${fieldError(error, "webhook")}
${button(alerts.kind === "discord" ? "outline wide" : "primary", "Use this webhook", "Saving…")}`)}
<p class="later"><a class="quiet" href="/alerts?via=phone">Use your phone instead</a></p>`;
  }
  const back = alerts.confirmed ? `<a class="primary later" href="/">Done</a>` : `<p class="note"><a href="/">Back to watches</a></p>`;
  const scripts = [COPY, ...(model.guessed ? [IPAD] : [])];
  return shell({ nonce, title: "Notifications, SeatGoblin", header: bar("Notifications", "/"), body: `${toast(notice)}${topError(error)}${body}${back}`, scripts });
}

/** A watch the friend opened that is no longer on their list. */
export function renderMissingWatch(nonce) {
  return shell({ nonce, title: "SeatGoblin", header: bar("Not on your list", "/"), body: `<p class="lead">That watch was changed or stopped.</p><a class="primary" href="/">See your watches</a>` });
}

/** A short page of its own, in the home screen's look. */
const shortPage = (nonce, title, lead, inner = "", head = "") => shell({ nonce, title: "SeatGoblin", header: top(title, lead), body: inner, head });

/** On to `href`: by itself when `refresh`, else when the friend presses the link. */
export function renderContinue(nonce, href, refresh = true) {
  return shortPage(nonce, "SeatGoblin", null, `<a class="primary" href="${esc(href)}">Continue</a>`, refresh ? `<meta http-equiv="refresh" content="0;url=${esc(href)}">` : "");
}

/** An invite link opened in a browser already signed in as someone else: nothing changes unless they ask. */
export function renderSwitch({ nonce, csrf, current, next, invite }) {
  return shortPage(nonce, `This link is ${next}'s`, `You're signed in as ${current}.`, `${form("/switch", csrf, `${hidden("invite", invite)}${button("primary", `Switch to ${next}`)}`)}
<p class="note"><a href="/">Stay as ${esc(current)}</a></p>`);
}

/** A switch to a link that stopped working: the friend stays who they are. */
export function renderDeadInvite(nonce, current) {
  return shortPage(nonce, "That invite link no longer works", `You're still signed in as ${current}.`, `<a class="primary" href="/">Back to your watches</a>`);
}

/** For a browser whose sign-in was replaced or revoked. */
export function renderGone(nonce) {
  return shortPage(nonce, "Open your invite link again", "This browser's sign-in no longer works. If the link doesn't work either, ask for a new one.");
}
