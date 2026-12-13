// One-shot checkout for a single slot. TableCheck keeps its HTTP hold/pay flow
// (plus a visible browser only for 3-D Secure); other providers answer through
// the `booking` hooks their provider module exports. One attempt per process.
import path from "node:path";
import { cliArgs, loadConfigOrExit, pickShop } from "./cli.mjs";
import { openCheckoutClaim } from "./claims.mjs";
import { createLogger } from "./log.mjs";
import { sendEmbeds, notificationsConfigured, COLORS } from "./notify.mjs";
import { USER_AGENT } from "./http.mjs";
import { createHold, expireHold, payHold, paymentOutcome } from "./checkout.mjs";
import { PROVIDERS } from "./providers.mjs";
import { bookingButton, bookingEmbed, errorText, noticeEmbed } from "./embeds.mjs";
import { shopImage } from "./shopimage.mjs";
import { fmtClock, localParts } from "./time.mjs";
import { BOOK, DISCOVER, LOGIN } from "./commands.mjs";

const USAGE = `
usage: ${BOOK} --shop <id> --date YYYY-MM-DD --epoch <unix> [options]

One checkout attempt for one slot. The watcher runs this itself when booking
is enabled; run it by hand to rehearse a checkout.

  --config <file>   config JSON (default: config.json)
  --shop <id>       configured shop id (default: the first shop)
  --provider <name> the shop's provider (needed when two providers share the id)
  --date <date>     slot date, YYYY-MM-DD
  --epoch <unix>    slot start, Unix seconds (${DISCOVER} prints them)
  --party <n>       party size (default: the shop's first)
  --mode <mode>     instant or waitlist (Pocket Concierge; waitlist is refused)
  --course <id>     TableCheck menu item id (default: booking.courseId)
  --pay             pay / confirm; otherwise hold only
  --mock            TableCheck only: test card and customer, payment fails, nothing charged
  --no-notify       do not post to any notification target
  -h, --help        show this help

Exit codes: 0 booked or hold made, 2 not confirmed, 3 sign-in needed,
4 failed without payment, 1 anything else (the outcome may be unknown).`;

const args = cliArgs({
  config: { type: "string", default: "config.json" },
  shop: { type: "string" },
  provider: { type: "string" },
  date: { type: "string" },
  epoch: { type: "string" },
  party: { type: "string" },
  mode: { type: "string" },
  course: { type: "string" },
  pay: { type: "boolean", default: false },
  mock: { type: "boolean", default: false },
  "no-notify": { type: "boolean", default: false },
}, USAGE);

const cfg = loadConfigOrExit(args.config);
const log = createLogger(path.join(cfg.dir, "booking.log"));
const webhook = process.env[cfg.notify.discordWebhookEnv] || "";

const shop = pickShop(cfg, args.shop, args.provider);
shop.partySize = Number(args.party) || shop.partySize;

const api = PROVIDERS[shop.provider];
const date = args.date;
const epoch = Number(args.epoch);
const mode = args.mode || null;
const courseId = args.course || shop.booking.courseId || process.env.COURSE_ID || null;
// The watcher passes --pay when booking.pay or AUTO_PAY allows it; a manual run must say so itself.
const pay = args.pay;
const mock = args.mock || process.env.MOCK_CARD === "1";
const noNotify = args["no-notify"] || process.env.NO_NOTIFY === "1";
const configured = !noNotify && notificationsConfigured(webhook);

const slot = {
  date,
  epoch,
  time: Number.isFinite(epoch) ? fmtClock(localParts(epoch * 1000, shop.timezone).seconds) : null,
  mode,
  course: courseId,
};

const customer = mock
  ? { first: "Test", last: "Watcher", phone: "+819012345678", email: "tc-watch-test@mailinator.com" }
  : {
      first: process.env.CUSTOMER_FIRST,
      last: process.env.CUSTOMER_LAST,
      phone: process.env.CUSTOMER_PHONE,
      email: process.env.CUSTOMER_EMAIL,
    };

const card = mock
  ? { number: "4111111111111111", month: "12", year: "2030", cvc: "123", name: "MOCK CARD" }
  : {
      number: process.env.CARD_NUMBER,
      month: process.env.CARD_EXP_MONTH,
      year: process.env.CARD_EXP_YEAR,
      cvc: process.env.CARD_CVC,
      name: process.env.CARD_NAME,
    };

async function notifyBooked({ summary = {}, result = {} } = {}) {
  if (!configured) return;
  try {
    const image = await shopImage(shop);
    const payload = bookingEmbed({ shop, slot, summary, result, image });
    await sendEmbeds(webhook, [payload], { buttons: [bookingButton(payload.url)] });
  } catch (err) {
    log.error("booked-notify-failed", { error: String(err) });
  }
}

// Every checkout notice names the shop and seating it is about.
async function notify(title, description, color) {
  if (!configured) return;
  const payload = noticeEmbed({ shop, date, time: slot.time, party: shop.partySize, epoch, title, description, color });
  await sendEmbeds(webhook, [payload]).catch((err) => log.error("notify-failed", { error: String(err) }));
}

const loginCommand = () => `\`${LOGIN} --provider ${shop.provider} --config ${path.resolve(args.config)}\``;

// What every browser failure says, whether it is a launch, a navigation or a
// read that failed.
const BROWSER_FAILED = "the browser could not open or read the challenge page";

async function complete3ds(hold, target, { timeoutMs = 10 * 60 * 1000 } = {}) {
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    return { status: "3ds", reason: "playwright is not installed" };
  }

  let browser;
  try {
    browser = await chromium.launch({ headless: false });
    const context = await browser.newContext({ userAgent: USER_AGENT });
    const cookies = hold.session.jar.playwrightCookies();
    if (cookies.length) await context.addCookies(cookies);
    const page = await context.newPage();
    if (target.html) {
      await page.setContent(target.html, { waitUntil: "domcontentloaded", timeout: 60000 });
    } else {
      await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 60000 });
    }

    await notify(
      "3-D Secure needed",
      "**Complete the card challenge in the browser window now** (10 minutes). The booking is confirmed here once TableCheck shows the reservation.",
      COLORS.action,
    );

    // Give the issuer page time to run its device check before reading the DOM.
    await new Promise((resolve) => setTimeout(resolve, 5000));

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (page.isClosed()) return { status: "failed", reason: "browser closed" };
      const current = page.url();
      if (!current.includes("tablecheck.com")) continue;
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      // The outcome's own URL is the session page the browser sits on: the
      // caller logs and posts the status and reason only, so it is left here.
      const { url: _page, ...outcome } = paymentOutcome({ url: current, text });
      if (outcome.status === "failed" && outcome.definite) {
        return { ...outcome, reason: "payment failed after 3-D Secure" };
      }
      if (outcome.status === "booked") return outcome;
      // Negative or contradictory text can be an intermediate page. Keep
      // polling unless the gateway gives explicit, known-unpaid evidence.
    }
    return { status: "3ds-timeout" };
  } catch {
    // A Playwright error names the page it could not open or read: here that
    // is the issuer's challenge URL, which is bound to this payment.
    return { status: "3ds", reason: BROWSER_FAILED };
  } finally {
    await browser?.close().catch(() => {});
  }
}

// Missing checkout details are known before any request: a definite, unpaid exit.
function requireEnv(label, prefix, values, keys) {
  const missing = keys.filter((k) => !values[k]);
  if (!missing.length) return;
  console.error(`missing ${label} env: ${missing.map((k) => `${prefix}_${k.toUpperCase()}`).join(", ")}`);
  process.exit(4);
}

async function runTableCheck() {
  if (pay && !mock) {
    requireEnv("customer", "CUSTOMER", customer, ["first", "last", "phone", "email"]);
    requireEnv("card", "CARD", card, ["number", "month", "year", "cvc"]);
  }

  log.info("start", {
    shop: shop.shop,
    provider: shop.provider,
    date,
    epoch,
    partySize: shop.partySize,
    course: courseId || "auto",
    pay,
    mock,
    card: card.number ? `****${card.number.slice(-4)}` : null,
  });

  let hold;
  try {
    hold = await createHold({
      shop: shop.shop,
      locale: shop.locale,
      date,
      epoch,
      partySize: shop.partySize,
      customer,
      courseId,
    });
  } catch (err) {
    if (err.code === "SLOT_GONE") {
      log.info("slot-gone", { date, epoch });
      await notify("Slot already gone", "Someone else took it before the hold. Nothing was charged.", COLORS.warn);
      process.exit(4);
    }
    log.error("create-failed", { error: String(err) });
    await notify("Checkout failed", errorText(err), COLORS.error);
    process.exit(1);
  }

  log.info("hold-created", {});

  if (!pay) {
    await notify(
      "Hold made, not paid",
      "A hold exists for about 5 minutes, but its review page only opens in this session. Pass --pay to complete a checkout.",
      COLORS.warn,
    );
    return;
  }

  let result;
  try {
    result = await payHold(hold, {
      card,
      country: process.env.CARD_COUNTRY || shop.booking.country,
      postalCode: process.env.CARD_POSTAL_CODE || shop.booking.postalCode,
    });
  } catch (err) {
    log.error("payment-failed", { error: String(err) });
    await expireHold(hold);
    await notify("Payment failed", errorText(err), COLORS.error);
    // Card validation throws before gateway/token/payment dispatch, so it is
    // known-unpaid. Other payHold failures may follow a mutating request.
    process.exit(err.code === "CARD_VALIDATION" ? 4 : 1);
  }

  let via;
  if (result.status === "3ds") {
    // The URL is the issuer's challenge page, bound to this payment: say why,
    // never where.
    log.info("3ds-required", { reason: result.reason || null });
    via = "3ds-browser";
    result = await complete3ds(hold, result);
  }

  if (result.status === "booked") {
    // The outcome URL is the session-bound completion page: it is neither
    // logged nor posted.
    log.info("booked", { ...(via && { via }) });
    await notifyBooked({
      summary: { date, time: slot.time, party: shop.partySize, course: courseId || null },
      result,
    });
    process.exit(0);
  }

  if (via) {
    log.info("3ds-incomplete", { status: result.status, reason: result.reason || null });
    await expireHold(hold);
    await notify(
      "3-D Secure not completed",
      `${result.reason || "The challenge was not completed in the browser."} The hold was released.`,
      COLORS.warn,
    );
    process.exit(result.definite ? 4 : 2);
  }

  // The outcome URL is the session-bound review or complete page, so it is
  // neither logged nor posted: it is spent once the hold is released.
  log.info("payment-failed", { status: result.status, reason: result.reason || null });
  await expireHold(hold);
  await notify(
    "Payment failed",
    `${result.reason || "The gateway did not confirm the booking."}`,
    COLORS.error,
  );
  process.exit(result.definite ? 4 : 1);
}

async function runProvider() {
  const booking = api.booking;
  const session = booking.needsSession ? booking.loadSession(cfg.dir) : null;
  if (booking.needsSession && !session) {
    const message = `${api.label} has no saved session, so nothing was booked. Sign in:\n${loginCommand()}`;
    log.error("auth-missing", { provider: shop.provider });
    await notify("Sign-in needed", message, COLORS.action);
    console.error(`Error: ${message.replaceAll("`", "")}`);
    process.exit(3);
  }

  log.info("start", {
    shop: shop.shop,
    provider: shop.provider,
    date,
    epoch,
    mode,
    partySize: shop.partySize,
    pay,
    mock,
  });

  let prepared;
  try {
    prepared = await booking.prepare(shop, slot, { session, dir: cfg.dir, mock, customer });
  } catch (err) {
    log.error("prepare-failed", { error: String(err), code: err.code || null });
    if (err.auth) {
      await notify("Sign-in expired", `${api.label} rejected the saved session, so nothing was booked. Sign in again:\n${loginCommand()}`, COLORS.action);
      process.exit(3);
    }
    if (err.code === "WAITLIST") {
      await notify("Waitlist seat skipped", `${errorText(err)} Join the waitlist on the site if you want it.`, COLORS.warn);
    } else {
      await notify("Checkout failed", `${errorText(err)}\nNothing was booked or charged.`, COLORS.error);
    }
    // Provider prepare is read-only, so every non-auth failure is definite.
    process.exit(4);
  }

  const summary = prepared.summary || {};
  const detail = [
    summary.course ? `Course: ${summary.course}` : null,
    summary.price != null ? `Price: ${summary.price}` : null,
    summary.card ? `Card: ${summary.card}` : null,
    summary.cancelPolicy ? `Cancellation: ${summary.cancelPolicy}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  log.info("prepared", { shop: shop.shop, provider: shop.provider, summary });

  if (!pay) {
    await notify("Ready, not confirmed", [detail, "Nothing was booked. Pass --pay to confirm."].filter(Boolean).join("\n\n"), COLORS.warn);
    return;
  }

  let result;
  try {
    result = await booking.confirm(shop, prepared, { session, dir: cfg.dir, mock });
  } catch (err) {
    log.error("confirm-failed", { error: String(err) });
    const outcome = err.code === "PRE_CONFIRM" ? "Nothing was sent to the provider." : `Check your ${api.label} reservations before retrying: it may have gone through.`;
    await notify("Booking failed", `${errorText(err)}\n${outcome}`, COLORS.error);
    // Only local validation before dispatch is definite. In particular, an
    // auth rejection from reservationCreate or /3/book has an unknown outcome.
    process.exit(err.code === "PRE_CONFIRM" ? 4 : 1);
  }

  if (result.status === "booked") {
    // A provider's result URL is not a thing to log by default.
    log.info("booked", { reservation: result.reservation || null });
    await notifyBooked({ summary, result });
    process.exit(0);
  }

  log.info("booking-incomplete", { status: result.status, reason: result.reason || null });
  await notify("Booking not confirmed", `${result.reason || "The provider did not confirm the booking."}\nCheck your ${api.label} reservations.`, COLORS.warn);
  process.exit(2);
}

// A paying run checks out under the config's claim, the same one the watcher
// takes. A watcher's child is already covered by the claim its parent holds and
// settles. A mock run pays nothing, so it leaves the live claim alone.
function takeClaim() {
  if (!pay || mock) return;
  const claim = openCheckoutClaim(path.join(cfg.dir, "state.json"));
  if (process.env.SEATGOBLIN_CHECKOUT_CLAIM === claim.file && claim.read()?.pid === process.ppid) return;
  if (!claim.take({ provider: shop.provider, shop: shop.shop, date, time: slot.time, epoch, timezone: shop.timezone, pay })) {
    const held = claim.read();
    console.error(`Error: another checkout on this config holds ${claim.file}${held.status ? ` (${held.status})` : ""}, so nothing was booked. Once no checkout is running and you have checked your bookings, delete that file.`);
    process.exit(4);
  }
  process.on("exit", (code) => claim.settle(code, pay));
  // A stopped run has an unknown outcome; exiting lets the claim say so.
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
}

async function main() {
  if (!date || !epoch) {
    console.error(`Error: --date and --epoch are required\n${USAGE}`);
    process.exit(1);
  }
  if (!api.booking) {
    console.error(`Error: ${api.label} is monitor-only; there is no checkout for it.`);
    process.exit(1);
  }
  if (mock && !api.booking.storefront) {
    const labels = (storefront) =>
      Object.values(PROVIDERS)
        .filter((p) => p.booking && Boolean(p.booking.storefront) === storefront)
        .map((p) => p.label)
        .join(" and ");
    console.error(`--mock is ${labels(true)}-only; ${labels(false)} confirm real bookings with the card on file`);
    process.exit(1);
  }
  takeClaim();
  if (api.booking.storefront) return runTableCheck();
  return runProvider();
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});