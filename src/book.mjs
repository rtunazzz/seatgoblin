// One-shot checkout for a single slot. TableCheck keeps its HTTP hold/pay flow
// (plus a visible browser only for 3-D Secure); other providers answer through
// their `booking` hooks in src/providers.mjs. One attempt per process.
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { createLogger } from "./log.mjs";
import { sendEmbeds, embed, COLORS } from "./notify.mjs";
import { shopUrl as tablecheckUrl, USER_AGENT } from "./tablecheck.mjs";
import { createHold, expireHold, payHold, paymentOutcome } from "./checkout.mjs";
import { PROVIDERS } from "./providers.mjs";
import { bookingEmbed, bookingButtons } from "./embeds.mjs";
import { shopImage } from "./shopimage.mjs";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);

let cfg;
try {
  cfg = loadConfig(arg("config") || path.resolve("config.json"));
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
const log = createLogger(path.join(cfg.dir, "booking.log"));
const webhook = process.env[cfg.notify.discordWebhookEnv] || "";

const shopSlug = arg("shop") || cfg.shops[0].shop;
const shop = cfg.shops.find((s) => s.shop === shopSlug);
if (!shop) {
  console.error(`unknown shop "${shopSlug}" (configured: ${cfg.shops.map((s) => s.shop).join(", ")})`);
  process.exit(1);
}

const party = Number(arg("party")) || shop.partySize;
shop.partySize = party;

const api = PROVIDERS[shop.provider];
const date = arg("date");
const epoch = Number(arg("epoch"));
const mode = arg("mode") || null;
const courseId = arg("course") || shop.booking.courseId || shop.course || process.env.COURSE_ID || null;
const pay = has("pay") || shop.booking.pay || process.env.AUTO_PAY === "1";
const mock = has("mock") || process.env.MOCK_CARD === "1";
const noNotify = has("no-notify") || process.env.NO_NOTIFY === "1";

const slot = {
  date,
  epoch,
  time: Number.isFinite(epoch)
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone: shop.timezone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(new Date(epoch * 1000))
    : null,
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

function url() {
  return api.shopUrl(shop);
}

async function notifyBooked({ summary = {}, result = {} } = {}) {
  if (noNotify || !webhook) return;
  try {
    const image = await shopImage(shop);
    const payload = bookingEmbed({ shop, slot, summary, result, image });
    await sendEmbeds(webhook, [payload], { components: bookingButtons(payload.url) });
  } catch (err) {
    log.error("booked-notify-failed", { error: String(err) });
  }
}

async function notify(title, description, color) {
  if (noNotify || !webhook) return;
  await sendEmbeds(webhook, [embed({ title, description, color, url: url() })]).catch((err) =>
    log.error("notify-failed", { error: String(err) }),
  );
}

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
      `3-D Secure required: ${date}`,
      "Complete the card challenge in the browser window. The watcher will confirm when the reservation returns to TableCheck.",
      COLORS.warn,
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
      const outcome = paymentOutcome({ url: current, text });
      if (outcome.status === "failed" && outcome.definite) {
        return { ...outcome, reason: "payment failed after 3-D Secure" };
      }
      if (outcome.status === "booked") return outcome;
      // Negative or contradictory text can be an intermediate page. Keep
      // polling unless the gateway gives explicit, known-unpaid evidence.
    }
    return { status: "3ds-timeout", url: page.url() };
  } catch (err) {
    return { status: "3ds", reason: `could not open a browser: ${String(err)}` };
  } finally {
    await browser?.close().catch(() => {});
  }
}

async function runTableCheck() {
  if (pay && !mock) {
    const missing = ["first", "last", "phone", "email"].filter((k) => !customer[k]);
    if (missing.length) {
      console.error(`missing customer env: ${missing.map((k) => `CUSTOMER_${k.toUpperCase()}`).join(", ")}`);
      process.exit(4);
    }
    const cardMissing = ["number", "month", "year", "cvc"].filter((k) => !card[k]);
    if (cardMissing.length) {
      console.error(`missing card env: ${cardMissing.map((k) => `CARD_${k.toUpperCase()}`).join(", ")}`);
      process.exit(4);
    }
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
      await notify("Slot already gone", `${date} at the watched time was taken before checkout.`, COLORS.warn);
      log.close();
      process.exit(4);
    }
    log.error("create-failed", { error: String(err) });
    await notify("Checkout failed", String(err).slice(0, 500), COLORS.error);
    log.close();
    process.exit(1);
  }

  log.info("hold-created", { url: hold.reviewUrl });

  if (!pay) {
    await notify(
      "Hold created (not paid)",
      `A ~5 minute hold exists for ${date} but the review page is session-bound. Use --pay to complete it.`,
      COLORS.warn,
    );
    log.close();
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
    await notify("Payment failed", String(err).slice(0, 500), COLORS.error);
    log.close();
    // Card validation throws before gateway/token/payment dispatch, so it is
    // known-unpaid. Other payHold failures may follow a mutating request.
    process.exit(err.code === "CARD_VALIDATION" ? 4 : 1);
  }

  if (result.status === "booked") {
    log.info("booked", { url: result.url });
    await notifyBooked({
      summary: { date, time: slot.time, party: shop.partySize, course: courseId || null },
      result,
    });
    log.close();
    process.exit(0);
  }

  if (result.status === "3ds") {
    log.info("3ds-required", { url: result.url || null, reason: result.reason || null });
    result = await complete3ds(hold, result);
    if (result.status === "booked") {
      log.info("booked", { via: "3ds-browser", url: result.url });
      await notifyBooked({
        summary: { date, time: slot.time, party: shop.partySize, course: courseId || null },
        result,
      });
      log.close();
      process.exit(0);
    }
    log.info("3ds-incomplete", { status: result.status, reason: result.reason || null });
    await expireHold(hold);
    await notify(
      "3-D Secure not completed",
      result.reason || "The challenge was not completed in the browser. The hold will expire.",
      COLORS.warn,
    );
    log.close();
    process.exit(result.definite ? 4 : 2);
  }

  log.info("payment-failed", { status: result.status, reason: result.reason || null, url: result.url || null });
  await expireHold(hold);
  await notify(
    "Payment failed",
    `${result.reason || "The gateway did not confirm the booking."}\n${result.url || ""}`.trim(),
    COLORS.error,
  );
  log.close();
  process.exit(result.definite ? 4 : 1);
}

async function runProvider() {
  if (mock) {
    console.error("--mock is TableCheck-only; Pocket Concierge and Resy confirm real bookings with the card on file");
    process.exit(1);
  }
  const booking = api.booking;
  const session = booking.needsSession ? booking.loadSession(cfg.dir) : null;
  if (booking.needsSession && !session) {
    const message = `${shop.provider} has no saved session. Run: node tools/login.mjs --provider ${shop.provider} --config ${path.resolve(arg("config") || "config.json")}`;
    log.error("auth-missing", { provider: shop.provider });
    await notify("Sign-in required", message, COLORS.warn);
    console.error(`Error: ${message}`);
    log.close();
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
      await notify("Sign-in expired", `Re-run: node tools/login.mjs --provider ${shop.provider}`, COLORS.warn);
      log.close();
      process.exit(3);
    }
    if (err.code === "WAITLIST") {
      await notify("Waitlist seat skipped", String(err), COLORS.warn);
    } else {
      await notify("Checkout failed", String(err).slice(0, 500), COLORS.error);
    }
    log.close();
    // Provider prepare is read-only, so every non-auth failure is definite.
    process.exit(4);
  }

  const summary = prepared.summary || {};
  const detail = [
    `${summary.date || date} ${summary.time || ""}`.trim(),
    `party of ${summary.party || shop.partySize}`,
    summary.course ? `course: ${summary.course}` : null,
    summary.price !== null && summary.price !== undefined ? `price: ${summary.price}` : null,
    summary.card ? `card: ${summary.card}` : null,
    summary.cancelPolicy ? `cancellation: ${summary.cancelPolicy}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  log.info("prepared", { shop: shop.shop, provider: shop.provider, summary });

  if (!pay) {
    await notify("Hold ready (not confirmed)", `${detail}\n\nRe-run with --pay to confirm.`, COLORS.warn);
    log.close();
    return;
  }

  let result;
  try {
    result = await booking.confirm(shop, prepared, { session, dir: cfg.dir, mock });
  } catch (err) {
    log.error("confirm-failed", { error: String(err) });
    await booking.release?.(shop, prepared, { session, dir: cfg.dir });
    await notify("Booking failed", String(err).slice(0, 500), COLORS.error);
    log.close();
    // Only local validation before dispatch is definite. In particular, an
    // auth rejection from reservationCreate or /3/book has an unknown outcome.
    process.exit(err.code === "PRE_CONFIRM" ? 4 : 1);
  }

  if (result.status === "booked") {
    log.info("booked", { url: result.url, reservation: result.reservation || null });
    await notifyBooked({ summary, result });
    log.close();
    process.exit(0);
  }

  log.info("booking-incomplete", { status: result.status, reason: result.reason || null });
  await notify("Booking not confirmed", result.reason || "The provider did not confirm the booking.", COLORS.warn);
  log.close();
  process.exit(2);
}

async function main() {
  if (!date || !epoch) {
    console.error(
      "usage: node src/book.mjs --shop <id> --date YYYY-MM-DD --epoch <unix> [--party N] [--mode instant|waitlist] [--pay] [--mock]",
    );
    process.exit(1);
  }
  if (!api.booking) {
    console.error(`Error: ${shop.provider} is monitor-only (no booking adapter yet)`);
    process.exit(1);
  }
  if (shop.provider === "tablecheck") return runTableCheck();
  return runProvider();
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});