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
import { addDays, localParts } from "./time.mjs";
import { qrSvg } from "./qr.mjs";
import { D, DEFS, GUIDE_STYLE, ICON, alertPicture, block, guideList, otherShares, pictures } from "./host-guide.mjs";
import { STYLE } from "./host-style.mjs";
import { DAY_NAMES, LABEL_MAX, and } from "./host-when.mjs";
import { crowns } from "./money.mjs";

/** A file of the checkout the host serves itself, under a path that changes with its bytes, so a browser keeps it for good. */
function asset(file, type) {
  const bytes = fs.readFileSync(new URL(`../${file}`, import.meta.url));
  return { bytes, type, path: `/${file.replace(/(\.\w+)$/, `-${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}$1`)}` };
}
// Leaflet 1.9.4 (BSD-2-Clause, vendor/leaflet/LICENSE), its dist files byte for byte from npm's
// leaflet-1.9.4.tgz, integrity sha512-nxS1ynzJOmOlHp+iL3FyWqK89GtNL8U8rvlMOsQdTTssxZwCXh8N2NB3GDQOL+YR3XnWyZAxwQixURb+FA74PA==.
// Only the screens with a map load it.
const LEAFLET = {
  js: asset("vendor/leaflet/leaflet.js", "text/javascript; charset=utf-8"),
  css: asset("vendor/leaflet/leaflet.css", "text/css; charset=utf-8"),
};
// The app's icons: on the Home Screen (opaque, as iOS wants it), in a notification, and its monochrome badge.
export const ICONS = {
  small: asset("icons/icon-192.png", "image/png"),
  large: asset("icons/icon-512.png", "image/png"),
  touch: asset("icons/apple-touch-icon.png", "image/png"),
  badge: asset("icons/badge.png", "image/png"),
};
export const ASSETS = [LEAFLET.js, LEAFLET.css, ...Object.values(ICONS)];
/** Where a map's tiles come from: OpenStreetMap's own, asked by the friend's browser. */
export const TILES = "https://tile.openstreetmap.org";
/**
 * Where Nesnězeno's offer photos come from, asked by the friend's browser as
 * the tiles are; a photo anywhere else is not shown.
 */
export const PHOTOS = "https://ecommerce-assets.service.munch.eco";

// The presets each choice offers; "custom" opens a field for any other value.
export const TIMES = { any: ["", ""], lunch: ["11:00", "15:00"], dinner: ["17:00", "22:00"] };
export const AHEAD = [7, 14, 30, 60];
// How many certain dates a restaurant's form offers; more is a range.
export const MAX_DATES = 4;
export const RADII = [1, 3, 5, 10];
export const PRICES = [100, 150, 200];
// The zone a restaurant on a site without one of its own is read in, unless the friend picks another.
export const DEFAULT_ZONE = "Asia/Tokyo";

const MARK = `<span class="mark"><svg viewBox="30 204 452 206" aria-hidden="true"><path d="M150 252 C103 243 60 224 34 228 C42 294 88 340 150 344 Z M362 252 C409 243 452 224 478 228 C470 294 424 340 362 344 Z" fill="#3FB36B"/><path d="M116 410 C104 284 160 208 256 208 C352 208 408 284 396 410 Z" fill="#7BE495"/><g fill="#FBF8E9"><circle cx="204" cy="318" r="46"/><circle cx="308" cy="318" r="46"/></g><g fill="#10231A"><circle cx="215" cy="325" r="21"/><circle cx="319" cy="325" r="21"/></g></svg></span>`;
/** A line drawing on a 24 grid. */
const draw = (d, size = 24, width = 1.8) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const BAG = "M4 10.5H20L18.6 20H5.4ZM8.5 10.5V8.2A3.5 3.5 0 0 1 15.5 8.2V10.5";
const TABLE = "M3.5 9H20.5M12 9V19M8.5 19H15.5";
const BELL = "M6.2 16.5V10.8A5.8 5.8 0 0 1 17.8 10.8V16.5L19.3 18.2H4.7ZM10 21H14";
const icon = (kind, size = 24) => draw(kind === "food" ? BAG : TABLE, size);
const CHEVRON = draw("M9 5 L16 12 L9 19", 15, 2.6).replace("<svg", '<svg class="ch"');
const BACK = draw("M15 5 L8 12 L15 19", 22, 2.4);
const PLUS = draw("M12 5V19M5 12H19", 26, 2);

/**
 * What a watch is, in words: "Table for 2, Fri or Sat, 17:00 to 22:00, next
 * 30 days", "Table for 2, any time, on Thu 24 Dec or Sat 26 Dec" or "Within
 * 3 km, up to 150 Kč". Empty while its times are no range or its dates none.
 * The page's script runs this same source, with its own DAY_NAMES.
 */
function describe(w) {
  if (w.kind === "food") return `Within ${w.radius || "?"} km${w.price ? `, up to ${w.price} Kč` : ", any price"}`;
  if (w.after && w.before && w.after >= w.before) return "";
  const picked = Object.keys(DAY_NAMES)
    .filter((day) => w.weekdays.includes(day))
    .map((day) => DAY_NAMES[day]);
  const days = picked.length === 0 || picked.length === 7 ? "any day" : picked.join(", ").replace(/, (\w+)$/, " or $1");
  const time =
    w.after && w.before ? `${w.after} to ${w.before}` : w.after ? `from ${w.after}` : w.before ? `until ${w.before}` : "any time";
  const date = (d) =>
    new Date(`${d}T12:00:00Z`)
      .toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" })
      .replace(",", "");
  const real = (d) => /^\d{4}-\d\d-\d\d$/.test(d) && !Number.isNaN(Date.parse(d));
  if (w.ahead === "dates" && w.span === "range")
    return real(w.from) && real(w.to) && w.from <= w.to
      ? `Table for ${w.party || "?"}, ${days}, ${time}, ${date(w.from)} to ${date(w.to)}`
      : "";
  if (w.ahead === "dates") {
    const dates = [...new Set(w.dates.filter(real))].sort();
    return dates.length
      ? `Table for ${w.party || "?"}, ${time}, on ${dates
          .map(date)
          .join(", ")
          .replace(/, ([^,]*)$/, " or $1")}`
      : "";
  }
  const ahead = Number(w.ahead) === 1 ? "today" : `next ${w.ahead || "?"} days`;
  return `Table for ${w.party || "?"}, ${days}, ${time}, ${ahead}`;
}

/** A form's fields as `describe` reads them. Self-contained, as it is. */
function formWatch(kind, get, getAll, times) {
  const pick = (name) => (get(name) === "custom" ? get(`${name}-custom`) : get(name));
  if (kind === "food") return { kind, radius: pick("radius"), price: pick("price") === "any" ? "" : pick("price") };
  const [after, before] = get("time") === "custom" ? [get("after"), get("before")] : (times[get("time")] ?? ["", ""]);
  return {
    kind,
    party: get("party"),
    weekdays: getAll("weekdays"),
    after,
    before,
    ahead: pick("ahead"),
    span: get("span"),
    dates: getAll("dates"),
    from: get("from-date"),
    to: get("to-date"),
  };
}

/** What a form's fields will watch, as the server reads them. */
const fieldsWatch = (kind, fields) =>
  formWatch(
    kind,
    (name) => fields.get(name) ?? "",
    (name) => fields.getAll(name),
    TIMES,
  );

/** A watch's form fields in words, as Food and Tables head it. */
export const summary = (kind, fields) => describe(fieldsWatch(kind, fields));

// Keeps the restaurant's summary in step with its form (without the script
// there is none, as it couldn't follow), shows one more date box once the one
// before it is filled, and keeps the people buttons working.
const LIVE = `
${describe}
${formWatch}
const form = document.querySelector("form[data-kind]");
const said = document.getElementById("sentence");
const boxes = [...form.querySelectorAll(".list input")];
const TIMES = ${JSON.stringify(TIMES)};
const DAY_NAMES = ${JSON.stringify(DAY_NAMES)};
const update = () => {
  const data = new FormData(form);
  said.textContent = describe(formWatch(form.dataset.kind, (name) => data.get(name) ?? "", (name) => data.getAll(name), TIMES));
  said.hidden = !said.textContent;
  boxes.forEach((box, i) => (box.parentElement.hidden = i > 0 && !box.value && !boxes[i - 1].value));
};
update();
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

/** The box a map draws into, hidden until it does, with OpenStreetMap's credit and at most one instruction. */
const mapBox = (data, instruction = "") =>
  `<div class="area-map" id="area-map"${data} hidden><div class="map" aria-hidden="true"></div><p class="muted"><span>${instruction}</span><a class="credit" href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a></p></div>`;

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
// a page brought back from the history gets them back. Delegated, so a form
// that arrives with a refresh is held too.
const BUSY = `
document.addEventListener("submit", (event) => {
  const form = event.target;
  if (event.defaultPrevented || !form.matches("form[method=post]")) return;
  const pressed = event.submitter;
  setTimeout(() => {
    for (const button of form.querySelectorAll("button")) button.disabled = true;
    if (pressed?.dataset.busy) {
      pressed.dataset.label = pressed.textContent;
      pressed.textContent = pressed.dataset.busy;
    }
  });
});
addEventListener("pageshow", () => {
  for (const button of document.querySelectorAll("form[method=post] button")) {
    button.disabled = false;
    if (button.dataset.label) button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
});`;

// iPadOS names itself a Mac; its touch points and Safari's navigator.standalone,
// which no Mac browser has, give it away. A cookie tells the server, which
// shows this screen again with the iPhone and iPad steps, and names the device "iPad".
const IPAD = `
if (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1 && "standalone" in navigator && !/(?:^|;\\s*)seatgoblin-ipad=1(?:;|$)/.test(document.cookie)) {
  document.cookie = "seatgoblin-ipad=1; path=/; max-age=34560000; SameSite=Strict" + (location.protocol === "https:" ? "; Secure" : "");
  location.reload();
}`;

// Page notifications, shared by every screen that knows the friend's devices
// (an element with data-devices, data-key and data-csrf): this browser's
// device id and the address it was saved with, kept in its own storage for the
// friend signed in (a browser shared by two keeps each one's); its
// subscription under this server's key, made if need be; and, on opening the
// page with notifications still allowed, a device of this friend's whose
// subscription changed, or which the server dropped, is renewed. One the
// server doesn't know at all (removed by the friend) is forgotten here. An
// address the server says is gone (410) is dropped for a fresh one, once.
const PUSH = `
const STORE = "seatgoblin-device";
const holder = document.querySelector("[data-devices]");
const friend = holder?.dataset.csrf.slice(0, 16);
const supported = window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const mine = () => {
  try {
    const value = JSON.parse(localStorage.getItem(STORE));
    return value?.friend === friend ? value : null;
  } catch {
    return null;
  }
};
// The server names this browser's device ("This iPhone") from a cookie.
const mark = (id) => (document.cookie = "seatgoblin-this=" + (id ?? "") + "; path=/; max-age=" + (id ? 34560000 : 0) + "; SameSite=Strict" + (location.protocol === "https:" ? "; Secure" : ""));
const remember = (value) => {
  try {
    if (value) localStorage.setItem(STORE, JSON.stringify({ ...value, friend }));
    else if (mine()) localStorage.removeItem(STORE);
  } catch {}
  mark(value?.id);
};
const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const sameKey = (sub) => {
  const key = sub.options?.applicationServerKey;
  if (!key) return true;
  const [a, b] = [new Uint8Array(key), bytes(holder.dataset.key)];
  return a.length === b.length && a.every((x, i) => x === b[i]);
};
const subscribed = async () => {
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  const registration = await navigator.serviceWorker.ready;
  let sub = await registration.pushManager.getSubscription();
  if (sub && !sameKey(sub)) {
    await sub.unsubscribe();
    sub = null;
  }
  return sub ?? registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(holder.dataset.key) });
};
const postForm = (path, fields) => fetch(path, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
  body: new URLSearchParams({ csrf: holder.dataset.csrf, ...fields }),
});
const fieldsOf = (sub) => {
  const json = sub.toJSON();
  return { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth };
};
const saved = async (path, fields, sub) => {
  let response = await postForm(path, { ...fields, ...fieldsOf(sub) });
  if (response.status === 410) {
    await sub.unsubscribe();
    sub = await subscribed();
    response = await postForm(path, { ...fields, ...fieldsOf(sub) });
  }
  return { response, sub };
};
const me = mine();
const listed = Boolean(holder && me && holder.dataset.devices.split(" ").includes(me.id));
if (listed && holder.dataset.this !== me.id) {
  mark(me.id);
  if (document.querySelector("[data-off]")) location.reload();
}
// Asking whether alerts should come here too only where notifications can work: here, or from the Home Screen icon on an iPhone.
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1 && "standalone" in navigator);
if (!listed && (supported ? Notification.permission !== "denied" : ios && navigator.standalone !== true)) document.documentElement.classList.add("can-ask");
(async () => {
  if (!holder || !me || !supported || Notification.permission !== "granted") return;
  const current = await subscribed();
  if (listed && current.endpoint === me.endpoint) return;
  const { response, sub } = await saved("/alerts/device/renew", { device: me.id }, current);
  if (response.ok) {
    remember({ id: me.id, endpoint: sub.endpoint });
    if (!listed) location.reload();
  } else if (response.status === 404) remember(null);
})().catch(() => {});`;

// The notifications screen's guide for this device: one state shown, by what
// this browser can do and has done; once it is on, the other devices' steps
// are hidden. In another app's browser the address
// becomes the friend's sign-in link, so its "Open in Safari" signs in there.
const GUIDE_STATE = `
const here = document.getElementById("here");
if (here) {
  const show = (name) => {
    for (const el of here.querySelectorAll("[data-state]")) el.hidden = el.dataset.state !== name;
    for (const el of document.querySelectorAll("[data-when-on]")) el.hidden = name === "on";
  };
  const agent = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1 && "standalone" in navigator);
  const standalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  const version = /OS (\\d+)_(\\d+)/.exec(agent) || /Version\\/(\\d+)\\.(\\d+)/.exec(agent);
  const me = mine();
  if (here.dataset.inapp) {
    try {
      history.replaceState(null, "", here.dataset.inapp);
    } catch {}
    show("inapp");
  } else if (ios && version && Number(version[1]) * 100 + Number(version[2]) < 1604) show("old");
  else if (ios && !standalone && !supported) show("install");
  else if (!supported) show("unsupported");
  else if (Notification.permission === "denied") show("denied");
  else if (me && here.dataset.devices.split(" ").includes(me.id) && Notification.permission === "granted") show("on");
  else show("turn-on");
  for (const button of here.querySelectorAll("[data-turn-on]")) {
    button.addEventListener("click", async () => {
      show("allow");
      let permission;
      try {
        permission = await Notification.requestPermission();
      } catch {
        permission = Notification.permission;
      }
      if (permission === "denied") return show("denied");
      if (permission !== "granted") return show("dismissed");
      show("saving");
      let answer = null;
      try {
        const { response, sub } = await saved("/alerts/device", { device: mine()?.id ?? "" }, await subscribed());
        answer = await response.json();
        if (response.ok) {
          remember({ id: answer.device, endpoint: sub.endpoint });
          return location.assign(answer.next);
        }
      } catch {}
      here.querySelector("[data-error]").textContent = answer?.error ?? "Notifications couldn't be turned on. Try again.";
      show("failed");
    });
  }
}`;

// A switch flips at once and is saved behind it; one that needs a test first
// goes to its screen, and the screen is drawn again when alerts turn all off
// or back on. Without the script it is a form's button like any other.
const SWITCH = `
for (const button of document.querySelectorAll("button.sw")) {
  button.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const on = button.value === "1";
    button.setAttribute("aria-checked", String(on));
    button.value = on ? "0" : "1";
    const list = button.closest("[data-off]");
    try {
      const response = await fetch(button.form.action, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams([...new FormData(button.form), ["on", on ? "1" : "0"]]),
      });
      if (!response.ok) throw new Error();
      const answer = await response.json();
      if (answer.next) return location.assign(answer.next);
      if (answer.off !== (list.dataset.off === "1")) location.reload();
    } catch {
      location.reload();
    }
  });
}`;

// Opened from its Home Screen icon, the app goes on to the next step, or Food or Tables once this device is set up.
const FROM_ICON = `
if (navigator.standalone === true || matchMedia("(display-mode: standalone)").matches) {
  let known = null;
  try {
    known = localStorage.getItem("seatgoblin-device");
  } catch {}
  location.replace(known ? "/" : "/alerts?via=page");
}`;

/**
 * The service worker: every push shows a notification, whatever it holds,
 * with when it was found in the device's own time, and tapping one opens its
 * link (an https page, else this page). It caches nothing and answers no request.
 */
export const SERVICE_WORKER = `// SeatGoblin's notifications.
const ICON = ${JSON.stringify(ICONS.small.path)};
const BADGE = ${JSON.stringify(ICONS.badge.path)};
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data?.json() ?? {};
  } catch {}
  const text = (value) => (typeof value === "string" ? value : "");
  const url = /^https:\\/\\//.test(text(message.url)) ? message.url : "/";
  const found = Number.isFinite(message.found) ? "Found at " + new Date(message.found).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + "." : "";
  const body = [text(message.body), found].filter(Boolean).join("\\n") || "Something new.";
  event.waitUntil(self.registration.showNotification(text(message.title) || "SeatGoblin", { body, icon: ICON, badge: BADGE, data: { url } }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow(event.notification.data?.url ?? "/"));
});
// A subscription the browser replaced is renewed with the same key; the page tells the server when next opened.
self.addEventListener("pushsubscriptionchange", (event) => {
  const options = event.oldSubscription?.options;
  if (options) event.waitUntil(self.registration.pushManager.subscribe(options));
});
`;

/** The Home Screen app a friend adds on an iPhone: it opens at their own sign-in link, `start`. */
export const manifest = (start) =>
  JSON.stringify({
    id: "/",
    name: "SeatGoblin",
    short_name: "SeatGoblin",
    start_url: start,
    scope: "/",
    display: "standalone",
    // Android's launch screen: the icon on its own ground, in either scheme, as a
    // manifest has one colour for both. iOS draws no launch screen from it.
    background_color: "#10231a",
    icons: [
      { src: ICONS.small.path, sizes: "192x192", type: "image/png", purpose: "any maskable" },
      { src: ICONS.large.path, sizes: "512x512", type: "image/png", purpose: "any maskable" },
    ],
  });

/** What a screen needs to keep a device's notifications working: hidden, read by PUSH. */
const holderOf = ({ alerts, csrf, publicKey }) =>
  `<div hidden data-key="${esc(publicKey)}" data-csrf="${esc(csrf)}" data-devices="${esc(alerts.devices.join(" "))}" data-this="${esc(alerts.here.id ?? "")}"></div>`;

const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const form = (action, csrf, inner, attrs = "") => `<form method="post" action="${action}"${attrs}>${hidden("csrf", csrf)}${inner}</form>`;
const button = (cls, label, busy, attrs = "") =>
  `<button class="${cls}" type="submit"${busy ? ` data-busy="${esc(busy)}"` : ""}${attrs}>${esc(label)}</button>`;
/** An error with no field of its own, above the form. */
const topError = (error) => (error && !error.field ? `<p class="error top-error" role="alert">${esc(error.message)}</p>` : "");
/** The error about `field`, right under it. */
const fieldError = (error, field) =>
  error?.field === field ? `<p class="error" id="${field}-error" role="alert">${esc(error.message)}</p>` : "";
/** A field's attributes when the error is about it: focused, marked and described by it. */
const invalid = (error, field) => (error?.field === field ? ` autofocus aria-invalid="true" aria-describedby="${field}-error"` : "");
/** A notice, or `{ text, warn }`: one with a warning after it, as a test that reached only some places. */
const toast = (notice) =>
  !notice
    ? ""
    : notice.warn
      ? `<p class="toast" role="status">${esc(notice.text)} <span class="warn">${esc(notice.warn)}</span></p>`
      : `<p class="toast" role="status">${esc(notice)}</p>`;

// The app's own behaviour on top of plain links: the collapsing title, sheets
// that rise and follow a finger down, Food and Tables switching in place, the
// area chips, and photos that fail leaving their placeholder.
const APP = `
const root = document.documentElement;
const still = matchMedia("(prefers-reduced-motion: reduce)");
const small = document.querySelector(".bar span");
const scrolled = () => root.classList.toggle("scrolled", scrollY > 34);
addEventListener("scroll", scrolled, { passive: true });
scrolled();
// A photo that fails leaves its placeholder, whenever it was put on the page.
const unphoto = () => document.querySelectorAll(".photo img").forEach((img) => img.getAttribute("src") && img.complete && !img.naturalWidth && (img.hidden = true));
document.addEventListener("error", (event) => event.target.matches?.(".photo img") && (event.target.hidden = true), true);
unphoto();
const ease = "cubic-bezier(.32,.72,0,1)";
// A sheet takes the focus itself, so no ring is drawn on its first row for a tap.
const open = (sheet) => {
  sheet.classList.remove("leaving");
  sheet.style.transform = "";
  sheet.showModal();
  // showModal focused its first button, scrolling a sheet taller than the screen to it.
  sheet.focus({ preventScroll: true });
  sheet.scrollTop = 0;
  if (!still.matches) sheet.animate([{ transform: "translateY(105%)" }, { transform: "none" }], { duration: 420, easing: ease });
};
const shut = async (sheet) => {
  if (!sheet.open || sheet.classList.contains("leaving")) return;
  sheet.classList.add("leaving");
  if (!still.matches) await sheet.animate([{ transform: sheet.style.transform || "none" }, { transform: "translateY(105%)" }], { duration: 260, easing: "cubic-bezier(.4,0,1,1)" }).finished;
  sheet.close();
  sheet.classList.remove("leaving");
  sheet.style.transform = "";
  document.dispatchEvent(new Event("sheetclosed"));
};
// A sheet follows a finger down from its handle or photo, or from anywhere
// while its content is scrolled to the top; otherwise its content scrolls.
for (const sheet of document.querySelectorAll("dialog")) {
  let from = null, handle = false, ours = false, dragging = false, y = 0, t0 = 0;
  const start = (clientY, target, time) => {
    from = clientY;
    handle = Boolean(target.closest(".grab, .photo"));
    ours = dragging = false;
    y = 0;
    t0 = time;
  };
  // Whether this step of the gesture is the sheet's. Its first vertical step
  // decides, before a browser starts scrolling it; the sheet moves past 6 px.
  const move = (clientY) => {
    if (from === null) return false;
    y = clientY - from;
    if (!ours) {
      if (!y) return false;
      if (!handle && (y < 0 || sheet.scrollTop > 0)) {
        from = null;
        return false;
      }
      ours = true;
    }
    if (!dragging && Math.abs(y) <= 6) return true;
    dragging = true;
    sheet.style.transform = "translateY(" + (y > 0 ? y : y / 6) + "px)";
    return true;
  };
  const end = (time) => {
    if (from === null) return;
    from = null;
    if (!dragging) return;
    // Far enough, a third of a short sheet at most, or fast enough.
    if (y > Math.min(110, sheet.offsetHeight / 3) || (y > 30 && y / (time - t0) > 0.5)) return shut(sheet);
    const now = sheet.style.transform;
    sheet.style.transform = "";
    if (now && !still.matches) sheet.animate([{ transform: now }, { transform: "none" }], { duration: 300, easing: ease });
  };
  sheet.addEventListener("touchstart", (event) => start(event.touches[0].clientY, event.target, event.timeStamp), { passive: true });
  sheet.addEventListener("touchmove", (event) => move(event.touches[0].clientY) && event.preventDefault(), { passive: false });
  sheet.addEventListener("touchend", (event) => end(event.timeStamp));
  sheet.addEventListener("touchcancel", (event) => end(event.timeStamp));
  sheet.addEventListener("pointerdown", (event) => event.pointerType !== "touch" && start(event.clientY, event.target, event.timeStamp));
  sheet.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "touch" && move(event.clientY) && dragging && !sheet.hasPointerCapture(event.pointerId)) sheet.setPointerCapture(event.pointerId);
  });
  sheet.addEventListener("pointerup", (event) => event.pointerType !== "touch" && end(event.timeStamp));
  sheet.addEventListener("cancel", (event) => {
    event.preventDefault();
    shut(sheet);
  });
  // A tap on the dimmed page above it closes it.
  sheet.addEventListener("click", (event) => {
    if (event.target !== sheet || dragging) return;
    const box = sheet.getBoundingClientRect();
    if (event.clientY < box.top || event.clientX < box.left || event.clientX > box.right) shut(sheet);
  });
}
// Left for another page, a sheet is closed when the friend comes back.
addEventListener("pagehide", () => document.querySelectorAll("dialog[open]").forEach((sheet) => sheet.close()));
// A link that opens a sheet still goes where it says without this script, or with a modifier key.
document.addEventListener("click", (event) => {
  const opener = event.target.closest("[data-opens]");
  if (!opener || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const sheet = document.getElementById(opener.dataset.opens);
  if (!sheet) return;
  event.preventDefault();
  const fill = JSON.parse(opener.dataset.sheet || "{}");
  for (const el of sheet.querySelectorAll("[data-fill]")) {
    el.textContent = fill[el.dataset.fill] ?? "";
    el.hidden = !el.textContent;
  }
  for (const el of sheet.querySelectorAll("[data-value]")) el.value = fill[el.dataset.value] ?? "";
  // A shop is hidden by its id: one without stays.
  const hide = sheet.querySelector("[data-hide]");
  if (hide) hide.hidden = !fill.vendor;
  const go = sheet.querySelector("[data-go]");
  if (go) go.href = opener.href;
  const pic = sheet.querySelector("[data-pic]");
  if (pic) {
    pic.hidden = !fill.pic;
    if (fill.pic) pic.src = fill.pic;
    else pic.removeAttribute("src");
  }
  open(sheet);
});
const tabs = document.querySelector(".tabs");
const views = () => [...document.querySelectorAll("[data-view]")];
const shown = () => views().find((v) => !v.hidden)?.dataset.view;
const chosen = () => document.querySelector('.chip[aria-current="true"]')?.dataset.show ?? "";
const fit = ${fit};
// The bar's small title and the window's follow the view shown.
const named = () => {
  const view = views().find((v) => !v.hidden);
  small.textContent = view.querySelector("h1").textContent;
  document.title = view.dataset.title;
};
const kept = {};
for (const tab of tabs?.querySelectorAll("[data-to]") ?? []) {
  tab.addEventListener("click", (event) => {
    const view = views().find((v) => v.dataset.view === tab.dataset.to);
    if (!view || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    if (!view.hidden) return scrollTo({ top: 0, behavior: still.matches ? "auto" : "smooth" });
    kept[shown()] = scrollY;
    fit(document, view.dataset.view, chosen());
    const all = [...tabs.querySelectorAll("[data-to]")];
    for (const t of all) t === tab ? t.setAttribute("aria-current", "page") : t.removeAttribute("aria-current");
    tabs.dataset.at = String(all.indexOf(tab));
    named();
    history.replaceState(null, "", tab.href);
    scrollTo(0, kept[view.dataset.view] ?? 0);
    scrolled();
  });
}
document.addEventListener("click", (event) => {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  event.preventDefault();
  fit(document, shown(), chip.dataset.show);
  history.replaceState(null, "", chip.href);
});`;

/**
 * Shows in `root` the view of `tab` and the offers of area `area` ("" for all,
 * as is an area no longer there: stopped, or edited, on another device),
 * with the chips saying so: in the page when a tab or chip is tapped, and in
 * content that arrives for the page while the friend has moved on.
 */
export function fit(root, tab, area) {
  const groups = [...root.querySelectorAll("[data-group]")];
  const at = groups.some((group) => group.dataset.group === area) ? area : "";
  for (const view of root.querySelectorAll("[data-view]")) view.hidden = view.dataset.view !== tab;
  for (const chip of root.querySelectorAll(".chip")) chip.setAttribute("aria-current", String(chip.dataset.show === at));
  for (const group of groups) group.hidden = Boolean(at) && group.dataset.group !== at;
}

/**
 * Food and Tables kept current: every age on them counts on as time passes,
 * by the server's clock, and the page asks for itself again once it is older
 * than a round, while it is open, comes back to the front or a tab is tapped. The
 * tab, area, scroll position and focus the friend has when the answer lands
 * stay; never under an open sheet (it waits for the sheet to close) or a form
 * being used, nor while the page is in the background. Offline it keeps what
 * it shows, ages counting; signed out, it reloads to say so.
 */
const FRESH = `
const ago = ${ago};
// Replaced with the rest of the page at each refresh, so it is looked up each time.
const clock = () => document.querySelector("[data-now]");
let skew = Number(clock().dataset.now) - Date.now();
let loaded = Date.now();
let asking = false, waiting = false;
const tick = () => {
  for (const el of document.querySelectorAll("[data-since]")) {
    const words = ago(Date.now() + skew - Number(el.dataset.since));
    if (words) el.textContent = words;
  }
};
// The items like this one: the same kind, going to the same place, saying the same.
const alike = (root, el) => [...root.querySelectorAll(el.tagName)].filter((other) => other.getAttribute("href") === el.getAttribute("href") && other.textContent === el.textContent);
const refresh = async () => {
  if (asking || document.visibilityState !== "visible" || Date.now() - loaded < Number(clock().dataset.every)) return;
  if (document.querySelector("dialog[open]")) return (waiting = true);
  if (document.activeElement?.closest("form")) return;
  asking = true;
  let html = null;
  try {
    // A shop's Undo stays until the friend moves on (a tab or a chip drops it from the address) or uses it.
    const res = await fetch("/" + shown() + (/[?&]done=hidden(&|$)/.test(location.search) ? location.search : ""), { cache: "no-store" });
    // Signed out or let go: the page itself says so.
    if (res.status === 404) return location.reload();
    if (res.ok && !res.redirected) html = await res.text();
  } catch {} finally {
    asking = false;
  }
  if (!html || document.activeElement?.closest("form")) return;
  // A sheet opened while it was asked: what came back waits for it to close.
  if (document.querySelector("dialog[open]")) return (waiting = true);
  const next = new DOMParser().parseFromString(html, "text/html");
  const main = next.querySelector("main");
  if (!main?.querySelector("[data-now]")) return;
  // The tab, area and place the friend is at now, which taps while it was asked may have changed.
  fit(main, shown(), chosen());
  const held = document.querySelector("main").contains(document.activeElement) ? document.activeElement : null;
  // Two days can have the same time and link: its place among those tells them apart.
  const nth = held ? alike(document, held).indexOf(held) : 0;
  const y = scrollY;
  document.querySelector("main").replaceWith(document.adoptNode(main));
  const add = next.getElementById("add-sheet");
  if (add) document.getElementById("add-sheet").replaceChildren(...[...add.childNodes].map((node) => document.adoptNode(node)));
  const alerts = next.querySelector('.tab[data-to="alerts"]');
  if (alerts) tabs.querySelector('[data-to="alerts"]').replaceChildren(...[...alerts.childNodes].map((node) => document.adoptNode(node)));
  named();
  scrollTo(0, y);
  // Focus stays on the same item, where a screen reader was.
  if (held) alike(document, held)[nth]?.focus({ preventScroll: true });
  scrolled();
  unphoto();
  skew = Number(clock().dataset.now) - Date.now();
  loaded = Date.now();
  tick();
};
setInterval(() => document.visibilityState === "visible" && (tick(), refresh()), 20_000);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && (tick(), refresh()));
addEventListener("pageshow", (event) => event.persisted && (tick(), refresh()));
document.addEventListener("sheetclosed", () => {
  if (!waiting) return;
  waiting = false;
  refresh();
});
// Alerts is another page, with nothing to refresh here.
tabs.addEventListener("click", (event) => views().some((v) => v.dataset.view === event.target.closest("[data-to]")?.dataset.to) && refresh());`;

/**
 * What names an icon added to the Home Screen, from whichever page. The
 * manifest makes it open at the friend's own sign-in link; it is asked for with
 * their cookie, as the link is on no page of theirs.
 */
const homeScreen = (href) =>
  `${href ? `<link rel="manifest" href="${esc(href)}" crossorigin="use-credentials">` : ""}<link rel="apple-touch-icon" href="${ICONS.touch.path}"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="SeatGoblin">`;

/** A screen's head: its theme colour is its ground, so the status bar is part of the page in either scheme. */
function shell({
  nonce,
  title,
  small,
  body,
  scripts = [],
  head = "",
  map = false,
  style = "",
  grouped = false,
  back = null,
  dock = "",
  sheets = "",
  manifest: start = "/manifest.webmanifest",
}) {
  return `<!doctype html>
<html lang="en"${grouped ? ` class="grouped"` : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light dark">
<meta name="theme-color" content="${grouped ? "#f2f2f7" : "#ffffff"}" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">${homeScreen(start)}${head}${map ? `<link rel="stylesheet" id="leaflet-css" href="${LEAFLET.css.path}" nonce="${nonce}">` : ""}
<title>${esc(title)}</title><style nonce="${nonce}">${STYLE}${style}</style></head><body>
<div class="bar" aria-hidden="true"><span>${esc(small ?? "")}</span></div>${back ? `<a class="back glass" href="${esc(back)}" aria-label="Back">${BACK}</a>` : ""}
<div class="app${dock ? " docked" : ""}${back ? " pushed" : ""}"><main>${body}</main></div>
${dock}${sheets}${map ? `<script nonce="${nonce}" id="leaflet" src="${LEAFLET.js.path}" async></script>` : ""}
<script nonce="${nonce}">${[BUSY, APP, ...scripts].join("\n")}</script>
</body></html>`;
}

/** A screen under a large title; `back` makes it a pushed one, with a back button and no tab bar. */
const titled = (h1, inner, extra = "") => `<div class="title"><h1>${esc(h1)}</h1>${extra}</div>${inner}`;

/** A pushed screen: a form or a step, with a way back. */
const pushed = ({ nonce, title, h1, small = h1, back, body, scripts, map, head, style, manifest: start }) =>
  shell({
    nonce,
    title: `${title}, SeatGoblin`,
    small,
    back,
    grouped: true,
    body: titled(h1, `<div class="wrap">${body}</div>`),
    scripts,
    map,
    head,
    style,
    manifest: start,
  });

const TABS = [
  ["food", "/food", BAG, "Food"],
  ["tables", "/tables", TABLE, "Tables"],
  ["alerts", "/alerts", BELL, "Alerts"],
];

/** The floating tab bar, `tab` current, and +; Alerts is marked while notifications are not set up or nothing gets through. */
const dock = (tab, alerts) =>
  `<div class="dock"><nav class="tabs glass" aria-label="Screens" data-at="${TABS.findIndex(([name]) => name === tab)}"><i class="lens"></i>${TABS.map(
    ([name, href, d, label]) =>
      `<a class="tab" href="${href}" data-to="${name}"${name === tab ? ` aria-current="page"` : ""}>${draw(d)}${label}${name === "alerts" && (!alerts.confirmed || alerts.failing) ? `<i class="dot"></i><span class="vh">, ${alerts.confirmed ? "not getting through" : "not set up"}</span>` : ""}</a>`,
  ).join("")}</nav><a class="add glass" href="/add?from=${tab}" data-opens="add-sheet" aria-label="Add a watch">${PLUS}</a></div>`;

/** The pills of one choice; `options` are [value, label]. */
const pills = (name, options, chosen, cols, type = "radio") =>
  `<div class="pills c${cols}">${options
    .map(
      ([value, label]) =>
        `<label class="pill"><input type="${type}" name="${name}" value="${esc(value)}"${(Array.isArray(chosen) ? chosen.includes(value) : chosen === value) ? " checked" : ""}><span>${esc(label)}</span></label>`,
    )
    .join("")}</div>`;

/** The two kinds of watch, food first, each its own box; one at its limit says so instead. */
function choices(counts) {
  const full = (kind) => (kind === "food" ? counts.areas >= MAX_AREAS : counts.restaurants >= MAX_RESTAURANTS);
  const choice = (kind, href, title, text) => {
    const head = `<span class="icn">${icon(kind, 22)}</span>`;
    if (full(kind))
      return `<li><div class="r full">${head}<span class="t">${title}<span class="sub">${kind === "food" ? `You're watching ${MAX_AREAS} areas` : `You're watching ${MAX_RESTAURANTS} restaurants`}, the most you can. Stop one to add another.</span></span></div></li>`;
    return `<li><a class="r" href="${href}">${head}<span class="t">${title}<span class="sub">${text}</span></span>${CHEVRON}</a></li>`;
  };
  return `<ul class="choices">${choice("food", "/add/food", "Food nearby", "Discounts around a place")}${choice("table", "/add/table", "Restaurant", "A free table on the days you want")}</ul>`;
}

/** The + sheet: both choices, on every tab. */
const addSheet = (counts) =>
  `<dialog id="add-sheet" tabindex="-1" aria-labelledby="add-title"><i class="grab"></i><div class="sheet"><h2 id="add-title">New watch</h2>${choices(counts)}</div></dialog>`;

/** How long ago, in words; null when it is in the future, as after the clock was set back. The page's script runs this too. */
function ago(ms) {
  if (!(ms >= 0)) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} hours ago` : `${Math.floor(hours / 24)} days ago`;
}
/** How long ago `at` was, kept true by the page's script as time passes; null as `ago` is. */
const age = (at, now) => {
  const words = ago(now - at);
  return words && `<span data-since="${at}">${words}</span>`;
};

/** What the title says of the friend's checks, in HTML: only what the runner actually did. Nothing when every watch's dates have passed, as each says so. */
function checkLine({ status, watches }) {
  const { check, failed, stale, idle, now } = status;
  if (idle) return watches.every((watch) => watch.past) ? "" : "No selected days in range. Try looking further ahead.";
  if (!check) return failed ? "Couldn't check yet. Retrying soon." : "Waiting for the first check.";
  const since = age(check.at, now);
  const when = since ? `Checked ${since}` : "Checked";
  if (failed) return `${when}; the latest check didn't go through.`;
  if (stale) return `${when}, before your latest change.`;
  return check.partial ? `${when}; some sites weren't checked.` : `${when}.`;
}

// The most matches one watch shows.
const MAX_SHOWN = 20;
/** A link only to an https page: anything else from a provider stays text. */
const httpsUrl = (url) => (typeof url === "string" && URL.canParse(url) && new URL(url).protocol === "https:" ? url : null);
/** An offer's photo only from Nesnězeno's own image host: any other is dropped. */
const photoUrl = (url) => (httpsUrl(url) && new URL(url).origin === PHOTOS ? url : null);

/** A sight's matches still on offer at `now`, and how many it found in all. */
function live(sight, now) {
  const items = sight.items.filter((item) => item.ends > now);
  return { items, count: items.length + sight.total - sight.items.length };
}

const DATES = {
  short: new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }),
  long: new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }),
};
/** "Today", "Tomorrow", or "Fri 18 Dec" (`long`: "Friday 18 December"), in the watch's own time zone. */
function day(date, timezone, now, length = "short") {
  const today = localParts(now, timezone).date;
  return date === today ? "Today" : date === addDays(today, 1) ? "Tomorrow" : DATES[length].format(new Date(`${date}T12:00:00Z`));
}
/** A clock as the page shows it: 7:30, 18:00. */
const clock = (text) => text.replace(/^0(\d)/, "$1");

/**
 * The one line a watch shows beside or instead of its matches, in HTML: only
 * what its last answer of this exact version said, and that it is not watched
 * at all while alerts have nowhere to go. Empty when its matches say it all.
 */
export function stateLine({ kind, site: name, sight }, now, watching = true) {
  const site = esc(name);
  if (!watching) return "Not watched until notifications are set up.";
  if (sight?.idle) return "No selected days in range. Try looking further ahead.";
  if (sight?.missing)
    return `${site} says ${kind === "food" ? "this page" : "this restaurant's page"} doesn't exist. Check its link: stop this watch and add it again with the right one.`;
  if (!sight?.at) return sight?.failed ? `${site} didn't answer. Retrying soon.` : "Waiting for the first check.";
  const food = kind === "food";
  const since = age(sight.at, now);
  const old = sight.failed
    ? `${site} didn't answer the last check.${since ? ` This is from ${since}.` : ""}`
    : sight.old && since
      ? `As of ${since}.`
      : "";
  const words = (...parts) => parts.filter(Boolean).join(" ");
  if (live(sight, now).count)
    return words(
      sight.partial &&
        (food ? `${site} didn't answer in full, so there may be more.` : "Not every date could be checked, so there may be more."),
      old,
    );
  if (sight.partial)
    return words(
      food ? `No offers found, but ${site} didn't answer in full.` : "No free table found, but not every date could be checked.",
      old,
    );
  return words(
    food
      ? "Nothing on sale right now. You'll get an alert when something is."
      : "Nothing free right now. You'll get an alert when a table opens.",
    old,
  );
}

/** What a sheet shows of a link's match, as data the page's script reads: text only, set with textContent. */
const sheetData = (data) => ` data-sheet="${esc(JSON.stringify(data))}"`;

/** A photo, or its placeholder when there is none or it fails. */
const PH = draw(BAG, 28).replace("<svg", `<svg class="ph"`);
const photo = (url, eager) =>
  `<span class="photo">${PH}${url ? `<img src="${esc(url)}" alt="" loading="${eager ? "eager" : "lazy"}" decoding="async" referrerpolicy="no-referrer">` : ""}</span>`;

/** One offer: its photo, name, shop, price, and when pickup ends; `hero` large. */
function offer(item, watch, now, hero) {
  const url = httpsUrl(item.url);
  const pic = photoUrl(item.image);
  const [from, to] = String(item.pickupWindow).split(" - ").map(clock);
  const when = day(item.pickupDate, watch.sight.timezone, now);
  const until = when === "Today" ? `Until ${to}` : `${when} until ${to}`;
  const was = item.originalPrice > item.price ? crowns(item.originalPrice) : "";
  const inner = `${photo(pic, hero)}<span class="line"><strong>${esc(item.name)}</strong><span class="price num">${esc(crowns(item.price))}</span><span class="sub">${esc(item.vendor)}</span>${was ? `<s class="num"><span class="vh">usually </span>${esc(was)}</s>` : ""}<span class="sub">${esc(until)}${item.stock === 1 ? `, <span class="low">last one</span>` : ""}</span></span>`;
  const cls = hero ? "hero" : "item";
  if (!url) return `<div class="${cls}">${inner}</div>`;
  const data = {
    shop: item.vendor,
    what: item.name,
    pickup: `Pick up ${when === "Today" || when === "Tomorrow" ? when.toLowerCase() : `on ${when}`}`,
    window: `${from} to ${to}`,
    price: crowns(item.price),
    was,
    left: String(item.stock),
    pic: pic ?? "",
    go: `Open in ${watch.site}`,
    vendor: item.vendorId ?? "",
  };
  return `<a class="${cls}" href="${esc(url)}" rel="noreferrer" data-opens="offer-sheet"${sheetData(data)}>${inner}</a>`;
}

/** "And 12 more", linked to the site's own page of them. */
function more(watch, shown, count) {
  const rest = count - shown;
  if (rest <= 0) return "";
  const site = httpsUrl(watch.sight.link);
  return `<p class="more sub">And ${rest} more.${site ? ` <a href="${esc(site)}" rel="noreferrer">See them on ${esc(watch.site)}</a>` : ""}</p>`;
}

/**
 * A watch's heading: its name, what it looks for (an area's place first, when
 * it has a name of its own), when and where its alerts go when it chose, and
 * Edit, which opens its form; a pause, with Resume.
 */
const heading = (watch, csrf) =>
  `<div class="top2"><h2>${esc(watch.name)}</h2><a class="edit" href="/edit?id=${encodeURIComponent(watch.id)}" aria-label="Edit ${esc(watch.name)}">Edit</a></div><p class="sub">${esc(watch.place ? `${watch.place} · ${watch.text}` : watch.text)}${watch.when ? `<span class="to">${esc(watch.when)}</span>` : ""}${watch.to ? `<span class="to">Alerts go to ${esc(and(watch.to.map(inSentence)))}</span>` : ""}</p>${watch.paused ? resume(csrf, `Alerts paused ${watch.paused}.`, watch.id) : ""}`;

/** A pause in words with Resume: of watch `id`, or of everything, then back on tab `back`. */
const resume = (csrf, words, id, back) =>
  form(
    "/pause",
    csrf,
    `${id ? hidden("id", id) : hidden("back", back)}<span>${esc(words)}</span>${button("quiet", "Resume", "Saving…", ` name="for" value="none"`)}`,
    ` class="toast act"`,
  );

/** A view's empty screen: what it does, and one way to add the first. */
const empty = (title, text, href, action) =>
  `<div class="empty"><h2>${title}</h2><p class="sub">${text}</p><a class="btn" href="${href}">${action}</a></div>`;

/** Food: each area's offers, photo first, the first area's first offer large. */
function foodView(model, watching) {
  const { watches, area, now, csrf } = model;
  const areas = watches.filter((w) => w.kind === "food");
  if (!watches.length) return `<div class="empty"><p class="sub">What should SeatGoblin watch for you?</p>${choices(model.counts)}</div>`;
  if (!areas.length)
    return empty(
      "Food nearby",
      "Shops near a place you choose put surplus food on sale at a discount on Nesnězeno. SeatGoblin tells you as soon as something goes on sale.",
      "/add/food",
      "Add a food area",
    );
  const shown = areas.some((w) => w.id === area) ? area : "";
  const chips =
    areas.length < 2
      ? ""
      : `<nav class="chips" aria-label="Areas">${[
          ["", "All", "/food"],
          ...areas.map((w) => [w.id, w.name, `/food?area=${encodeURIComponent(w.id)}`]),
        ]
          .map(
            ([id, name, href]) =>
              `<a class="chip" href="${esc(href)}" data-show="${esc(id)}" aria-current="${id === shown}">${esc(name)}</a>`,
          )
          .join("")}</nav>`;
  let hero = true;
  const sections = areas.map((watch) => {
    const { items, count } = watching && watch.sight?.at ? live(watch.sight, now) : { items: [], count: 0 };
    const list = items.slice(0, MAX_SHOWN);
    const big = hero && list.length && !(shown && shown !== watch.id) ? list.shift() : null;
    if (big) hero = false;
    const state = stateLine(watch, now, watching);
    const offers = `${big ? offer(big, watch, now, true) : ""}${list.length ? `<ul class="list">${list.map((item) => `<li>${offer(item, watch, now, false)}</li>`).join("")}</ul>` : ""}`;
    return `<section class="sec" id="w-${esc(watch.id)}" data-group="${esc(watch.id)}"${shown && shown !== watch.id ? " hidden" : ""}>${heading(watch, csrf)}${state ? `<p class="state${offers ? " first" : ""}">${state}</p>` : ""}${offers}${more(watch, items.length ? Math.min(items.length, MAX_SHOWN) : 0, count)}</section>`;
  });
  const hid = model.hidden
    ? `<section class="sec"><ul class="box"><li><a class="r" href="/hidden"><span class="t">Hidden shops</span><span class="go">${model.hidden}</span>${CHEVRON}</a></li></ul></section>`
    : "";
  return `${chips}${sections.join("")}${hid}`;
}

/** One time, linked to its booking page, which opens in a sheet first. */
function time(item, watch, now) {
  const url = httpsUrl(item.url);
  const wait = item.mode === "waitlist";
  const inner = `${esc(item.time)}${wait ? "<small>waitlist</small>" : ""}`;
  if (!url) return `<span class="time">${inner}</span>`;
  const data = {
    name: watch.name,
    day: day(item.date, watch.sight.timezone, now, "long"),
    time: item.time,
    party: String(item.party),
    note: wait ? "Waitlist only." : "",
    go: `Book on ${watch.site}`,
  };
  return `<a class="time" href="${esc(url)}" rel="noreferrer" aria-label="${esc(`${day(item.date, watch.sight.timezone, now)}, ${item.time}${wait ? ", waitlist" : ""}`)}" data-opens="table-sheet"${sheetData(data)}>${inner}</a>`;
}

// How long a table's opening still leads Tables: past it, the soonest table matters more.
const FRESH_MS = 86_400_000;

/**
 * Tables: the day and time first. The large card is the table that opened
 * most recently, when the runner saw it open within FRESH_MS, else the soonest.
 */
function tablesView(model, watching) {
  const { watches, now, csrf } = model;
  const restaurants = watches.filter((w) => w.kind === "table");
  if (!restaurants.length) {
    return watches.length
      ? empty(
          "Restaurant tables",
          "Paste a restaurant's booking link and pick your days. SeatGoblin tells you as soon as a table opens.",
          "/add/table",
          "Add a restaurant",
        )
      : `<div class="empty"><p class="sub">What should SeatGoblin watch for you?</p>${choices(model.counts)}</div>`;
  }
  const found = restaurants.map((watch) => ({
    watch,
    ...(watching && watch.sight?.at ? live(watch.sight, now) : { items: [], count: 0 }),
  }));
  const all = found.flatMap(({ watch, items }) => items.filter((item) => httpsUrl(item.url)).map((item) => ({ watch, item })));
  const opened = all.filter(({ item }) => Number.isFinite(item.opened) && item.opened <= now && now - item.opened < FRESH_MS);
  const lead = opened.length
    ? opened.reduce((a, b) => (b.item.opened > a.item.opened ? b : a))
    : all.reduce((a, b) => (!a || b.item.ends < a.item.ends ? b : a), null);
  let card = "";
  if (lead) {
    const { watch, item } = lead;
    const data = {
      name: watch.name,
      day: day(item.date, watch.sight.timezone, now, "long"),
      time: item.time,
      party: String(item.party),
      note: item.mode === "waitlist" ? "Waitlist only." : "",
      go: `Book on ${watch.site}`,
    };
    card = `<section class="sec"><a class="next" href="${esc(item.url)}" rel="noreferrer" data-opens="table-sheet"${sheetData(data)}><span class="when">${esc(data.day)}</span><b class="num">${esc(item.time)}</b><span class="who"><span><strong>${esc(watch.name)}</strong>Table for ${esc(item.party)}${item.mode === "waitlist" ? ", waitlist" : ""}</span><em>Book</em></span></a>${opened.includes(lead) ? `<p class="sub fresh">Opened ${age(item.opened, now)}</p>` : ""}</section>`;
  }
  const sections = found.map(({ watch, items, count }) => {
    const list = items.slice(0, MAX_SHOWN);
    const days = [];
    for (const item of list) {
      if (days.at(-1)?.date !== item.date) days.push({ date: item.date, items: [] });
      days.at(-1).items.push(item);
    }
    const state = watch.past
      ? `Your dates have passed. <a href="/edit?id=${encodeURIComponent(watch.id)}">Pick new dates</a>`
      : stateLine(watch, now, watching);
    const times = days.length
      ? `<ul class="days num">${days.map((d) => `<li><span>${esc(day(d.date, watch.sight.timezone, now))}</span><div>${d.items.map((item) => time(item, watch, now)).join("")}</div></li>`).join("")}</ul>`
      : "";
    return `<section class="sec rest" id="w-${esc(watch.id)}">${heading(watch, csrf)}${state ? `<p class="state${times ? " first" : ""}">${state}</p>` : ""}${times}${more(watch, list.length, count)}</section>`;
  });
  return `${card}${sections.join("")}`;
}

/** The devices that stopped taking notifications, until they are back or the friend dismisses them; `back` is where dismissing lands: a tab, or "alerts". */
function lostBlock({ alerts, csrf, pushable }, back) {
  if (!alerts.lost.length || !alerts.watching) return "";
  const names = and(alerts.lost.map((entry) => entry.label));
  const working = alerts.places.filter((place) => place.on && !place.failing).map((place) => inSentence(place.name));
  const still = working.length ? ` Your alerts still go to ${and(working)}.` : "";
  return `<div class="card setup"><strong>Notifications stopped on ${esc(names)}</strong><p class="sub">${alerts.lost.length === 1 ? "It doesn't" : "They don't"} accept them any more.${esc(still)}${alerts.lostHere || !pushable ? "" : ` To turn them on again, open SeatGoblin on ${alerts.lost.length === 1 ? "it" : "them"}.`}</p>${alerts.lostHere && pushable ? `<a class="btn" href="/alerts?via=page">${alerts.lost.length === 1 ? "Turn them on again" : "Turn them on here"}</a>` : ""}${form("/alerts/lost/dismiss", csrf, `${hidden("back", back)}${button("quiet gap", "Dismiss", "Saving…")}`)}</div>`;
}

/** A place's name inside a sentence: "this iPhone", "Discord". */
export const inSentence = (name) => name.replace(/^This /, "this ");

/** What needs doing before alerts arrive, as the most prominent thing on the tab `tab`: setting up, or switching alerts back on. */
function setupBlock(model, tab) {
  const { alerts } = model;
  if (!alerts.watching) {
    const [title, text, action] = alerts.lost.length
      ? [
          `Notifications stopped: ${and(alerts.lost.map((entry) => entry.label))} ${alerts.lost.length === 1 ? "doesn't" : "don't"} accept them any more`,
          "Nothing is watched until you turn them on again.",
          alerts.lostHere ? "Turn them on again" : "Open Alerts",
        ]
      : ["One more step: turn on notifications", "Nothing is watched until you do.", "Set up notifications"];
    // A place added and not tested yet: the test is what is left.
    if (alerts.places.length && !alerts.lost.length)
      return `<div class="card setup"><strong>Finish setting up notifications</strong><p class="sub">Nothing is watched until a test arrives.</p><a class="btn" href="/alerts">Finish setup</a></div>`;
    return `<div class="card setup"><strong>${esc(title)}</strong><p class="sub">${text}</p><a class="btn" href="/alerts">${action}</a></div>`;
  }
  if (!alerts.confirmed)
    return `<div class="card setup"><strong>Finish setting up notifications</strong><p class="sub">Send a test and confirm it arrived.</p><a class="btn" href="/alerts">Finish setup</a></div>`;
  if (!alerts.usual.length) return offBlock(true);
  // One card at a time: a pause first, as Resume is what is asked; then nothing getting through.
  if (model.paused) return pausedBlock(model, tab);
  if (alerts.failing)
    return `<div class="card setup"><strong>Alerts aren't getting through</strong><p class="sub">${esc(`${and(alerts.usual.map((name, i) => (i ? inSentence(name) : name)))} ${alerts.usual.length === 1 ? "doesn't" : "don't"} accept them right now. Open Alerts to send a test or turn on another place.`)}</p><a class="btn" href="/alerts">Open Alerts</a></div>`;
  return lostBlock(model, tab);
}

/** Everything paused: until when, and Resume; `back` is the tab or "alerts". */
const pausedBlock = ({ csrf, paused }, back) =>
  `<div class="card setup"><strong>${esc(`Alerts paused ${paused}`)}</strong><p class="sub">Your watches are still checked, so Food and Tables stay current. What's still there when alerts resume comes in one alert.</p>${form("/pause", csrf, `${hidden("back", back)}${button("btn", "Resume alerts", "Saving…", ` name="for" value="none"`)}`)}</div>`;

/** Every place switched off: nothing is sent, and checking goes on. */
const offBlock = (link) =>
  `<div class="card setup off"><strong>Alerts are off</strong><p class="sub">Nothing is sent until you switch a place on${link ? " in Alerts" : ""}. Your watches are still checked, so ${link ? "this page stays" : "Food and Tables stay"} current.</p>${link ? `<a class="btn" href="/alerts">Open Alerts</a>` : ""}</div>`;

/**
 * Asked once on a browser that is none of the friend's devices while alerts
 * go elsewhere: hidden until the page's script finds notifications can work here.
 */
function askBlock({ alerts, csrf }, tab) {
  // Each usual place as "your iPhone" asks it, and as "my iPhone" answers.
  const said = alerts.places
    .filter((place) => place.on)
    .map((place) =>
      place.kind === "ntfy"
        ? ["the ntfy app", "the ntfy app"]
        : place.kind === "discord"
          ? ["Discord", "Discord"]
          : [`your ${place.name}`, `my ${place.name}`],
    );
  const where = alerts.here.name.replace(/^This /, "");
  const pick = (answer, label, cls) => button(cls, label, "Saving…", ` name="answer" value="${answer}"`);
  return `<div class="card setup ask"><strong>Your alerts go to ${esc(and(said.map(([asked]) => asked)))}. Want them on this ${esc(where)} too?</strong>${form("/alerts/ask", csrf, `${hidden("back", tab)}<div class="two">${pick("yes", "Also here", "btn")}${pick("no", said.length === 1 ? `Just ${said[0][1]}` : "Not here", "quiet")}</div>`)}</div>`;
}

/** An offer's sheet, with a way to hide its shop given `csrf`, and a table's, filled by the page's script from the link pressed. */
const sheets = (
  csrf,
) => `<dialog id="offer-sheet" tabindex="-1" aria-labelledby="offer-shop"><i class="grab"></i><span class="photo">${PH}<img alt="" decoding="async" referrerpolicy="no-referrer" data-pic hidden></span><div class="sheet"><h2 id="offer-shop" data-fill="shop"></h2><p class="sub" data-fill="what"></p><dl class="facts num"><div><dt data-fill="pickup"></dt><dd data-fill="window"></dd></div><div><dt>Price</dt><dd><s data-fill="was"></s><span data-fill="price"></span></dd></div><div><dt>Left</dt><dd data-fill="left"></dd></div></dl><a class="btn" href="/" rel="noreferrer" data-go data-fill="go"></a>${csrf ? form("/hide", csrf, `<input type="hidden" name="vendor" data-value="vendor"><input type="hidden" name="name" data-value="shop">${button("quiet", "Hide this shop", "Hiding…")}`, ' class="two" data-hide') : ""}</div></dialog>
<dialog id="table-sheet" tabindex="-1" aria-labelledby="table-name"><i class="grab"></i><div class="sheet top"><h2 id="table-name" data-fill="name"></h2><p class="sub" data-fill="note"></p><dl class="facts num"><div><dt>Day</dt><dd data-fill="day"></dd></div><div><dt>Time</dt><dd data-fill="time"></dd></div><div><dt>People</dt><dd data-fill="party"></dd></div></dl><a class="btn" href="/" rel="noreferrer" data-go data-fill="go"></a></div></dialog>`;

/**
 * Food and Tables, one page: `tab` is the one shown, and the page's script
 * switches between them in place. Each has the friend's watches of its kind
 * with what they found, an Edit beside each, and its empty screen.
 */
export function renderTabs(model) {
  const { nonce, tab, watches, alerts, notice, now, every, ask, pushable } = model;
  const watching = alerts.watching;
  // Until alerts have somewhere to go, the setup card says it all.
  const line = watches.length && watching ? checkLine(model) : "";
  const status = line ? `<p class="checked sub">${line}</p>` : "";
  const said = model.undo
    ? form(
        "/unhide",
        model.csrf,
        `${hidden("vendor", model.undo.id)}<span>${esc(`${model.undo.name} is hidden.`)}</span>${button("quiet", "Undo", "Saving…")}`,
        ` class="toast act" role="status"`,
      )
    : toast(notice);
  const view = (name, title, mark, inner) =>
    `<section class="tabview" data-view="${name}" data-title="${title}, SeatGoblin"${tab === name ? "" : " hidden"}>${titled(title, "", mark)}${status}${tab === name ? said : ""}${watches.length ? setupBlock(model, name) : ""}${ask && watches.length ? askBlock(model, name) : ""}${inner}</section>`;
  const body = `${view("food", "Food", MARK, foodView(model, watching))}${view("tables", "Tables", "", tablesView(model, watching))}`;
  return shell({
    nonce,
    title: `${tab === "food" ? "Food" : "Tables"}, SeatGoblin`,
    small: tab === "food" ? "Food" : "Tables",
    // When this was rendered by the server's clock, and how often the runner looks again.
    body: `${body}<div hidden data-now="${now}" data-every="${every}"></div>${pushable ? holderOf(model) : ""}`,
    dock: dock(tab, alerts),
    sheets: `${sheets(watches.some((w) => w.kind === "food") && model.csrf)}${addSheet(model.counts)}`,
    // Devices are kept working from here too, and one the server dropped can come back.
    scripts: [FRESH, ...(pushable ? [PUSH] : [])],
  });
}

/** Add: the two kinds of watch, for a browser without the + sheet; back to the tab it was opened from. */
export function renderChoose(model) {
  return pushed({ nonce: model.nonce, title: "New watch", h1: "New watch", back: `/${model.from}`, body: choices(model.counts) });
}

/** A restaurant's first step: paste its booking page link. */
export function renderTableLink({ nonce, url = "", error, sites }) {
  const body = `<form method="get" action="/add/table">
<p class="lead">Open the restaurant on its booking site and copy the link from the address bar.</p>
<label class="label" for="url">Booking link</label>
<input class="input" id="url" name="url" type="url" inputmode="url" autocomplete="off" placeholder="https://" required value="${esc(url)}"${invalid(error, "url")}>${fieldError(error, "url")}
<button class="primary" type="submit">Continue</button>
</form>
<details${error?.sites ? " open" : ""}><summary>Which booking sites work?</summary><p class="muted">${esc(sites.join(", "))}.</p></details>`;
  return pushed({ nonce, title: "New restaurant", h1: "New restaurant", back: "/tables", body });
}

/** The quiet line above a save button while notifications are not set up. */
const nextStep = (confirmed) => (confirmed ? "" : `<p class="next-step">Next, turn on notifications.</p>`);

/**
 * "Send alerts to": the usual places, or ones of the watch's own, from those
 * set up. Shown once there is a choice to make, or the watch made one.
 */
function sendTo({ alerts, fields, error }) {
  const choosable = alerts.places.filter((place) => place.ready);
  const chosen = fields.get("alerts") === "chosen";
  if (choosable.length < 2 && !chosen) return "";
  const ticked = fields.getAll("alerts-to");
  const usual = alerts.usual.length ? `Now ${and(alerts.usual.map(inSentence))}.` : "Alerts are off now: every place is switched off.";
  return `<fieldset class="send-to"><legend>Send alerts to</legend>${pills(
    "alerts",
    [
      ["usual", "Usual places"],
      ["chosen", "Choose"],
    ],
    chosen ? "chosen" : "usual",
    2,
  )}
<p class="muted gap usual">${esc(usual)} Change them in Alerts.</p>
<div class="custom one results">${choosable.map((place) => `<label class="pill"><input type="checkbox" name="alerts-to" value="${esc(place.id)}"${ticked.includes(place.id) ? " checked" : ""}><span>${esc(place.name)}</span></label>`).join("")}</div>${fieldError(error, "alerts")}</fieldset>`;
}

const PAUSES = [
  ["tomorrow", "Until tomorrow"],
  ["week", "For a week"],
  ["always", "Until I resume"],
];

/**
 * Under an edited watch's form, each its own form so none sends the edits:
 * its pause (the choices, or until when it holds and Resume), `more`, and
 * Stop watching.
 */
const editExtras = (id, csrf, paused, more = "") => {
  const pause = (value, label) =>
    `<li>${form("/pause", csrf, `${hidden("id", id)}${button("r", label, "Saving…", ` name="for" value="${value}"`)}`)}</li>`;
  return `<div class="later"><p class="label">Pause alerts</p><ul class="box">${
    paused
      ? `<li><div class="r"><span class="t">${esc(`Paused ${paused}`)}</span></div></li>${pause("none", "Resume alerts")}`
      : PAUSES.map(([value, label]) => pause(value, label)).join("")
  }</ul></div>${more}${form("/remove", csrf, `${hidden("id", id)}<button class="stop later" type="submit">Stop watching</button>`)}`;
};

/** A restaurant's details, to add (`id` absent) or edit. */
export function renderTable(model) {
  const { nonce, csrf, id, site, link, fields, error, timezones, confirmed, today, paused } = model;
  const editing = id !== undefined;
  const v = (name) => fields.get(name) ?? "";
  const timeOptions = [
    ["any", "Any time"],
    ["lunch", "Lunch"],
    ["dinner", "Dinner"],
    ["custom", "Custom"],
  ];
  const aheadOptions = [
    ...AHEAD.map((n) => [String(n), n === 7 ? "1 week" : n === 14 ? "2 weeks" : `${n} days`]),
    ["custom", "Custom"],
    ["dates", "Dates"],
  ];
  const dates = fields.getAll("dates");
  const dateInput = (name, label, value, id = name, first = true) =>
    `<label>${label}<input class="input" id="${id}" name="${name}" type="date" min="${today}" max="${addDays(today, MAX_DAYS_AHEAD - 1)}" value="${esc(value)}"${first ? invalid(error, id) : ""}></label>`;
  // Japan's unless chosen: said only once another was chosen, and asked as a question until then.
  const zoneOptions = (first) =>
    `<option value="">${esc(first)}</option>${timezones.map((tz) => `<option${tz === v("timezone") ? " selected" : ""}>${esc(tz)}</option>`).join("")}`;
  // A site whose restaurants are mostly in one country assumes it, asked as a question and named once another is chosen; any other site's zone is asked outright.
  const usual = timezones && model.usualCountry;
  const zone = usual
    ? `<details${error?.field === "timezone" ? " open" : ""}><summary>${v("timezone") ? `Time zone: ${esc(v("timezone"))}` : `Restaurant not in ${esc(usual)}?`}</summary><p class="muted">Pick its time zone, so the days and times you choose are the restaurant's own.</p>
<select class="gap" id="timezone" name="timezone" aria-label="Time zone"${invalid(error, "timezone")}>${zoneOptions(`${usual} (${DEFAULT_ZONE})`)}</select>${fieldError(error, "timezone")}</details>`
    : "";
  const asked =
    timezones && !usual
      ? `<div><label class="label" for="timezone">Where is the restaurant?</label><select id="timezone" name="timezone"${error?.field === "timezone" ? invalid(error, "timezone") : model.zoneInUse ? ` aria-describedby="timezone-now"` : ""}>${zoneOptions("Pick its time zone")}</select>${fieldError(error, "timezone")}
<p class="muted gap"${model.zoneInUse ? ` id="timezone-now">Until you pick one, its days follow ${esc(model.zoneInUse)} time.` : ">So the days and times you choose are the restaurant's own."}</p></div>`
      : "";
  const inner = `${editing ? hidden("id", id) : hidden("url", v("url"))}
${topError(error)}<div class="fields">
<div><p class="muted site"><a href="${esc(link)}" rel="noreferrer">${esc(model.name || v("name") || "This restaurant")} on ${esc(site)}</a></p>${editing ? "" : `<a class="quiet" href="/add/table?change=${encodeURIComponent(v("url"))}">Change link</a>`}</div>
<div><label class="label" for="name">Restaurant name</label><input class="input" id="name" name="name" maxlength="80" autocomplete="off" value="${esc(v("name"))}"${invalid(error, "name")}>${fieldError(error, "name")}</div>
${asked}<div><div class="stepper"><label class="label" for="party">People</label><span><button type="button" data-step="-1" aria-label="One person fewer" hidden>−</button><input id="party" name="party" type="number" inputmode="numeric" min="1" max="${MAX_PARTY}" required value="${esc(v("party"))}"${invalid(error, "party")}><button type="button" data-step="1" aria-label="One person more" hidden>+</button></span></div>${fieldError(error, "party")}</div>
<fieldset class="days-f"><legend>Days</legend>${pills(
    "weekdays",
    WEEKDAYS.map((day) => [day, DAY_NAMES[day]]),
    fields.getAll("weekdays"),
    7,
    "checkbox",
  )}<p class="muted gap">Leave blank for any day.</p></fieldset>
<fieldset><legend>Time</legend>${pills("time", timeOptions, v("time"), 4)}
<div class="custom"><label>From<input class="input" id="after" name="after" type="time" value="${esc(v("after"))}"${invalid(error, "after")}></label><label>Until<input class="input" id="before" name="before" type="time" value="${esc(v("before"))}"${invalid(error, "before")}></label></div>${fieldError(error, "after")}${fieldError(error, "before")}</fieldset>
<fieldset><legend>Look ahead</legend>${pills("ahead", aheadOptions, v("ahead"), 3)}
<div class="custom one"><label>Days ahead, 1 to ${MAX_DAYS_AHEAD}<input class="input" id="ahead-custom" name="ahead-custom" inputmode="numeric" value="${esc(v("ahead-custom"))}"${invalid(error, "ahead-custom")}></label></div>${fieldError(error, "ahead-custom")}</fieldset>
<fieldset class="dates"><legend>Dates</legend>${pills(
    "span",
    [
      ["list", "Pick dates"],
      ["range", "From and to"],
    ],
    v("span") || "list",
    2,
  )}
<div class="custom one list">${Array.from({ length: MAX_DATES }, (_, i) => dateInput("dates", i ? "Another date" : "Date", dates[i] ?? "", i ? `dates-${i + 1}` : "dates", !i)).join("")}</div>${fieldError(error, "dates")}
<div class="custom range">${dateInput("from-date", "From", v("from-date"))}${dateInput("to-date", "To", v("to-date"))}</div>${fieldError(error, "from-date")}${fieldError(error, "to-date")}</fieldset>
${sendTo(model)}</div>${zone}
<p class="sentence" id="sentence" aria-live="polite" hidden></p>
${nextStep(confirmed)}${button("primary", editing ? "Save changes" : "Start watching", "Saving…")}`;
  const body =
    form(editing ? "/edit" : "/restaurants/add", csrf, inner, ` data-kind="table" novalidate`) +
    (editing ? editExtras(id, csrf, paused) : "");
  const h1 = editing ? model.name || v("name") || "Restaurant" : "New restaurant";
  return pushed({
    nonce,
    title: h1,
    h1,
    back: editing ? "/tables" : `/add/table?change=${encodeURIComponent(v("url"))}`,
    body,
    scripts: [LIVE],
  });
}

/** "Can't find your area?": typed coordinates, open when a search came to nothing or they are already in use. */
const coordinates = (open, inner) =>
  `<details id="coordinates"${open ? " open" : ""}><summary>Can't find your area?</summary><p class="muted">Enter its latitude and longitude.</p>${inner}</details>`;

/** A food area, to add or edit. */
export function renderFood(model) {
  const { nonce, csrf, id, fields, error, confirmed, paused, hidden: hid } = model;
  const editing = id !== undefined;
  const v = (name) => fields.get(name) ?? "";
  const radiusOptions = [...RADII.map((n) => [String(n), `${n} km`]), ["custom", "Custom"]];
  const priceOptions = [["any", "Any price"], ...PRICES.map((n) => [String(n), `${n} Kč`]), ["custom", "Custom"]];
  const inner = `${editing ? hidden("id", id) : ""}
${topError(error)}<div class="fields">
<div><label class="label" for="place">Address or area</label>
<div class="combo"><input class="input" id="place" name="place" autocomplete="off"${error?.field === "place" ? "" : ` aria-describedby="place-note"`} placeholder="A street, a district or a town" value="${esc(v("place"))}"${invalid(error, "place")}>${fieldError(error, "place")}
<ul id="place-list" role="listbox" aria-label="Places" hidden></ul><a class="credit" id="place-credit" href="https://www.openstreetmap.org/copyright" hidden>© OpenStreetMap contributors</a></div>
<p class="muted gap" id="place-status" role="status" hidden></p>
<p class="muted gap" id="place-note">Kept approximate, to about 1 km.</p>
<input type="hidden" id="picked" name="picked" value="${esc(v("picked"))}"><input type="hidden" id="picked-at" name="picked-at" value="${esc(v("picked-at"))}">
<button class="outline locate" type="button" id="locate" hidden>Use my location</button>
${mapBox("", "Drag the dot to move the area.")}<p class="error" id="away" role="status" hidden>Your location may be outside this area now.</p>
${coordinates(error?.field === "lat" || (v("lat") && !v("picked")), `<div class="custom"><label>Latitude<input class="input" id="lat" name="lat" inputmode="decimal" placeholder="50.08" value="${esc(v("lat"))}"${invalid(error, "lat")}></label><label>Longitude<input class="input" id="lon" name="lon" inputmode="decimal" placeholder="14.44" value="${esc(v("lon"))}"></label></div>${fieldError(error, "lat")}`)}</div>
<div><label class="label" for="label">Name (optional)</label><input class="input" id="label" name="label" maxlength="${LABEL_MAX}" autocomplete="off" placeholder="Work, Home" value="${esc(v("label"))}"${invalid(error, "label")}>${fieldError(error, "label")}<p class="muted gap">Food and your alerts show it instead of the place.</p></div>
<fieldset><legend>Distance</legend>${pills("radius", radiusOptions, v("radius"), 5)}
<div class="custom one"><label>Kilometres, ${MIN_RADIUS_KM} to ${MAX_RADIUS_KM}<input class="input" id="radius-custom" name="radius-custom" inputmode="decimal" value="${esc(v("radius-custom"))}"${invalid(error, "radius-custom")}></label></div>${fieldError(error, "radius-custom")}</fieldset>
<fieldset><legend>Max price</legend>${pills("price", priceOptions, v("price"), 5)}
<div class="custom one"><label>Price (Kč)<input class="input" id="price-custom" name="price-custom" inputmode="numeric" value="${esc(v("price-custom"))}"${invalid(error, "price-custom")}></label></div>${fieldError(error, "price-custom")}</fieldset>
<fieldset><legend>Alert times</legend>${pills(
    "when",
    [
      ["any", "Any time"],
      ["custom", "Choose"],
    ],
    v("when") || "any",
    2,
  )}
<div class="custom one">${pills(
    "alert-days",
    WEEKDAYS.map((day) => [day, DAY_NAMES[day]]),
    fields.getAll("alert-days"),
    7,
    "checkbox",
  )}${fieldError(error, "alert-days")}
<div class="custom"><label>From<input class="input" id="alert-after" name="alert-after" type="time" value="${esc(v("alert-after"))}"${invalid(error, "alert-after")}></label><label>Until<input class="input" id="alert-before" name="alert-before" type="time" value="${esc(v("alert-before"))}"${invalid(error, "alert-before")}></label></div>${fieldError(error, "alert-after")}${fieldError(error, "alert-before")}
<p class="muted">Only for food you can pick up in these hours. What turns up outside them comes in one alert when they start.</p></div></fieldset>
${sendTo(model)}</div>
${nextStep(confirmed)}${button("primary", editing ? "Save changes" : "Start watching", "Saving…")}`;
  const shops = `<div class="later"><p class="label">Shops</p><ul class="box"><li><a class="r" href="/hidden?area=${encodeURIComponent(id)}"><span class="t">Hide a shop${hid ? `<span class="sub">${hid} hidden</span>` : ""}</span>${CHEVRON}</a></li></ul></div>`;
  // Not restored by the browser after Back: it would bring back some fields and not
  // others, after the script has drawn them. A page from the back/forward cache is whole.
  const body =
    form(editing ? "/edit" : "/offers/add", csrf, inner, ` data-kind="food" novalidate autocomplete="off"`) +
    (editing ? editExtras(id, csrf, paused, shops) : "");
  const h1 = editing ? model.name || "Food area" : "New food area";
  return pushed({ nonce, title: h1, h1, back: "/food", body, scripts: [PLACES, FORM_MAP], map: true });
}

/**
 * Without JavaScript, typed words come here: the places they match, to pick
 * one, or why there are none. The distance and price ride along unchanged.
 */
export function renderPlaces(model) {
  const { nonce, csrf, id, action, query, places, refusal, carried } = model;
  const keep = `${id !== undefined ? hidden("id", id) : ""}${carried.map(([name, value]) => hidden(name, value)).join("")}`;
  // Words and coordinates are separate posts, so neither is ever saved over the other.
  const again = `${form(
    action,
    csrf,
    `${keep}
<label class="label" for="place">Search again</label><input class="input" id="place" name="place" autocomplete="off" value="${esc(query)}"${places?.length ? "" : " autofocus"}>
${button("outline locate", "Search", "Searching…")}`,
  )}
${coordinates(
  !places?.length,
  form(
    action,
    csrf,
    `${keep}<div class="custom"><label>Latitude<input class="input" name="lat" inputmode="decimal" placeholder="50.08"></label><label>Longitude<input class="input" name="lon" inputmode="decimal" placeholder="14.44"></label></div>
${button("outline locate", "Use these coordinates", "Saving…")}`,
  ),
)}`;
  let body;
  if (refusal) {
    body = `<p class="error top-error" role="alert">${esc(refusal)}</p>${again}`;
  } else if (!places.length) {
    body = `<p class="lead">No matches. Try a nearby street or town.</p>${again}`;
  } else {
    body = `${form(
      action,
      csrf,
      `${keep}<fieldset><legend>Which place do you mean?</legend><div class="results">${places
        .map(
          (place) =>
            `<label class="pill"><input type="radio" name="pick" required value="${esc(`${place.lat},${place.lon},${place.label}`)}"${places.length === 1 ? " checked" : ""}><span>${esc(place.label)}</span></label>`,
        )
        .join("")}</div>
<a class="credit" href="https://www.openstreetmap.org/copyright">© OpenStreetMap contributors</a></fieldset>
${button("primary", id !== undefined ? "Save changes" : "Start watching", "Saving…")}`,
    )}
<div class="later">${again}</div>`;
  }
  return pushed({
    nonce,
    title: "Pick a place",
    h1: "Pick a place",
    back: id !== undefined ? `/edit?id=${encodeURIComponent(id)}` : "/add/food",
    body,
  });
}

const STORES = {
  iphone: `<a href="https://apps.apple.com/app/ntfy/id1625396347">Get ntfy from the App Store</a>`,
  android: `<a href="https://play.google.com/store/apps/details?id=io.heckel.ntfy">Get ntfy from Google Play</a>`,
};

/** A value to copy: shown, selectable, with a copy button once the script runs. */
const copyable = (id, value, label) =>
  `<span class="channel"><code id="${id}">${esc(value)}</code><button class="outline" type="button" data-copy="${id}" hidden>${esc(label)}</button></span><span class="muted" id="${id}-help" hidden>Press and hold it to copy it.</span>`;

/** The phone steps' "add your topic", as a step's [how, what follows]: only what this phone does. */
function topicStep({ ntfy }, phone) {
  const server = ntfy.server
    ? `<p class="muted gap">In ntfy, turn on "Use another server" and paste this server:</p>${copyable("server", ntfy.server, "Copy")}`
    : "";
  const topic = copyable("topic", ntfy.topic, "Copy topic");
  if (phone === "android") {
    return [
      "",
      `<a class="outline wide" href="${esc(ntfy.app)}">Open my topic in ntfy</a>
<p class="muted gap">If that doesn't open it: copy the topic, then in ntfy tap + and paste it.</p>${topic}${server}`,
    ];
  }
  if (phone === "iphone") return ["Copy it, then in ntfy tap + and paste it.", `${topic}${server}`];
  return [
    "On your phone, in ntfy, tap + and paste this topic. Or open your invite link on your phone to set it up there.",
    `${topic}${server}`,
  ];
}

// The buttons the guide names, drawn as the systems draw them, small, beside their words.
const glyph = (inner, extra = "") =>
  `<svg class="glyph" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>${inner}</svg>`;
const GLYPHS = {
  share: glyph(`<path d="${D.share}"/>`),
  // Safari's page menu at the left of the address (iOS 27): three lines, the last one short.
  menu: glyph(`<path d="${D.menu}"/>`),
  more: glyph(
    `<circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/>`,
  ),
  add: glyph(`<path d="${D.add}"/>`),
  bell: glyph(`<path d="${D.bell}"/>`),
  app: `<svg class="glyph" width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">${ICON}</svg>`,
};
/** A button's name as the friend will see it on screen: its drawing, then its words; a drawing alone (•••, the page menu) is named for screen readers. */
const key = (glyphName, words) =>
  words
    ? `<span class="key">${glyphName ? GLYPHS[glyphName] : ""}${esc(words)}</span>`
    : `<span class="key" role="img" aria-label="${glyphName === "menu" ? "Menu" : "More"}">${GLYPHS[glyphName]}</span>`;

const DEVICES = { iphone: "iPhone or iPad", android: "Android phone", other: "computer" };
const tap = (phone) => (phone === "other" ? "Click" : "Tap");

/**
 * Where Share is, by `share` (lookOf in host-guide): Safari's place by its
 * version, else its others; its tab layout, which the browser doesn't tell,
 * can move it, so the other places follow, folded (otherShares), and need no
 * hint here. Other browsers have one place.
 */
function firstStep(share) {
  const button = key("share", "Share");
  const beside = (glyphName) => `Tap ${key(glyphName)} beside the address, then ${button}.`;
  return {
    menu: [beside("menu"), ""],
    more: [beside("more"), ""],
    bar: [`Tap ${button} in the bar at the bottom.`, ""],
    top: [`Tap ${button} at the top right.`, ""],
    chrome: [`Tap ${button} at the right of the address bar.`, ""],
    firefox: [`Tap ${button} in the address bar.`, `No ${button} there? Open Firefox's menu, then tap Share.`],
    edge: [`Open Edge's menu at the bottom of the screen, then tap ${button}.`, "Can't find it? Open your invite link in Safari instead."],
  }[share];
}

/** The steps of turning on notifications on `phone`, as [what to do, how] in HTML; `look` places Share. */
function steps(phone, look = {}) {
  const last = [
    [
      `${tap(phone)} ${key("bell", "Turn on notifications")}.`,
      phone === "iphone" ? "It's on the page that opens from the icon." : "It's on this page, below.",
    ],
    [
      `${tap(phone)} ${key("", "Allow")}.`,
      phone === "iphone"
        ? "Your iPhone asks whether SeatGoblin may send notifications."
        : "Your browser asks whether this page may send notifications.",
    ],
  ];
  if (phone !== "iphone") return last;
  return [
    firstStep(look.share ?? "menu"),
    [
      `Tap ${key("add", "Add to Home Screen")}, then ${key("", "Add")}.`,
      "Not in the list? Tap View More, or Edit Actions at the bottom to add it. If you see Open as Web App, leave it on.",
    ],
    [`Open ${key("app", "SeatGoblin")} from your Home Screen.`, "The setup goes on there."],
    ...last,
  ];
}

/** Step `n` of `phone`'s guide on the page: its words and its pictures (or `pics`), which say what its "how" did. */
const step = (phone, look, n, pics = pictures(phone, look)[n - 1]) => block(n, steps(phone, look)[n - 1][0], "", pics);

/** What to check when a test went to `phone` and nothing arrived. */
const TROUBLE = {
  iphone: [
    "Focus or Do Not Disturb is off: swipe down from the top right corner of the screen to check.",
    "In Settings, Notifications, SeatGoblin, Allow Notifications is on.",
    "You opened SeatGoblin from its icon on your Home Screen, not in Safari. Only the icon gets notifications.",
  ],
  android: [
    "Do Not Disturb is off: swipe down from the top of the screen to check.",
    "In Settings, Apps, your browser (usually Chrome), Notifications, notifications are on.",
    "Your phone isn't saving battery by stopping your browser in the background.",
  ],
  other: [
    "Focus or Do Not Disturb is off.",
    "Your computer lets your browser show notifications: on a Mac in System Settings, Notifications; on Windows in Settings, System, Notifications.",
    "Your browser is open. Some only show notifications while they run.",
  ],
};

/** How to undo a "Don't Allow" on `phone`. */
const UNBLOCK = {
  iphone:
    "Open Settings, then Notifications, then SeatGoblin, and turn on Allow Notifications. Then come back here and tap Turn on notifications again.",
  android:
    "Tap the icon to the left of the address, then Permissions, and allow Notifications. Then reload this page and tap Turn on notifications again.",
  other:
    "Click the icon to the left of the address, set Notifications to Allow, then reload this page. In Safari on a Mac: Safari, Settings, Websites, Notifications.",
};

/** What to do on `kind` (or any phone) once the friend's page is open there. */
const THERE = {
  iphone: "On your iPhone or iPad, tap Start on the page that opens, then follow the steps there.",
  android: "On your Android phone, tap Turn on notifications on the page that opens, then Allow.",
  other: "On your computer, click Turn on notifications on the page that opens, then Allow.",
  phone: "Then follow the steps on your phone.",
};

/** The QR code and link that open the friend's own page on another device (`kind`, or any phone), signed in, at this step. */
function elsewhere(model, kind) {
  const { link } = model;
  const computer = kind === "other";
  const name = kind === "phone" ? "phone" : DEVICES[kind];
  return `<p class="lead">${computer ? "On your computer, open this link." : `Point your ${kind === "iphone" ? "iPhone's or iPad's" : "phone's"} camera at this code. It opens your page there, signed in.`}</p>
${computer ? "" : `<div class="qr-box">${qrSvg(link, `A code that opens your page on your ${name}`)}</div><p class="muted">Or open this link on your ${esc(name)}:</p>`}
${copyable("invite", link, "Copy link")}
<p class="muted gap">Keep it private: it signs in as you.</p>
<p class="gap">${THERE[kind]}</p><a class="quiet gap" href="/alerts">I've done it</a>`;
}

/** The other ways, linked: the guide is only ever a signed-in friend's. */
const OTHER_WAYS = `the ntfy app or Discord from <a href="/alerts">Alerts</a>`;

/** The friend's guide for this device, every state hidden until the script picks one; without it, what to do instead. */
function guide(model) {
  const { phone, look, inApp, publicKey, csrf, alerts, link } = model;
  const n = phone === "iphone" ? 4 : 1;
  const turnOn = `<button class="primary" type="button" data-turn-on>${GLYPHS.bell}Turn on notifications</button>`;
  const state = (name, inner) => `<div data-state="${name}" hidden>${inner}</div>`;
  const browser = phone === "android" ? "Chrome" : "Safari";
  // A device whose push service refuses is not on here: its steps turn it on again.
  const on = alerts.devices.filter((id) => !alerts.places.find((place) => place.id === id)?.failing);
  return `${DEFS}<div id="here" class="here" data-key="${esc(publicKey)}" data-csrf="${esc(csrf)}" data-phone="${phone}" data-devices="${esc(on.join(" "))}"${inApp ? ` data-inapp="${esc(link)}"` : ""}>
<p data-state="none">Notifications from this page need JavaScript, which is off in this browser. Turn it on and reload, or use ${OTHER_WAYS}.</p>
${state("install", `<p>On ${phone === "iphone" ? "an iPhone or iPad" : "this device"}, notifications come through a SeatGoblin icon on your Home Screen. Add it first, then turn them on from it.</p><a class="primary" href="/alerts/app">Start</a>`)}
${state("turn-on", `${guideList([step(phone, look, n, [turnOn]), step(phone, look, n + 1)])}<p class="later">Then alerts arrive like this:</p>${alertPicture(phone, look)}`)}
${state("allow", guideList([step(phone, look, n + 1)]))}
${state("saving", `<p class="now">Turning on notifications…</p>`)}
${state("dismissed", `<p class="now">You closed the question without choosing.</p><p class="muted gap">Tap Turn on notifications again, then Allow.</p>${turnOn}`)}
${state("denied", `<p class="now">Notifications are blocked for this page.</p><p class="gap">${UNBLOCK[phone]}</p><p class="muted gap">In a private or incognito window they are always blocked: open your page in a normal window instead.</p>${turnOn}`)}
${state("failed", `<p class="error" role="alert" data-error>Notifications couldn't be turned on. Try again.</p>${turnOn}`)}
${state("on", `<p class="now">Notifications are on here.</p><a class="btn" href="/alerts">Done</a>`)}
${state("old", `<p class="now">This ${phone === "iphone" ? "iPhone" : "device"} is too old for notifications from this page.</p><p class="muted gap">They need iOS 16.4 or later: Settings, General, Software Update. Or use ${OTHER_WAYS}.</p>`)}
${state("unsupported", `<p class="now">This browser can't show notifications from this page.</p><p class="muted gap">Open your page in Chrome, Edge, Firefox or Safari. In a private or incognito window, open a normal one instead. Or use ${OTHER_WAYS}.</p>`)}
${state(
  "inapp",
  `<p class="now">This page is open inside another app, which can't show its notifications.</p><p class="gap">${
    phone === "android"
      ? `Tap ${key(null, "⋮")} at the top, then Open in Chrome (or Open in browser).`
      : `Tap ${key("more")} or ${key("share", "Share")}, then Open in ${browser} (or Open in browser).`
  }</p><p class="muted gap">If you can't find it, copy your link and paste it into ${browser}'s address bar. Keep it private: it signs in as you.</p>${inApp ? copyable("invite", link, "Copy link") : ""}<p class="muted gap">Or use ${OTHER_WAYS}.</p>`,
)}
</div>`;
}

/** Help for what goes wrong, folded into one line that opens to the list, script or not. */
function help(phone) {
  const item = (title, text) => `<details><summary>${title}</summary><p class="muted">${text}</p></details>`;
  return `<details class="help later"><summary>Something not working?</summary>
${item("I tapped Don't Allow", esc(UNBLOCK[phone]))}
${item("The test didn't arrive", `Check that:</p><ul class="fixes">${TROUBLE[phone].map((fix) => `<li>${esc(fix)}</li>`).join("")}</ul><p class="muted">Then send another test from Alerts.`)}
${phone === "iphone" ? item("I removed the SeatGoblin icon", "Notifications stop with it. Open your invite link in Safari, come back here and add the icon again.") : ""}
${phone === "iphone" ? item("My iPhone is older", `Notifications from this page need iOS 16.4 or later. Update in Settings, General, Software Update, or use ${OTHER_WAYS}.`) : ""}
${item("It opened inside Messenger, Instagram or another app", `Open it in ${phone === "android" ? "Chrome" : "Safari"} instead: look for ${phone === "android" ? "⋮" : "•••"} or Share, then Open in ${phone === "android" ? "Chrome" : "Safari"}. Or open your invite link there.`)}
${item("I'm in a private window", "Notifications don't work in private or incognito windows. Open your invite link in a normal one.")}
${item("My browser can't do it", `Use Chrome, Edge, Firefox or Safari, or ${OTHER_WAYS}.`)}
</details>`;
}

/** One choice of several, a box of its own. */
const option = (href, label, text) =>
  `<li><a class="r" href="${esc(href)}"><span class="t">${esc(label)}<span class="sub">${esc(text)}</span></span>${CHEVRON}</a></li>`;

/** Which device the notification steps are for: this one (null), "another" to pick one, or the other one's kind ("phone" for any phone). */
function pageTarget({ phone, detected, asked, where, pushable }) {
  if (!pushable) return null;
  if (where === "another") return "another";
  if ((asked && phone !== detected) || where === "phone") return asked ? phone : "phone";
  return null;
}

/** Turning on this browser's notifications, or another device's. */
function pageWay(model) {
  const { alerts, phone, asked, where, pushable } = model;
  if (!pushable)
    return `<p class="lead">Notifications from this page aren't available on this server. Use the ntfy app or Discord instead.</p>`;
  const target = pageTarget(model);
  let setup;
  if (target === "another") {
    const pick = (kind, label, text) => option(`/alerts?via=page&where=phone&phone=${kind}`, label, text);
    return `<h2>Which device?</h2><ul class="choices">${pick("iphone", "iPhone or iPad", "Scan a code with it.")}${pick("android", "Android phone", "Scan a code with it.")}${pick("other", "Computer", "Open a link on it.")}</ul>`;
  }
  if (target) return elsewhere(model, target);
  if (phone === "other" && !where && !alerts.devices.length) {
    setup = `<h2>Where do you want alerts?</h2><ul class="choices">${option(`/alerts?via=page${asked ? `&phone=${phone}` : ""}&where=here`, "This computer", "While your browser is open.")}${option("/alerts?via=page&where=phone", "My phone", "Scan a code to set it up there.")}</ul>`;
    return setup;
  }
  const devices = ["iphone", "android", "other"].filter((key) => key !== phone);
  const pick = `<p class="muted phones" data-when-on="no">Not on ${phone === "other" ? "a computer" : phone === "iphone" ? "an iPhone or iPad" : "an Android phone"}? Show the steps for ${devices.map((key) => `<a href="/alerts?via=page&amp;phone=${key}">${key === "iphone" ? "iPhone or iPad" : key === "android" ? "Android" : "a computer"}</a>`).join(" or ")}.</p>`;
  return `${guide(model)}${pick}${help(phone)}`;
}

/** Where a test to `place` shows up, in words. */
const whereOf = (place) =>
  place.kind === "ntfy" ? "in the ntfy app" : place.kind === "discord" ? "in your Discord channel" : `on ${inSentence(place.name)}`;
/** Where a test to `place` goes, in words. */
const targetOf = (place) =>
  place.kind === "ntfy" ? "the ntfy app" : place.kind === "discord" ? "your Discord channel" : inSentence(place.name);
const placeHref = (id) => `/alerts?place=${encodeURIComponent(id)}`;

/** What to check when a test to `place` didn't arrive. */
function fixesOf(place, alerts) {
  if (place.kind === "discord")
    return [
      "The webhook still exists: in Discord, the channel's settings, Integrations, Webhooks.",
      "You're looking at the channel the webhook posts to.",
    ];
  if (place.kind === "ntfy")
    return [
      "In ntfy, you added the topic you copied, exactly.",
      "Notifications are allowed for ntfy in your phone's settings.",
      ...(alerts.ntfy?.server ? [`ntfy uses the server ${alerts.ntfy.server}.`] : []),
    ];
  return TROUBLE[place.kind] ?? TROUBLE.other;
}

/** A test just sent to `place`: that a device is set up, or whether it arrived elsewhere; with `trouble`, what to check. The whole screen; null otherwise. */
function placeTest(model, place) {
  const { csrf, alerts, tested, trouble, keep } = model;
  const where = whereOf(place);
  if (trouble) {
    return `<div class="card panel"><strong>Nothing arrived ${esc(where)}?</strong><span class="muted">Check that:</span><ul class="fixes">${fixesOf(
      place,
      alerts,
    )
      .map((fix) => `<li>${esc(fix)}</li>`)
      .join(
        "",
      )}</ul>${form("/alerts/test", csrf, `${keep}${hidden("place", place.id)}${button("primary", "Send a test alert", "Sending…")}`)}</div>`;
  }
  if (!tested) return null;
  const nothing = `<a class="quiet gap" href="${esc(placeHref(place.id))}${model.asked ? `&amp;phone=${model.phone}` : ""}&amp;trouble">Nothing arrived</a>`;
  if (place.kind !== "ntfy" && place.kind !== "discord") {
    return `<div class="card panel"><strong>Notifications are set up on ${esc(targetOf(place))}</strong><p class="sub">A test is on its way. It can take a few seconds.</p><a class="btn" href="/">Done</a>${nothing}</div>`;
  }
  return `<div class="card panel"><strong>A test is on its way to ${esc(targetOf(place))}</strong><p class="sub">Did it arrive? It can take a few seconds.</p>${form("/alerts/confirm", csrf, `${keep}${hidden("place", place.id)}${hidden("sent", tested)}${button("primary", "Yes, I got it", "Saving…")}`)}
${nothing}</div>`;
}

/** How a place is doing, in a line. */
function placeState(place) {
  if (place.failing) return `<p class="error top-error">Alerts aren't getting through. Send a test to check.</p>`;
  if (!place.confirmed)
    return `<p class="lead">${place.on ? "Alerts go here, but no test was confirmed yet." : "Not set up yet: send a test, and once it arrives this switches on."}</p>`;
  return `<p class="lead">${place.on ? "On. Every watch's alerts come here, unless the watch chose other places." : "Switched off in Alerts. Only watches that chose it send alerts here."}</p>`;
}

/** A place's actions as rows: a test (unless the screen leads with one), `extra`, and removing it. */
function placeActions(model, place, extra = "") {
  const { csrf, keep } = model;
  const row = (action, label, cls, busy) =>
    `<li>${form(action, csrf, `${keep}${hidden("place", place.id)}${button(`r ${cls}`, label, busy)}`)}</li>`;
  const test = place.confirmed ? row("/alerts/test", "Send a test alert", "", "Sending…") : "";
  const remove = `<ul class="box acts">${row("/alerts/remove", place.kind === "ntfy" ? "Remove this topic" : place.kind === "discord" ? "Remove this webhook" : "Remove this device", "danger", "Removing…")}</ul>`;
  return `${test || extra ? `<ul class="box acts">${test}${extra}</ul>` : ""}${remove}`;
}

/** The test that finishes setting up `place`, as the screen's main button. */
const firstTest = (model, place) =>
  place.confirmed
    ? ""
    : form("/alerts/test", model.csrf, `${model.keep}${hidden("place", place.id)}${button("primary", "Send a test alert", "Sending…")}`);

/** A device's own screen; on this one, when its push service refuses, the steps again, which register it afresh. */
function deviceView(model, place) {
  const again =
    place.here && place.failing ? `<li><a class="r" href="/alerts?via=page"><span class="t">Set up again</span>${CHEVRON}</a></li>` : "";
  return `${placeState(place)}${firstTest(model, place)}<div class="later">${placeActions(model, place, again)}</div>`;
}

/** The ntfy steps: the app, the friend's topic (made here first), and a test. */
function ntfySteps(model, place) {
  const { csrf, alerts, phone, keep } = model;
  const install = block(1, "Install ntfy", phone === "other" ? `${STORES.iphone} or ${STORES.android}` : STORES[phone], []);
  const [how, then] = place
    ? topicStep(alerts, phone)
    : ["", form("/alerts/ntfy", csrf, `${keep}${button("primary", "Create my topic", "Creating…")}`)];
  const topic = block(2, place ? "Add your topic" : "Get your topic", how, [then]);
  const test = !place
    ? block(3, "Send a test alert", "Once you have your topic.", [], true)
    : place.confirmed
      ? ""
      : block(3, "Send a test alert", "", [firstTest(model, place)]);
  const phones = [
    ["iphone", "iPhone"],
    ["android", "Android"],
    ["other", "a computer"],
  ].filter(([key]) => key !== phone);
  return `${guideList([install, topic, test])}
<p class="muted phones">Another phone or a computer? Show the steps for ${phones.map(([key, label]) => `<a href="/alerts?place=ntfy&amp;phone=${key}">${label}</a>`).join(" or ")}.</p>`;
}

/** ntfy's own screen: set it up, or once a test arrived, the topic and its links. */
function ntfyView(model, place) {
  const { alerts } = model;
  if (!place || !place.confirmed)
    return `${place ? placeState(place) : `<p class="lead">Alerts on your phone, through the free ntfy app.</p>`}${ntfySteps(model, place)}${place ? `<div class="later">${placeActions(model, place)}</div>` : ""}`;
  const { ntfy } = alerts;
  // ntfy's iPhone app opens no links.
  const links = `<p class="muted">Your topic:</p>${copyable("topic", ntfy.topic, "Copy topic")}${ntfy.server ? `<p class="muted gap">On the server:</p>${copyable("server", ntfy.server, "Copy")}` : ""}${model.phone === "android" ? `<a class="outline wide" href="${esc(ntfy.app)}">Open my topic in ntfy</a>` : ""}`;
  return `${placeState(place)}${links}<details${model.asked ? " open" : ""}><summary>Set it up on another phone</summary>${ntfySteps(model, place)}</details><div class="later">${placeActions(model, place)}</div>`;
}

/** Discord's own screen: the webhook, a test, and another webhook in its place. */
function discordView(model, place) {
  const { csrf, alerts, error } = model;
  const paste = (label, cls) =>
    form(
      "/alerts/discord",
      csrf,
      `<label class="label" for="webhook">Discord webhook link</label><p class="muted">In Discord: the channel's settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.</p>
<input class="input gap" id="webhook" name="webhook" type="url" inputmode="url" autocomplete="off" placeholder="https://discord.com/api/webhooks/…" required${invalid(error, "webhook")}>${fieldError(error, "webhook")}
${button(cls, label, "Saving…")}`,
    );
  if (!place) return `<p class="lead">Alerts in a Discord channel of yours, through a webhook.</p>${paste("Use this webhook", "primary")}`;
  return `${placeState(place)}<p class="muted">Through the webhook ending in <code>${esc(alerts.masked)}</code>.</p>${firstTest(model, place)}
<details${error?.field === "webhook" ? " open" : ""}><summary>Use a different webhook</summary>${paste("Use this webhook", "outline wide")}</details><div class="later">${placeActions(model, place)}</div>`;
}

/** A place's row: its name, which opens its screen, and its switch; one not set up yet leads to setting it up. */
function placeRow(place, csrf) {
  const state = place.failing
    ? `<span class="sub warn">Alerts aren't getting through</span>`
    : !place.confirmed
      ? `<span class="sub">Not tested yet</span>`
      : place.added
        ? `<span class="sub">Added ${esc(place.added)}</span>`
        : "";
  const name = `<span class="t">${esc(place.name)}${state}</span>`;
  if (!place.on && !place.confirmed)
    return `<li><a class="r" href="${esc(placeHref(place.id))}">${name}<span class="go">Set up</span>${CHEVRON}</a></li>`;
  const toggle = form(
    "/alerts/switch",
    csrf,
    `${hidden("place", place.id)}<button class="sw" type="submit" name="on" value="${place.on ? "0" : "1"}" role="switch" aria-checked="${place.on}" aria-label="${esc(place.name)}"></button>`,
    ` class="swf"`,
  );
  // A device swiped to the left shows Remove, as a list row on an iPhone: it is set up again in a moment. A topic or webhook can't be had back, so it is removed on its own screen.
  const front = `<a class="r" href="${esc(placeHref(place.id))}">${name}</a>${toggle}`;
  if (place.kind === "ntfy" || place.kind === "discord") return `<li class="sr">${front}</li>`;
  return `<li class="sr"><div class="swipe"><div class="front">${front}</div>${form("/alerts/remove", csrf, `${hidden("place", place.id)}${button("del", "Remove", "Removing…", ` aria-label="${esc(`Remove ${place.name}`)}"`)}`, ` class="rm"`)}</div></li>`;
}

/** A way to get alerts not set up yet, as a row that sets it up. */
const setupRow = (href, label, text) =>
  `<li><a class="r" href="${esc(href)}"><span class="t">${esc(label)}<span class="sub">${esc(text)}</span></span><span class="go">Set up</span>${CHEVRON}</a></li>`;

/**
 * Alerts: this browser first, set up or the most prominent thing to do; every
 * place with its switch, the ways not set up yet, a test of what is on.
 */
function mainView(model) {
  const { csrf, alerts, pushable } = model;
  const { here } = alerts;
  const thisOne = here.name.replace(/^This /, "this ");
  // A device that stopped, with the steps that turn it on again: the one way to this device's steps on the screen.
  const again = lostBlock(model, "alerts");
  const toSteps = (html) => html.includes(`href="/alerts?via=page"`);
  let lead = "";
  if (!alerts.watching && alerts.lost.length) {
    lead = `<div class="card setup"><strong>${esc(`Notifications stopped: ${and(alerts.lost.map((entry) => entry.label))} ${alerts.lost.length === 1 ? "doesn't" : "don't"} accept them any more`)}</strong><p class="sub">Nothing is watched until you turn them on again.</p>${pushable ? `<a class="btn" href="/alerts?via=page">${alerts.lostHere ? "Turn them on again" : `Get them on ${esc(thisOne)}`}</a>` : ""}</div>`;
  } else if (!alerts.watching && alerts.places.length) {
    // One added and not tested yet: its test is what is left.
    lead = `<div class="card setup"><strong>Finish setting up notifications</strong><p class="sub">Nothing is watched until a test arrives.</p><a class="btn" href="${esc(placeHref(alerts.places[0].id))}">Finish setup</a></div>`;
  } else if (!alerts.watching) {
    lead = `<div class="card setup">${model.watching ? `<strong>One more step: turn on notifications</strong><p class="sub">Nothing is watched until you do.</p>` : `<strong>Turn on notifications</strong><p class="sub">So alerts can reach you once you watch something.</p>`}${pushable && !here.id ? `<a class="btn" href="/alerts?via=page">Get them on ${esc(thisOne)}</a>` : ""}</div>`;
  } else if (!alerts.confirmed) {
    lead = `<div class="card setup"><strong>Finish setting up notifications</strong><p class="sub">Open a place below, send a test and confirm it arrived.</p></div>`;
  } else if (!alerts.usual.length) {
    lead = offBlock(false);
  } else if (pushable && !here.id && here.asked !== "no" && !here.twin && !model.paused && !toSteps(again)) {
    lead = `<div class="card setup"><strong>Get alerts on ${esc(thisOne)}</strong><p class="sub">Right on its screen, as notifications.</p><a class="btn" href="/alerts?via=page">Turn on notifications</a></div>`;
  }
  // This browser, not one of the friend's devices yet nor its twin, keeps its place at the top when it isn't the card above.
  const own =
    pushable && !here.id && !here.twin && !toSteps(lead) && !toSteps(again)
      ? setupRow("/alerts?via=page", here.name, "Notifications on this device")
      : "";
  const kinds = new Set(alerts.places.map((place) => place.kind));
  const rows = `${own}${alerts.places.map((place) => placeRow(place, csrf)).join("")}${kinds.has("ntfy") ? "" : setupRow("/alerts?place=ntfy", "ntfy", "An app for your phone")}${kinds.has("discord") ? "" : setupRow("/alerts?place=discord", "Discord", "A channel of yours")}${pushable ? `<li><a class="r" href="/alerts?via=page&amp;where=another"><span class="t new">Add a phone or computer</span>${CHEVRON}</a></li>` : ""}`;
  const switches = alerts.places.some((place) => place.on || place.confirmed);
  const test = alerts.usual.length
    ? `<section class="gs"><ul class="box">${`<li>${form("/alerts/test", csrf, button("r", "Send a test alert", "Sending…"))}</li>`}</ul></section>`
    : "";
  const on = alerts.usual.length && alerts.confirmed;
  const pause =
    on && model.watching && !model.paused
      ? `<section class="gs"><h3>Pause alerts</h3><ul class="box">${PAUSES.map(([value, label]) => `<li>${form("/pause", csrf, button("r", label, "Saving…", ` name="for" value="${value}"`))}</li>`).join("")}</ul><p class="foot">For everything you watch. Food and Tables stay current, and what's still there when alerts resume comes in one alert.</p></section>`
      : "";
  return `${on && model.paused ? pausedBlock(model, "alerts") : ""}${again}${lead}<section class="gs"><h3>Send to</h3><ul class="box" data-off="${alerts.usual.length ? 0 : 1}">${rows}</ul>${switches ? `<p class="foot">Used for everything you watch. You can choose other places when you edit an area or restaurant.</p>` : ""}</section>${test}${pause}`;
}

/** Alerts: every place alerts can go, a place's own screen (`place`), or the steps of this device's notifications or another's (`via` "page"). */
export function renderAlerts(input) {
  const { nonce, alerts, via, place: id, asked, phone, notice, error, pushable } = input;
  const model = { ...input, keep: asked ? hidden("phone", phone) : "" };
  const top = `${toast(notice)}${topError(error)}`;
  if (!id && via !== "page") {
    return shell({
      nonce,
      title: "Alerts, SeatGoblin",
      small: "Alerts",
      grouped: true,
      body: titled(
        "Alerts",
        `<div class="alerts home">${top ? `<div class="wrap">${top}</div>` : ""}${mainView(model)}</div>${pushable ? holderOf(model) : ""}`,
      ),
      dock: dock("alerts", alerts),
      sheets: addSheet(input.counts),
      scripts: [...(pushable ? [PUSH] : []), SWITCH],
    });
  }
  const place = alerts.places.find((one) => one.id === id);
  let body, h1;
  if (via === "page") {
    const target = pageTarget(model);
    h1 = `Notifications on ${!target ? inSentence(alerts.here.name) : target === "another" ? "another device" : `your ${target === "phone" ? "phone" : DEVICES[target]}`}`;
    body = pageWay(model);
  } else {
    // A test sent or nothing arrived: the question is the whole screen until it is answered.
    const test = place && placeTest(model, place);
    h1 = place?.name ?? (id === "ntfy" ? "ntfy" : "Discord");
    body = test ?? (id === "ntfy" ? ntfyView(model, place) : id === "discord" ? discordView(model, place) : deviceView(model, place));
  }
  const scripts = [COPY, ...(input.guessed ? [IPAD] : []), ...(via === "page" && pushable ? [PUSH, GUIDE_STATE] : [])];
  // The title that stays as the page scrolls: short enough for a small screen.
  return pushed({
    nonce,
    title: h1,
    h1,
    small: via === "page" ? "Notifications" : h1,
    back: "/alerts",
    body: `<div class="alerts">${top}${body}</div>`,
    scripts,
    style: via === "page" && pushable ? GUIDE_STYLE : "",
  });
}

/**
 * Hidden shops: every one, each with a way to show it again, and with `area`
 * the shops on sale there now, to hide one without the offer sheet.
 */
export function renderHidden({ nonce, csrf, hidden: list, area, notice }) {
  const back = area?.id ?? "";
  const row = (shop, action, label) =>
    `<li class="sr"><span class="r"><span class="t">${esc(shop.name)}</span></span>${form(action, csrf, `${hidden("vendor", shop.id)}${action === "/hide" ? `${hidden("name", shop.name)}${hidden("area", back)}` : hidden("back", back)}${button("quiet", label, "Saving…")}`, ` class="swf"`)}</li>`;
  const now = area
    ? `<p class="label">On sale in ${esc(area.name)} now</p>${area.shops.length ? `<ul class="box">${area.shops.map((shop) => row(shop, "/hide", "Hide")).join("")}</ul>` : `<p class="muted">No shops have offers here right now.</p>`}`
    : "";
  const gone = list.length
    ? `<p class="label${area ? " later" : ""}">Hidden</p><ul class="box">${list.map((shop) => row(shop, "/unhide", "Show")).join("")}</ul>`
    : area
      ? ""
      : `<p class="muted">No hidden shops.</p>`;
  const h1 = area ? "Hide a shop" : "Hidden shops";
  return pushed({
    nonce,
    title: h1,
    h1,
    back: area ? `/edit?id=${encodeURIComponent(area.id)}` : "/food",
    body: `${toast(notice)}<p class="lead">A hidden shop's offers don't show in Food or send alerts, in any area.</p>${now}${gone}`,
  });
}

/** A short screen of its own: the goblin, what happened, and what to do. */
const shortPage = (nonce, title, lead, inner = "", head = "") =>
  shell({
    nonce,
    title: "SeatGoblin",
    small: title,
    head,
    manifest: null,
    body: `<div class="plain">${MARK}<h1>${esc(title)}</h1>${lead ? `<p class="sub">${esc(lead)}</p>` : ""}${inner}</div>`,
  });

/** A watch the friend opened that is no longer on their list. */
export function renderMissingWatch(nonce) {
  return shortPage(nonce, "Not on your list", "That watch was changed or stopped.", `<a class="btn" href="/">See your watches</a>`);
}

/** On to `href`: by itself when `refresh`, else when the friend presses the link. */
export function renderContinue(nonce, href, refresh = true) {
  return shortPage(
    nonce,
    "SeatGoblin",
    null,
    `<a class="btn" href="${esc(href)}">Continue</a>`,
    refresh ? `<meta http-equiv="refresh" content="0;url=${esc(href)}">` : "",
  );
}

/** An invite link opened in a browser already signed in as someone else: nothing changes unless they ask. */
export function renderSwitch({ nonce, csrf, current, next, invite }) {
  return shortPage(
    nonce,
    `This link is ${next}'s`,
    `You're signed in as ${current}.`,
    `${form("/switch", csrf, `${hidden("invite", invite)}${button("btn", `Switch to ${next}`)}`)}
<a class="quiet" href="/">Stay as ${esc(current)}</a>`,
  );
}

/** A switch to a link that stopped working: the friend stays who they are. */
export function renderDeadInvite(nonce, current) {
  return shortPage(
    nonce,
    "That invite link no longer works",
    `You're still signed in as ${current}.`,
    `<a class="btn" href="/">Back to your watches</a>`,
  );
}

/**
 * The three iPhone and iPad steps done outside the page, all on one screen,
 * since the share sheet covers it, at the friend's own sign-in link, which is
 * what the Home Screen icon opens: `manifest` names it as the app's start.
 * Opened from the icon, it moves on by itself.
 */
export function renderAppStart({ nonce, manifest: href, look }) {
  const pics = pictures("iphone", look);
  const outside = steps("iphone", look)
    .slice(0, 3)
    .map(([what, how], i) => block(i + 1, what, how, i === 0 ? [...pics[0], otherShares(look.share)] : pics[i]));
  const body = `<p class="lead">This makes SeatGoblin open like an app. It's what lets ${look.ipad ? "an iPad" : "an iPhone"} show its notifications.</p>
${DEFS}${guideList(outside)}
<p class="note">Already added? Open SeatGoblin from its icon. <a href="/alerts?via=page">Back to notifications</a></p>`;
  return pushed({
    nonce,
    title: "Add to Home Screen",
    h1: "Add SeatGoblin to your Home Screen",
    back: "/alerts?via=page",
    body,
    manifest: href,
    scripts: [FROM_ICON],
    style: GUIDE_STYLE,
  });
}

/** A page opened with no sign-in, as from a Home Screen icon added from it: what to do instead. */
export function renderSignedOut(nonce) {
  return shortPage(
    nonce,
    "Open your invite link",
    "This browser isn't signed in.",
    `<p>Open the invite link you were sent to get to your page.</p>
<p class="muted gap">Opened this from a SeatGoblin icon on your Home Screen? That icon can't sign you in. Delete it (press and hold it, then Remove App), open your invite link in Safari, and add SeatGoblin again from Alerts.</p>`,
  );
}

/** The Home Screen icon of an invite link that was replaced or revoked. */
export function renderDeadIcon(nonce) {
  return shortPage(
    nonce,
    "This icon no longer works",
    "Its invite link was replaced.",
    `<p>Delete this icon: press and hold it, then Remove App.</p>
<p class="muted gap">Then open your new invite link in Safari and add SeatGoblin again from Alerts. If you have no new link, ask for one.</p>`,
  );
}

/** A friend whose watch list the server can't read: only whoever runs it can fix that. */
export function renderBrokenList(nonce) {
  return shortPage(
    nonce,
    "Your list can't be read",
    "Something is wrong with it on the server.",
    `<p>Ask whoever runs this SeatGoblin to fix it. Until then nothing is watched and no alerts come.</p>`,
  );
}

/** Any address that names nothing here: an unknown path, or an invite link that is unknown or no longer works, alike. */
export function renderNotFound(nonce) {
  return shortPage(nonce, "This link doesn't work", "Check that you have all of it. If it's your invite link, ask for a new one.");
}

/** Whatever failed on the server, said without it: no name, file or reason. Rendered once, before serving. */
export function renderFailed(nonce) {
  return shortPage(nonce, "Something went wrong", "Try again in a minute. If it keeps happening, tell whoever runs this SeatGoblin.");
}

/** For a browser whose sign-in was replaced or revoked. */
export function renderGone(nonce) {
  return shortPage(
    nonce,
    "Open your invite link again",
    "This browser's sign-in no longer works. If the link doesn't work either, ask for a new one.",
  );
}
