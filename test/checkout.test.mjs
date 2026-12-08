import test from "node:test";
import assert from "node:assert/strict";
import { cardBrand, parseMenuItems, parseQuestions, parseReview, paymentOutcome } from "../src/checkout.mjs";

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

test("payment outcomes distinguish failure, confirmation, and 3-D Secure", () => {
  assert.equal(
    paymentOutcome({
      url: "https://www.tablecheck.com/en/shops/x/reserve/review",
      text: "Failed to create Payment. Your reservation is not yet booked.",
    }).status,
    "failed",
  );
  assert.equal(
    paymentOutcome({
      url: "https://www.tablecheck.com/en/shops/x/reserve/review",
      text: "Time Remaining to Confirm: 5:00 Your reservation is not yet booked.",
    }).status,
    "failed",
  );
  assert.equal(
    paymentOutcome({
      url: "https://www.tablecheck.com/en/shops/x/reserve/complete",
      text: "Your reservation is confirmed.",
    }).status,
    "booked",
  );
  assert.equal(
    paymentOutcome({ url: "https://acs.example.com/challenge", text: "Enter the code from your bank" }).status,
    "3ds",
  );
});