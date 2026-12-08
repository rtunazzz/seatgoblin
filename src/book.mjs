// One-shot checkout for a single TableCheck slot.
// Creates a real 5-minute hold, fills customer details, and optionally pays.
// Without --pay it stops at the review page (the hold is session-bound and will expire).
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { createLogger } from "./log.mjs";
import { sendEmbeds, embed, COLORS } from "./notify.mjs";
import { shopUrl } from "./tablecheck.mjs";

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

const date = arg("date");
const epoch = arg("epoch");
const courseId = arg("course") || shop.booking.courseId || process.env.COURSE_ID || null;
const pay = has("pay") || shop.booking.pay || process.env.AUTO_PAY === "1";
const mock = has("mock") || process.env.MOCK_CARD === "1";
const noNotify = has("no-notify") || process.env.NO_NOTIFY === "1";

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

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.error("playwright is required for booking: bun add playwright && bunx playwright install chromium");
  process.exit(1);
}

async function notify(title, description, color) {
  if (noNotify || !webhook) return;
  await sendEmbeds(webhook, [embed({ title, description, color, url: shopUrl(shop.shop, shop.locale) })]).catch((err) =>
    log.error("notify-failed", { error: String(err) }),
  );
}

async function main() {
  if (!date || !epoch) {
    console.error("usage: node src/book.mjs --shop <slug> --date YYYY-MM-DD --epoch <unix> [--course <menuItemId>] [--pay] [--mock]");
    process.exit(1);
  }
  if (pay && !mock) {
    const missing = ["first", "last", "phone", "email"].filter((k) => !customer[k]);
    if (missing.length) {
      console.error(`missing customer env: ${missing.map((k) => `CUSTOMER_${k.toUpperCase()}`).join(", ")}`);
      process.exit(1);
    }
    const cardMissing = ["number", "month", "year", "cvc"].filter((k) => !card[k]);
    if (cardMissing.length) {
      console.error(`missing card env: ${cardMissing.map((k) => `CARD_${k.toUpperCase()}`).join(", ")}`);
      process.exit(1);
    }
  }

  log.info("start", {
    shop: shop.shop,
    date,
    epoch,
    partySize: shop.partySize,
    course: courseId || "auto",
    pay,
    mock,
    card: card.number ? `****${card.number.slice(-4)}` : null,
  });

  let browser;
  try {
    browser = await chromium.launch({ headless: !process.env.HEADED });
    const page = await browser.newPage({ viewport: { width: 1280, height: 1800 } });

    await page.goto(shopUrl(shop.shop, shop.locale), { waitUntil: "networkidle", timeout: 60000 });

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
    }, { date, partySize: shop.partySize });

    await page.waitForFunction(
      (e) => !!document.querySelector(`#reservation_start_at_epoch option[value="${e}"]`),
      epoch,
      { timeout: 20000 },
    );
    await page.selectOption("#reservation_start_at_epoch", epoch);

    await page.waitForFunction(
      () => document.querySelectorAll(".menu-item:not(.hide) .menu-item-data").length > 0,
      null,
      { timeout: 20000 },
    );

    const courseIndex = await page.evaluate(({ wanted, epoch }) => {
      const items = [...document.querySelectorAll(".menu-item-data")];
      if (wanted) return items.findIndex((el) => el.dataset.id === wanted);
      const eligible = items.filter((el) => {
        const min = Number(el.dataset.minTimeCutoffAt || 0);
        const max = Number(el.dataset.maxTimeCutoffAt || Infinity);
        const row = el.closest(".menu-item");
        return (
          row && !row.classList.contains("hide") &&
          el.dataset.paymentType === "prepay_required" &&
          epoch >= min &&
          epoch <= max &&
          !/only/i.test(el.dataset.name || "")
        );
      });
      const regular = eligible.find((el) => /regular|standard|normal/i.test(el.dataset.name || ""));
      return items.indexOf(regular || eligible[0] || null);
    }, { wanted: courseId, epoch: Number(epoch) });

    if (courseIndex < 0) throw new Error("no bookable course for this date/party size");
    log.debug("course-picked", { courseIndex });

    await page.evaluate(({ idx, customer }) => {
      document.querySelectorAll('input[name*="[is_group_order]"]').forEach((el) => (el.checked = false));
      const course = document.querySelector(`#reservation_orders_attributes_${idx}_is_group_order`);
      course.checked = true;
      course.dispatchEvent(new Event("change", { bubbles: true }));

      const set = (selector, value) => {
        const el = document.querySelector(selector);
        if (!el || !value) return;
        el.value = value;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      set('input[name="reservation[customer][first_name]"]', customer.first);
      set('input[name="reservation[customer][last_name]"]', customer.last);
      set('input[name="reservation[customer][phone]"]', customer.phone);
      set('input[name="reservation[customer][email]"]', customer.email);

      const note = [...document.querySelectorAll('input[name="reservation_confirm_shop_note"]')].find(
        (el) => el.offsetParent !== null,
      );
      if (note) note.checked = true;
    }, { idx: courseIndex, customer });

    // Only the questions attached to the chosen course are enabled; tick those.
    await page.waitForFunction(() => (window.ReservationCourses?.selected?.() || []).length > 0, null, { timeout: 15000 });
    await page.evaluate(() => {
      window.ReserveQuestionsMenuItems?.filterQuestions?.();
      document.querySelectorAll('.question-item-required input[type="checkbox"]').forEach((el) => {
        if (el.offsetParent !== null && !el.checked) {
          el.checked = true;
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      });
    });

    let next = page.locator('#new_reservation .reservation-only input[type="submit"]:visible').first();
    if (!(await next.count())) next = page.locator('#new_reservation input[type="submit"]:visible').first();
    await next.click();
    await page.waitForTimeout(5000);

    const isReview = (await page.locator("#resreview-form, .resreview").count()) > 0;
    if (!isReview) {
      const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
      throw new Error(`create failed: ${text.slice(0, 500)}`);
    }

    log.info("hold-created", { url: page.url() });

    if (!pay) {
      await notify(
        "Hold created (not paid)",
        `A ~5 minute hold exists for ${date} but the review page is session-bound. Use --pay to complete it.`,
        COLORS.warn,
      );
      await browser.close();
      log.close();
      return;
    }

    await page.check(".resreview-terms-input").catch(() => {});

    const fill = async (name, value) => {
      const el = page.locator(`[name="${name}"]`);
      if (!(await el.count()) || !(await el.isVisible()) || !value) return;
      if ((await el.evaluate((e) => e.tagName)) === "SELECT") await el.selectOption(String(value));
      else await el.fill(String(value));
    };

    const P = "reservation_draft[payment_profile_proxy_attributes]";
    await fill(`${P}[name_on_card]`, card.name || `${customer.first} ${customer.last}`.toUpperCase());
    await fill(`${P}[card_number]`, card.number);
    await fill(`${P}[expiry_month]`, card.month);
    await fill(`${P}[expiry_year]`, card.year);
    await fill(`${P}[security_code]`, card.cvc);

    const country = await page.locator(`[name="${P}[country]"]`).count();
    if (country) {
      const shopCountry = await page.evaluate(() => document.querySelector(".resreview")?.dataset.country || "JP");
      await fill(`${P}[country]`, process.env.CARD_COUNTRY || shopCountry);
    }
    await fill(`${P}[postal_code]`, process.env.CARD_POSTAL_CODE || "");
    await page.waitForTimeout(500);

    const confirm = page.locator('#resreview-form input[type="submit"]:visible').first();
    await page.waitForFunction(() => {
      const b = [...document.querySelectorAll('#resreview-form input[type="submit"]')].find((x) => x.offsetParent !== null);
      return b && !b.disabled;
    }, null, { timeout: 10000 }).catch(() => {});

    if (await confirm.isDisabled()) throw new Error("payment submit stayed disabled (card/form validation failed)");

    await confirm.click();
    await page.waitForTimeout(15000);

    const finalUrl = page.url();
    const finalText = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
    const stillReview = (await page.locator("#resreview-form").count()) > 0;
    const external = !finalUrl.startsWith("https://www.tablecheck.com/");
    const challenge =
      external ||
      /3dsecure|3d secure|\bacs\b|authentication required|verify your card|3dセキュア|本人認証/i.test(
        finalUrl + " " + finalText,
      );
    const successText = /(confirmed|complete|thank you|予約.*(完了|確定)|ご予約ありがとう)/i.test(finalText);
    const successUrl = /\/(complete|confirmed|done)(\/|$)/i.test(finalUrl);
    const booked = !challenge && !stillReview && (successText || successUrl);
    const unconfirmed = !challenge && !stillReview && !booked;

    log.info("result", { booked, unconfirmed, challenge, stillReview, finalUrl });

    await notify(
      booked
        ? `Booked: ${date}`
        : challenge
          ? `3-D Secure required: ${date}`
          : unconfirmed
            ? `Payment submitted, unconfirmed: ${date}`
            : `Payment failed: ${date}`,
      booked
        ? `${date} is confirmed. ${finalUrl}`
        : challenge
          ? "The gateway asked for 3-D Secure, which cannot be completed unattended."
          : unconfirmed
            ? `The review page is gone but no confirmation text was recognized. Check TableCheck.\n${finalUrl}`
            : `Payment did not complete.\n${finalText.slice(0, 400)}`,
      booked ? COLORS.slot : challenge || unconfirmed ? COLORS.warn : COLORS.error,
    );

    await browser.close();
    log.close();
    process.exit(booked ? 0 : challenge ? 2 : 1);
  } catch (err) {
    log.error("failed", { error: String(err) });
    await notify("Checkout failed", String(err).slice(0, 500), COLORS.error);
    await browser?.close().catch(() => {});
    log.close();
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
