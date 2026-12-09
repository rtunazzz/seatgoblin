import test from "node:test";
import assert from "node:assert/strict";
import { parseShop, parseSeats, parseTimes } from "../src/hotpepper.mjs";

test("parseShop normalizes a shop id or URL, requires a course, and takes optional times", () => {
  const shop = parseShop({ shop: "J001266228", course: "d04", times: ["19:00", "18:00", "18:00"] });
  assert.equal(shop.shop, "J001266228");
  assert.equal(shop.url, "https://www.hotpepper.jp/strJ001266228/");
  assert.deepEqual(shop.times, ["18:00", "19:00"]);

  assert.equal(
    parseShop({ shop: "https://www.hotpepper.jp/strJ001266228/", course: "d04", times: ["19:00"] }).shop,
    "J001266228",
  );

  assert.throws(() => parseShop({ shop: "J001266228", times: ["19:00"] }), /course is required/);
  assert.deepEqual(parseShop({ shop: "J001266228", course: "d04" }).times, []);
  assert.throws(() => parseShop({ shop: "J001266228", course: "d04", times: ["25:00"] }), /expected HH:MM/);
  assert.throws(() => parseShop({ shop: "123", course: "d04", times: ["19:00"] }), /not a Hot Pepper shop/);
});

const card = (seat, url) =>
  `<li><div class="seatInfo"><span class="seatTypeName">\n\t\t\t\t\t${seat}</span></div>` +
  `<div class="reservationBtnWrap"><a href="${url}" class="reservationBtn">予約する</a></div></li>`;

test("parseSeats returns every seat card with an absolute reserve link", () => {
  const html =
    `<ul class="reserveSeatList">` +
    card("カウンター", "/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi1/") +
    card("テーブル", "/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi2/") +
    `</ul>`;
  assert.deepEqual(parseSeats(html), [
    { seat: "カウンター", url: "https://www.hotpepper.jp/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi1/" },
    { seat: "テーブル", url: "https://www.hotpepper.jp/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi2/" },
  ]);
});

test("parseSeats reads the explicit no-seats marker", () => {
  const html = `<div class="reserveSearchResultNone"><p class="seatListNotFoundTitle icnAlert">ご指定の条件でご予約できるお席が見つかりませんでした。</p></div>`;
  assert.deepEqual(parseSeats(html), []);
});

test("parseSeats refuses an unrecognised fragment instead of claiming no seats", () => {
  assert.throws(() => parseSeats("<html><body>maintenance</body></html>"), /unexpected seat response/);
});
test("parseTimes reads the RTM select and ignores the empty option", () => {
  const html =
    `<select name="RPN" id="RPN"><option value="1">1</option></select>` +
    `<select name="RTM" id="RTM"><option value="">指定なし</option>` +
    `<option value="1800">18:00</option><option value="1715">17:15</option>` +
    `<option value="1800">18:00</option></select>`;
  assert.deepEqual(parseTimes(html), ["17:15", "18:00"]);
});

test("parseTimes returns nothing when the shop has no time select", () => {
  assert.deepEqual(parseTimes("<html><body>no times</body></html>"), []);
});
