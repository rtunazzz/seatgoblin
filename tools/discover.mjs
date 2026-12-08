// Probe a shop's common storefront over HTTP: timetable, courses, required
// questions, and the script bundle names. Useful for a new shop or after a
// TableCheck change. No browser required.
import path from "node:path";
import fs from "node:fs";
import { loadConfig } from "../src/config.mjs";
import { shopUrl, timetableUrl, openSlots, USER_AGENT } from "../src/tablecheck.mjs";
import { parseMenuItems, parseQuestions } from "../src/checkout.mjs";
import { fmtClock } from "../src/time.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

let cfg;
try {
  cfg = loadConfig(arg("config", path.resolve("config.json")));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
const shopSlug = arg("shop") || cfg.shops[0].shop;
const shop = cfg.shops.find((s) => s.shop === shopSlug);
if (!shop) {
  console.error(`unknown shop "${shopSlug}" (configured: ${cfg.shops.map((s) => s.shop).join(", ")})`);
  process.exit(1);
}

const date = arg("date", shop.targets[0]?.date);
const partySize = Number(arg("party", shop.partySize));
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) {
  console.error("Error: --date must be YYYY-MM-DD");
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

const reserve = await get(shopUrl(shop.shop, shop.locale), "text/html");
const menuItemsUrl = `https://www.tablecheck.com/${shop.locale}/shops/${shop.shop}/menu_items?${new URLSearchParams({
  num_people: String(partySize),
  date,
  duration: "",
  service_category_id: "",
})}`;
const [timetable, menuItems] = await Promise.all([
  get(timetableUrl(shop.shop, shop.locale, date, partySize), "application/json, text/javascript, */*; q=0.01"),
  get(menuItemsUrl, "application/json, text/javascript, */*; q=0.01"),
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
    questions: parseQuestions(reserve.text).map(({ index, qid, menuId, required, kind }) => ({
      index,
      qid,
      menuId,
      required,
      kind,
    })),
    scripts: [...reserve.text.matchAll(/<script[^>]+src="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((src) => /application|availability|reservation/i.test(src)),
  },
  timetable: { status: timetable.status, contentType: timetable.contentType, raw: timetable.text },
  menuItems: { status: menuItems.status, contentType: menuItems.contentType, raw: menuItems.text },
};

let slots = [];
try {
  const body = JSON.parse(timetable.text);
  slots = openSlots(body.data?.slots || {}, date);
  report.timetable.queriedDate = body.queried_date || null;
} catch {
  // The caller sees the raw body and content type.
}

let courses = [];
try {
  courses = JSON.parse(menuItems.text).menu_items || [];
} catch {
  // Same as above.
}

console.log(`shop      ${shop.shop} (${shop.locale})`);
console.log(`date      ${date}, party ${partySize}`);
console.log(`reserve   HTTP ${reserve.status}  common form: ${report.reserve.commonForm ? "yes" : "no"}`);
console.log(`timetable HTTP ${timetable.status} ${timetable.contentType}  slots: ${slots.length}`);
for (const slot of slots.slice(0, 8)) console.log(`  ${fmtClock(slot.seconds)}  epoch ${slot.epoch}`);
if (slots.length > 8) console.log(`  ... ${slots.length - 8} more`);
console.log(`courses   ${courses.length}`);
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