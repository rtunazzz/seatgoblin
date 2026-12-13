// Probe a shop's common storefront over HTTP: timetable, courses, required
// questions, and the script bundle names. Useful for a new shop or after a
// TableCheck change. No browser required.
import path from "node:path";
import fs from "node:fs";
import { cliArgs, loadConfigOrExit, pickShop } from "../src/cli.mjs";
import { USER_AGENT, XHR_ACCEPT } from "../src/http.mjs";
import { reserveUrl, menuItemsUrl, timetableUrl, openSlots } from "../src/tablecheck-client.mjs";
import { fetchHubAvailability } from "../src/tablecheck-hub.mjs";
import { parseMenuItems, parseQuestions } from "../src/tablecheck-forms.mjs";
import { fmtClock, isCalendarDate, localParts } from "../src/time.mjs";
import { expandTargets } from "../src/targets.mjs";
import { DISCOVER } from "../src/commands.mjs";

const USAGE = `
usage: ${DISCOVER} [--config config.json] [--shop <slug>] [--date YYYY-MM-DD] [--party N]

Probes a configured TableCheck shop over HTTP: open times with their epochs,
courses, and required checkout questions. Saves the raw report to data/.

  --config <file>  config JSON (default: config.json)
  --shop <slug>    configured TableCheck shop id (default: the first one)
  --date <date>    date to probe (default: the shop's first watched date)
  --party <n>      party size (default: the shop's first)
  -h, --help       show this help`;

const args = cliArgs({
  config: { type: "string", default: "config.json" },
  shop: { type: "string" },
  date: { type: "string" },
  party: { type: "string" },
}, USAGE);
const cfg = loadConfigOrExit(args.config);
const shop = pickShop(cfg, args.shop, "tablecheck");

const today = localParts(Date.now(), shop.timezone).date;
// The first date the shop is watching today, for a config of ranges or rolling
// windows too. A range that has passed keeps its own first day, as a probe of
// a finished watch still names a date.
const date = args.date ?? expandTargets(shop.targets, today)[0]?.date ?? shop.targets[0].from ?? shop.targets[0].date;
const partySize = Number(args.party ?? shop.partySize);
if (!isCalendarDate(date)) {
  console.error("Error: --date must be a real date, YYYY-MM-DD");
  process.exit(1);
}
if (!Number.isInteger(partySize) || partySize < 1) {
  console.error("Error: --party must be a positive integer");
  process.exit(1);
}

async function get(url, accept) {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: accept, "X-Requested-With": "XMLHttpRequest" },
    signal: AbortSignal.timeout(30000),
  });
  return { status: res.status, contentType: res.headers.get("content-type") || "", text: await res.text(), url };
}

const reserve = await get(reserveUrl(shop.shop, shop.locale), "text/html");
const [timetable, menuItems] = await Promise.all([
  get(timetableUrl(shop.shop, shop.locale, date, partySize), XHR_ACCEPT),
  get(menuItemsUrl(shop.shop, shop.locale, date, partySize), XHR_ACCEPT),
]);

const report = {
  shop: shop.shop,
  locale: shop.locale,
  date,
  partySize,
  reserve: {
    status: reserve.status,
    commonForm: /id="new_reservation"/.test(reserve.text),
    menuItems: parseMenuItems(reserve.text),
    questions: parseQuestions(reserve.text),
    scripts: [...reserve.text.matchAll(/<script[^>]+src="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((src) => /application|availability|reservation/i.test(src)),
  },
  timetable: { status: timetable.status, contentType: timetable.contentType, raw: timetable.text },
  menuItems: { status: menuItems.status, contentType: menuItems.contentType, raw: menuItems.text },
};

let slots = [];
let hubSlots = [];
let legacyDisabled = false;
try {
  const body = JSON.parse(timetable.text);
  slots = openSlots(body.data?.slots || {}, date);
  report.timetable.queriedDate = body.queried_date || null;
  legacyDisabled = timetable.status >= 200 && timetable.status < 300 && body?.status === "disabled";
} catch (err) {
  // The raw body and content type are in the report; an unreadable one is not zero slots.
  report.timetable.error = err.message;
}
if (legacyDisabled) {
  const target = shop.targets.find((t) => t.date === date) || { date };
  try {
    const hub = await fetchHubAvailability({ ...shop, partySize }, target);
    report.hub = {
      inspected: true,
      detected: hub.source === "v2",
      status: hub.status,
      coverage: hub.coverage || null,
      coverageDetail: hub.coverageDetail || null,
      diagnostics: hub.diagnostics || [],
      reservationUrl: hub.url || null,
      slots: hub.slots,
    };
    hubSlots = hub.slots;
  } catch (err) {
    report.hub = {
      inspected: true,
      detected: err.hubDetected === true,
      status: "error",
      error: { message: err.message, retryAfterMs: err.retryAfterMs || null },
      evidence: err.evidence || null,
      reservationUrl: null,
      slots: [],
    };
  }
}

let courses = [];
try {
  courses = JSON.parse(menuItems.text).menu_items || [];
} catch (err) {
  report.menuItems.error = err.message;
}

console.log(`shop      ${shop.shop} (${shop.locale})`);
console.log(`date      ${date}, party ${partySize}`);
console.log(`reserve   HTTP ${reserve.status}  common form: ${report.reserve.commonForm ? "yes" : "no"}`);
console.log(`timetable HTTP ${timetable.status} ${timetable.contentType}  slots: ${report.timetable.error ? `unreadable (${report.timetable.error})` : slots.length}`);
for (const slot of slots.slice(0, 8)) console.log(`  ${fmtClock(slot.seconds)}  epoch ${slot.epoch}`);
if (slots.length > 8) console.log(`  ... ${slots.length - 8} more`);
if (report.hub) {
  console.log(`v2 hub     ${report.hub.status === "error" ? `error: ${report.hub.error.message}` : report.hub.detected ? `detected, normalized slots: ${hubSlots.length}` : "not detected"}`);
  if (report.hub.error?.retryAfterMs) console.log(`  retry after ${report.hub.error.retryAfterMs}ms`);
  if (report.hub.coverage) console.log(`  coverage ${report.hub.coverage}: ${report.hub.coverageDetail || report.hub.diagnostics.join("; ")}`);
  if (report.hub.reservationUrl) console.log(`  reserve ${report.hub.reservationUrl}`);
  for (const slot of hubSlots.slice(0, 8)) console.log(`  ${fmtClock(slot.seconds)}  epoch ${slot.epoch}`);
  if (hubSlots.length > 8) console.log(`  ... ${hubSlots.length - 8} more`);
}
console.log(`courses   ${report.menuItems.error ? `unreadable (${report.menuItems.error})` : courses.length}`);
for (const course of courses) {
  const first = course.online_time_steps?.[0];
  const last = course.online_time_steps?.at(-1);
  console.log(
    `  ${course.id}  steps ${course.online_time_steps?.length || 0}  ${
      first ? `${fmtClock(first[1])}–${fmtClock(last[1])}` : "no online times"
    }`,
  );
}
console.log(`questions ${report.reserve.questions.length} (${report.reserve.questions.filter((q) => q.required).length} required)`);

fs.mkdirSync(path.join(cfg.dir, "data"), { recursive: true });
const out = path.join(cfg.dir, "data", `discover-${shop.shop}-${date}.json`);
fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
console.log(`saved ${out}`);