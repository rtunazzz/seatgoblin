import test from "node:test";
import assert from "node:assert/strict";
import { cardBrand, createHold, paymentOutcome } from "../src/checkout.mjs";
import { parseMenuItems, parseQuestions, parseReview } from "../src/tablecheck-forms.mjs";
import { epochAt } from "../src/time.mjs";
import { against, json, rawResponse } from "./helpers/http.mjs";

const menuHtml = `
<div class="menu-item-data" data-id="m1" data-name="Regular online booking" data-payment-type="prepay_required"
  data-min-time-cutoff-at="0" data-max-time-cutoff-at="9999"></div>
  <input value="m1" type="hidden" name="reservation[orders_attributes][0][menu_item_id]" />
<div class="menu-item-data" data-id="m2" data-name="&lt;Only available Nov 29&gt;" data-payment-type="prepay_required"
  data-min-time-cutoff-at="0"></div>
  <input value="m2" type="hidden" name="reservation[orders_attributes][1][menu_item_id]" />`;

test("menu items are parsed with their order index and cutoff", () => {
  const items = parseMenuItems(menuHtml);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    index: 0,
    id: "m1",
    name: "Regular online booking",
    paymentType: "prepay_required",
    minTimeCutoffAt: 0,
    maxTimeCutoffAt: 9999,
  });
  assert.equal(items[1].name, "<Only available Nov 29>");
  assert.equal(items[1].maxTimeCutoffAt, Infinity);
});

const questionHtml = `
<div class="form-group reserveform-question">
  <div class="question-item question-item-checkbox question-item-required">
    <input value="q0" type="hidden" name="reservation[enquete_drafts_attributes][0][question_id]" />
    <input type="checkbox" value="true" name="reservation[enquete_drafts_attributes][0][is_selected]" />
  </div>
</div>
<div class="form-group reserveform-question" data-menu-item-id="m1">
  <div class="question-item question-item-checkbox question-item-required">
    <input value="q1" type="hidden" name="reservation[enquete_drafts_attributes][1][question_id]" />
    <input type="checkbox" value="true" name="reservation[enquete_drafts_attributes][1][is_selected]" />
  </div>
</div>
<div class="form-group reserveform-question" data-menu-item-id="m2">
  <div class="question-item question-item-textarea question-item-required">
    <input value="q2" type="hidden" name="reservation[enquete_drafts_attributes][2][question_id]" />
    <textarea name="reservation[enquete_drafts_attributes][2][answer]"></textarea>
  </div>
</div>`;

test("questions are filtered by menu id and type", () => {
  const questions = parseQuestions(questionHtml);
  assert.equal(questions.length, 3);
  assert.deepEqual(questions[0], { index: 0, qid: "q0", menuId: null, required: true, kind: "checkbox" });
  assert.equal(questions[1].menuId, "m1");
  assert.equal(questions[1].kind, "checkbox");
  assert.equal(questions[2].kind, "textarea");
});

const reviewHtml = `
<form class="payment-form" id="resreview-form" action="/en/shops/x/reserve/review" method="post">
  <input type="hidden" name="_method" value="put" />
  <input type="hidden" name="authenticity_token" value="csrf-123" />
  <input type="hidden" name="reservation_draft[orders_attributes][0][id]" value="order-1" />
  <input type="hidden" name="reservation_draft[payment_profile_proxy_attributes][brand]" value="" />
  <input type="text" name="reservation_draft[payment_profile_proxy_attributes][card_number]" value="" />
  <input type="password" name="reservation_draft[payment_profile_proxy_attributes][security_code]" value="" />
  <input type="submit" name="commit" value="Confirm" />
</form>`;

test("review form exposes the csrf token and order id", () => {
  const review = parseReview(reviewHtml);
  assert.equal(review.csrf, "csrf-123");
  assert.equal(review.data["reservation_draft[orders_attributes][0][id]"], "order-1");
  assert.equal(review.data._method, "put");
  assert.equal(review.data.commit, undefined);
});

const holdDate = "2027-01-10";
const holdReserveHtml = `<html><head><meta name="csrf-token" content="tok"></head><body>
<form id="new_reservation"><input type="hidden" name="reservation[orders_attributes][0][menu_item_id]" value="m1">${menuHtml}</form>
</body></html>`;

function fakeHold(timezone, epoch, requestedEpoch = epoch) {
  return against((request) => {
    const path = new URL(request).pathname;
    if (path.endsWith("/reserve")) return rawResponse(holdReserveHtml, 200, "text/html");
    if (path.endsWith("/available/timetable")) {
      return json({ data: { slots: { [holdDate]: { [epoch]: { available: true, seconds: 68400 } } } } });
    }
    if (path.endsWith("/menu_items")) return json({ menu_items: [{ id: "m1", online_time_steps: [[epoch, "19:00"]] }] });
    if (path.endsWith("/reserve/create")) {
      return new Response(null, { status: 302, headers: { location: "/en/shops/fake-shop/reserve/review" } });
    }
    if (path.endsWith("/reserve/review")) return rawResponse(reviewHtml, 200, "text/html");
    return json({}, 500);
  }, async () => {
    try {
      return { hold: await createHold({
        shop: "fake-shop",
        timezone,
        date: holdDate,
        epoch: requestedEpoch,
        partySize: 2,
        customer: { first: "Test", last: "Watcher", phone: "+10000000000", email: "test@example.com" },
        courseId: "m1",
      }) };
    } catch (error) {
      return { error };
    }
  });
}

test("createHold uses the shop timezone through the same reserve, timetable, and menu flow", async () => {
  for (const timezone of ["Asia/Tokyo", "America/New_York"]) {
    const epoch = epochAt(holdDate, "19:00", timezone) / 1000;
    const { result: { hold, error }, calls } = await fakeHold(timezone, epoch);
    assert.equal(error, undefined);
    assert.equal(hold.epoch, epoch);
    assert.equal(hold.reviewUrl, "https://www.tablecheck.com/en/shops/fake-shop/reserve/review");
    assert.deepEqual(calls.map((request) => new URL(request).pathname), [
      "/en/shops/fake-shop/reserve",
      "/en/shops/fake-shop/available/timetable",
      "/en/shops/fake-shop/menu_items",
      "/en/shops/fake-shop/reserve/create",
      "/en/shops/fake-shop/reserve/review",
    ], timezone);
  }
});

test("createHold still rejects a mismatched requested epoch before the menu or hold write", async () => {
  const timezone = "America/New_York";
  const epoch = epochAt(holdDate, "19:00", timezone) / 1000;
  const { result: { hold, error }, calls } = await fakeHold(timezone, epoch, epoch + 3600);
  assert.equal(hold, undefined);
  assert.equal(error.code, "SLOT_GONE");
  assert.deepEqual(calls.map((request) => new URL(request).pathname), [
    "/en/shops/fake-shop/reserve",
    "/en/shops/fake-shop/available/timetable",
  ]);
});

test("card brands are detected from the BIN", () => {
  assert.equal(cardBrand("4111 1111 1111 1111"), "visa");
  assert.equal(cardBrand("5555555555554444"), "mastercard");
  assert.equal(cardBrand("2223003122003222"), "mastercard");
  assert.equal(cardBrand("378282246310005"), "amex");
  assert.equal(cardBrand("3530111333300000"), "jcb");
  assert.equal(cardBrand("30569309025904"), "diners");
  assert.equal(cardBrand("6011111111111117"), "discover");
  assert.throws(() => cardBrand("9999999999999999"), /unsupported card brand/);
});

const reviewUrl = "https://www.tablecheck.com/en/shops/x/reserve/review";
const completeUrl = "https://www.tablecheck.com/en/shops/x/reserve/complete";

const outcomeUrls = [null, reviewUrl, completeUrl];

function assertUnknown(url, text) {
  const outcome = paymentOutcome({ url, text });
  assert.equal(outcome.status, "unconfirmed", `${url}: ${JSON.stringify(text)}`);
  assert.equal(outcome.definite, undefined, `${url}: ${JSON.stringify(text)}`);
}

function assertBooked(url, text) {
  assert.equal(paymentOutcome({ url, text }).status, "booked", `${url}: ${JSON.stringify(text)}`);
}

function assertDefinite(url, text, reason) {
  assert.deepEqual(paymentOutcome({ url, text }), { status: "failed", definite: true, reason, url });
}

test("explicit negative and incomplete reservation status dominates every URL and payment result", () => {
  const negatives = [
    "Your reservation is not yet booked.",
    "Time Remaining to Confirm: 5:00 Your reservation is not yet booked.",
    "Your reservation is not confirmed.",
    "Your booking was not confirmed.",
    "Your booking has not been completed.",
    "Your reservation could not be completed.",
    "Your booking couldn't be completed.",
    "Your reservation is incomplete.",
    "Booking incomplete",
    "Your booking is unconfirmed.",
    "Your reservation has not yet been confirmed.",
    "Your booking has not yet been confirmed.",
    "Your reservation hasn't been confirmed.",
    "Your booking hasn't been confirmed.",
    "Your reservation isn't confirmed.",
    "Your booking isn't confirmed.",
    "Your reservation wasn't confirmed.",
    "Your booking wasn't confirmed.",
    "予約は未確定です",
    "ご予約はまだ確定していません。",
    "ご予約は確定しておりません。",
    "予約は未完了です。",
    "予約はまだ完了していません。",
    "予約を完了できませんでした。",
    "予約を完了することができませんでした。",
    "ご予約が完了しませんでした。",
  ];
  for (const url of outcomeUrls) {
    for (const negative of negatives) {
      for (const payment of ["", "\nFailed to create Payment.", "\nYour payment was declined.", "\n決済に失敗しました。"]) {
        assertUnknown(url, `${negative}${payment}`);
      }
      assertUnknown(url, `${negative} Your reservation is confirmed.`);
    }
  }
  for (const negative of negatives.slice(10, 18)) assertUnknown(completeUrl, negative.replaceAll(" ", "\n"));
});

test("only exact supported affirmative clauses book, with case, newline, and punctuation normalization", () => {
  const affirmatives = [
    "Your reservation is confirmed.",
    "Your reservation has been confirmed.",
    "Your reservation has now been confirmed.",
    "Your reservation for two at 19:00 is confirmed.",
    "Your booking is complete.",
    "Your booking is now complete.",
    "Your booking was successfully completed.",
    "Reservation confirmed",
    "Thank you for your reservation.",
    "Thank you for your booking.",
    "ご予約ありがとうございます。",
    "予約が完了しました。",
    "ご予約の手続きが完了しました。",
    "ご予約は確定いたしました。",
    "予約確定のお知らせ",
    "予約完了",
    "予約確定",
    "YOUR RESERVATION IS CONFIRMED!",
    "Your reservation\nis confirmed...",
    "Your booking\nis now\ncomplete!",
  ];
  for (const url of outcomeUrls) {
    for (const text of affirmatives) assertBooked(url, text);
  }
});

test("success URLs, unsupported wording, and unrecognized negations are not confirmation", () => {
  for (const path of ["complete", "completed", "confirmed", "done"]) {
    for (const text of ["", "Processing your payment", "Reservation successfully finalized", "Your reservation has not yet been validated"]) {
      assertUnknown(`https://www.tablecheck.com/en/shops/x/reserve/${path}`, text);
    }
  }
  for (const text of ["", "Processing your payment", "Redirecting to your card issuer", "<not a confirmation>"]) {
    for (const url of outcomeUrls) assertUnknown(url, text);
  }
});

test("English and Japanese confirmation plus failure or negative evidence is contradictory", () => {
  const contradictions = [
    "Your reservation is confirmed. Failed to create Payment.",
    "Your booking is complete. Your payment was declined.",
    "Your reservation\nis confirmed.\nFailed to create Payment.",
    "Your booking\nis complete.\nYour payment was declined.",
    "Your reservation is confirmed. Your reservation is not confirmed.",
    "予約が完了しました。予約は未確定です。",
    "予約が完了しました。決済に失敗しました。",
    "ご予約は確定いたしました。お支払いに失敗しました。",
    "予約確定のお知らせ。カードが拒否されました。",
  ];
  for (const url of outcomeUrls) {
    for (const text of contradictions) assertUnknown(url, text);
  }
});

test("only exact supported payment failure clauses without reservation evidence are definite", () => {
  const failures = [
    ["Failed to create Payment.", "gateway rejected the payment"],
    ["Your payment failed.", "payment declined or expired"],
    ["Your payment was declined.", "payment declined or expired"],
    ["Your card has expired.", "payment declined or expired"],
    ["決済に失敗しました。", "payment failed"],
    ["お支払いに失敗しました。", "payment failed"],
    ["カードが拒否されました。", "payment declined or expired"],
    ["FAILED TO CREATE PAYMENT!", "gateway rejected the payment"],
    ["Your payment\nwas declined...", "payment declined or expired"],
  ];
  for (const url of outcomeUrls) {
    for (const [text, reason] of failures) {
      assertDefinite(url, text, reason);
      assertUnknown(url, `${text} Your reservation is confirmed.`);
    }
  }
});

test("negated payment failures remain unknown alone and do not contradict confirmation", () => {
  const negated = [
    "Your payment has not failed.",
    "Your payment was not declined.",
    "Your card has not expired.",
    "No payment failed.",
  ];
  for (const url of outcomeUrls) {
    for (const text of negated) {
      assertUnknown(url, text);
      assertUnknown(url, text.replaceAll(" ", "\n"));
      assertBooked(url, `${text} Your reservation is confirmed.`);
    }
  }
  for (const text of ["Payment unsuccessful", "Card rejected", "Payment was not successful"]) {
    for (const url of outcomeUrls) assertUnknown(url, text);
  }
});

test("3-D Secure pages retain their classifications", () => {
  assert.equal(
    paymentOutcome({ url: "https://acs.example.com/challenge", text: "Enter the code from your bank" }).status,
    "3ds",
  );
  assert.equal(
    paymentOutcome({ url: "https://acs.example.com/challenge", text: "Your payment was declined." }).definite,
    true,
  );
});
