// Capture the timetable XHR from a real browser. Useful for a new shop or when
// TableCheck changes its storefront. Requires Playwright.
import path from "node:path";
import fs from "node:fs";
import { loadConfig } from "../src/config.mjs";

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

const { chromium } = await import("playwright");
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();

const captured = [];
page.on("request", (req) => {
  if (req.url().includes("/available/timetable")) {
    captured.push({ method: req.method(), url: req.url() });
    console.log("XHR", req.method(), req.url());
  }
});

const url = `https://www.tablecheck.com/${shop.locale}/shops/${shop.shop}/reserve`;
await page.goto(url, { waitUntil: "networkidle", timeout: 60000 });

await page.evaluate(({ date, partySize }) => {
  const start = document.querySelector("#reservation_start_date");
  start.removeAttribute("readonly");
  start.value = date;
  start.dispatchEvent(new Event("change", { bubbles: true }));
  const people = document.querySelector("#reservation_num_people_adult");
  if (people) {
    people.value = String(partySize);
    people.dispatchEvent(new Event("change", { bubbles: true }));
  }
}, { date, partySize });

await page.waitForFunction(
  () => document.querySelectorAll('#reservation_start_at_epoch option[value]:not([value=""])').length > 0,
  null,
  { timeout: 15000 },
).catch(() => {});

const result = await page.evaluate(async ({ shop, locale, date, partySize }) => {
  const qs = new URLSearchParams({
    "reservation[start_date]": date,
    "reservation[num_people_adult]": String(partySize),
  });
  const res = await fetch(`/${locale}/shops/${shop}/available/timetable?${qs}`, {
    headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
  });
  return { status: res.status, body: await res.json() };
}, { shop: shop.shop, locale: shop.locale, date, partySize });

fs.mkdirSync(path.join(cfg.dir, "data"), { recursive: true });
const out = path.join(cfg.dir, "data", `discover-${shop.shop}-${date}.json`);
fs.writeFileSync(out, JSON.stringify({ captured, result }, null, 2) + "\n");
console.log(`saved ${out}`);

await browser.close();
