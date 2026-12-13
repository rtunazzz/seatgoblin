// Probe a shop's common storefront over HTTP: timetable, courses, required
// questions, and the script bundle names. Useful for a new shop or after a
// TableCheck change. No browser required.
import path from "node:path";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig, validateConfig } from "../src/config.mjs";
import { USER_AGENT, XHR_ACCEPT } from "../src/http.mjs";
import { reserveUrl, menuItemsUrl, timetableUrl, openSlots } from "../src/tablecheck-client.mjs";
import { fetchHubAvailability } from "../src/tablecheck-hub.mjs";
import { parseMenuItems, parseQuestions } from "../src/tablecheck-forms.mjs";
import { fmtClock, isCalendarDate, localParts } from "../src/time.mjs";
import { expandTargets } from "../src/targets.mjs";
import { DISCOVER } from "../src/commands.mjs";
import { PROVIDERS, detectProvider } from "../src/providers.mjs";
import { EXIT, OperationError, failure, invalid, providerError, success } from "../src/operations-contract.mjs";

const USAGE = `
usage: ${DISCOVER} [--config config.json] [--shop <slug>] [--provider tablecheck] [--date YYYY-MM-DD] [--party N] [--save] [--json]
       ${DISCOVER} --url <tablecheck-shop-url> --date YYYY-MM-DD --party N [--timezone <iana>] [--save] [--json]

Probes a TableCheck shop over HTTP: open times with their epochs, courses, and
required checkout questions. URL mode needs no config and writes nothing unless
--save is given. Configured discovery keeps saving its report to data/.

  --url <url>        TableCheck shop URL; cannot be combined with config selection
  --config <file>    config JSON (default: config.json)
  --shop <slug>      configured TableCheck shop id (default: the first one)
  --provider <name>  configured provider (tablecheck only)
  --date <date>      date to probe (default: the configured shop's first watched date)
  --party <n>        party size (default: the configured shop's first)
  --timezone <iana>  URL mode: require this zone; default: the v2 shop's metadata
  --save             in URL mode, save the raw report to ./data/
  --json             print one versioned JSON result or error, using ops exit codes
  -h, --help         show this help`;

function parse(argv) {
  try {
    return parseArgs({
      args: argv,
      strict: true,
      options: {
        url: { type: "string" },
        config: { type: "string" },
        shop: { type: "string" },
        provider: { type: "string" },
        date: { type: "string" },
        party: { type: "string" },
        timezone: { type: "string" },
        save: { type: "boolean" },
        json: { type: "boolean" },
      },
    }).values;
  } catch (err) {
    throw invalid(err.message);
  }
}

function validDate(value) {
  if (!isCalendarDate(value)) throw invalid("--date must be a real date, YYYY-MM-DD");
  return value;
}

function validParty(value) {
  const partySize = Number(value);
  if (!Number.isInteger(partySize) || partySize < 1) throw invalid("--party must be a positive integer");
  return partySize;
}

function configuredShop(cfg, id) {
  const shops = cfg.shops.filter((shop) => shop.provider === "tablecheck" && (id === undefined || shop.shop === id));
  if (!shops.length) {
    throw invalid(`unknown shop "${id ?? ""}" on tablecheck (configured: ${cfg.shops.map((shop) => `${shop.provider}:${shop.shop}`).join(", ")})`);
  }
  return shops[0];
}

function resolve(args) {
  if (args.url !== undefined && args.shop !== undefined) throw invalid("--url cannot be combined with --shop");
  if (args.url !== undefined && args.config !== undefined) throw invalid("--url cannot be combined with --config; URL discovery reads no config");
  if (args.provider !== undefined && args.provider !== "tablecheck") {
    throw invalid(args.url !== undefined ? "--provider conflicts with --url: discover supports tablecheck URLs only" : "--provider must be tablecheck for discover");
  }
  if (args.date !== undefined) validDate(args.date);
  if (args.party !== undefined) validParty(args.party);
  if (args.timezone !== undefined && args.url === undefined) throw invalid("--timezone is only used with --url");
  if (args.timezone === "") throw invalid("--timezone must not be blank");

  if (args.url !== undefined) {
    if (args.date === undefined) throw invalid("--date is required with --url");
    if (args.party === undefined) throw invalid("--party is required with --url");
    let url;
    try {
      url = new URL(args.url);
    } catch {
      throw invalid("--url must be an absolute http(s) TableCheck shop URL");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw invalid("--url must be an absolute http(s) TableCheck shop URL without credentials");
    }
    const provider = detectProvider(url.href);
    if (provider !== "tablecheck") {
      throw invalid(provider ? `--url is a ${provider} URL; discover supports TableCheck only` : `URL host "${url.hostname}" is not a known provider`);
    }

    let identity;
    try {
      identity = PROVIDERS.tablecheck.parseShop({ shop: url.href });
    } catch {
      throw invalid("--url is not a valid TableCheck shop URL");
    }
    try {
      const cfg = validateConfig({
        timezone: args.timezone,
        shops: [{ ...identity, partySize: Number(args.party), targets: [{ date: args.date }] }],
      }, process.cwd());
      const shop = cfg.shops[0];
      // The validator's display/default zone is not an explicit constraint.
      // Without --timezone the hub must use the venue's own metadata instead.
      if (args.timezone === undefined) shop.timezone = null;
      return { cfg, shop, date: args.date, partySize: Number(args.party), save: args.save === true };
    } catch (err) {
      throw invalid(err.message);
    }
  }

  let cfg;
  try {
    cfg = loadConfig(args.config ?? "config.json");
  } catch (err) {
    throw invalid(err.message);
  }
  const shop = configuredShop(cfg, args.shop);
  const today = localParts(Date.now(), shop.timezone).date;
  // A range that has passed keeps its own first day, as a probe of a finished
  // watch still names a date.
  const date = validDate(args.date ?? expandTargets(shop.targets, today)[0]?.date ?? shop.targets[0].from ?? shop.targets[0].date);
  const partySize = validParty(args.party ?? shop.partySize);
  // Configured discovery has always saved its report; URL discovery is opt-in.
  return { cfg, shop, date, partySize, save: true };
}

async function get(url, accept) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: accept, "X-Requested-With": "XMLHttpRequest" },
      signal: AbortSignal.timeout(30000),
    });
    return { status: res.status, contentType: res.headers.get("content-type") || "", text: await res.text(), url };
  } catch (err) {
    throw providerError(err);
  }
}

async function probe(shop, date, partySize) {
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
    slots: [],
    courses: [],
  };

  let hubSlots = [];
  let legacyDisabled = false;
  try {
    const body = JSON.parse(timetable.text);
    report.slots = openSlots(body.data?.slots || {}, date);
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
        timeZone: hub.timeZone || null,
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

  try {
    report.courses = JSON.parse(menuItems.text).menu_items || [];
  } catch (err) {
    report.menuItems.error = err.message;
  }
  return { report, hubSlots };
}

function printHuman(report, hubSlots) {
  console.log(`shop      ${report.shop} (${report.locale})`);
  console.log(`date      ${report.date}, party ${report.partySize}`);
  console.log(`reserve   HTTP ${report.reserve.status}  common form: ${report.reserve.commonForm ? "yes" : "no"}`);
  console.log(`timetable HTTP ${report.timetable.status} ${report.timetable.contentType}  slots: ${report.timetable.error ? `unreadable (${report.timetable.error})` : report.slots.length}`);
  for (const slot of report.slots.slice(0, 8)) console.log(`  ${fmtClock(slot.seconds)}  epoch ${slot.epoch}`);
  if (report.slots.length > 8) console.log(`  ... ${report.slots.length - 8} more`);
  if (report.hub) {
    console.log(`v2 hub     ${report.hub.status === "error" ? `error: ${report.hub.error.message}` : report.hub.detected ? `detected, normalized slots: ${hubSlots.length}` : "not detected"}`);
    if (report.hub.error?.retryAfterMs) console.log(`  retry after ${report.hub.error.retryAfterMs}ms`);
    if (report.hub.coverage) console.log(`  coverage ${report.hub.coverage}: ${report.hub.coverageDetail || report.hub.diagnostics.join("; ")}`);
    if (report.hub.reservationUrl) console.log(`  reserve ${report.hub.reservationUrl}`);
    for (const slot of hubSlots.slice(0, 8)) console.log(`  ${fmtClock(slot.seconds)}  epoch ${slot.epoch}`);
    if (hubSlots.length > 8) console.log(`  ... ${hubSlots.length - 8} more`);
  }
  console.log(`courses   ${report.menuItems.error ? `unreadable (${report.menuItems.error})` : report.courses.length}`);
  for (const course of report.courses) {
    const first = course.online_time_steps?.[0];
    const last = course.online_time_steps?.at(-1);
    console.log(
      `  ${course.id}  steps ${course.online_time_steps?.length || 0}  ${
        first ? `${fmtClock(first[1])}–${fmtClock(last[1])}` : "no online times"
      }`,
    );
  }
  console.log(`questions ${report.reserve.questions.length} (${report.reserve.questions.filter((q) => q.required).length} required)`);
}

const argv = process.argv.slice(2);
if (argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(`${USAGE.trim()}\n`);
  process.exit(0);
}

const json = argv.includes("--json");
try {
  const args = parse(argv);
  const { cfg, shop, date, partySize, save } = resolve(args);
  const { report, hubSlots } = await probe(shop, date, partySize);
  let saved;
  if (save) {
    fs.mkdirSync(path.join(cfg.dir, "data"), { recursive: true });
    saved = path.join(cfg.dir, "data", `discover-${shop.shop}-${date}.json`);
    fs.writeFileSync(saved, JSON.stringify(report, null, 2) + "\n");
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify(success("discover", { ...report, ...(saved && { saved }) }))}\n`);
  } else {
    printHuman(report, hubSlots);
    if (saved) console.log(`saved ${saved}`);
  }
} catch (err) {
  if (json) {
    process.stdout.write(`${JSON.stringify(failure("discover", err))}\n`);
    process.exitCode = err instanceof OperationError ? err.exit : EXIT.INTERNAL;
    if (!(err instanceof OperationError)) process.stderr.write("internal error\n");
  } else {
    console.error(`Error: ${err instanceof OperationError ? err.message : "internal error"}`);
    process.exitCode = 1;
    if (!(err instanceof OperationError)) process.stderr.write("internal error\n");
  }
}
