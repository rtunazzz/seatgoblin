import test from "node:test";
import assert from "node:assert/strict";
import "./helpers/clock.mjs";
import { availability, createContext, parseCalendar, parseShop, parseSeats, parseTimes } from "../src/hotpepper.mjs";
import { against } from "./helpers/http.mjs";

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
  assert.throws(() => parseShop({ shop: "J001266228", course: "d04", times: ["24:60"] }), /expected HH:MM/);
  assert.throws(() => parseShop({ shop: "123", course: "d04", times: ["19:00"] }), /not a Hot Pepper shop/);
});

const card = (seat, url) =>
  `<li><div class="seatInfo"><span class="seatTypeName">\n\t\t\t\t\t${seat}</span></div>` +
  `<div class="reservationBtnWrap"><a href="${url}" class="reservationBtn">予約する</a></div></li>`;

test("parseSeats returns every seat card with its absolute reserve page", () => {
  const html =
    `<ul class="reserveSeatList">` +
    card("カウンター", "/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi1/") +
    card("テーブル", "/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi2/") +
    `</ul>`;
  assert.deepEqual(parseSeats(html, "J001266228"), [
    { seat: "カウンター", url: "https://www.hotpepper.jp/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi1/" },
    { seat: "テーブル", url: "https://www.hotpepper.jp/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi2/" },
  ]);
  // A link off this shop's reserve page is never passed on.
  for (const href of [
    "/strJ000000009/yoyaku/reserve/x/",
    "https://reserve.example/strJ001266228/yoyaku/reserve/x/",
    "/strJ001266228/yoyaku/reserve/x/?token=t",
    "https://u:p@www.hotpepper.jp/strJ001266228/yoyaku/reserve/x/",
  ]) {
    assert.deepEqual(parseSeats(card("カウンター", href), "J001266228"), [{ seat: "カウンター", url: null }], href);
  }
});

test("parseSeats decodes the seat name and the reserve link before checking the link", () => {
  const html = card("カウンター&amp;テーブル", "/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi1&#x2F;");
  assert.deepEqual(parseSeats(html, "J001266228"), [
    { seat: "カウンター&テーブル", url: "https://www.hotpepper.jp/strJ001266228/yoyaku/reserve/20261226_1900_rpn2_cnod04_rsi1/" },
  ]);
  // An escaped link to another host is refused once decoded.
  assert.deepEqual(parseSeats(card("カウンター", "&#x2F;&#x2F;reserve.example/strJ001266228/yoyaku/reserve/x/"), "J001266228"), [{ seat: "カウンター", url: null }]);
});

test("parseSeats reads the explicit no-seats marker", () => {
  const html = `<div class="reserveSearchResultNone"><p class="seatListNotFoundTitle icnAlert">ご指定の条件でご予約できるお席が見つかりませんでした。</p></div>`;
  assert.deepEqual(parseSeats(html, "J001266228"), []);
});

test("parseSeats refuses an unrecognised fragment instead of claiming no seats", () => {
  assert.throws(() => parseSeats("<html><body>maintenance</body></html>", "J001266228"), /unexpected seat response/);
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

test("parseTimes keeps an arrival after midnight on the business day's clock", () => {
  const html = `<select name="RTM" id="RTM"><option value="2330">23:30</option><option value="2830">28:30</option><option value="2400">24:00</option></select>`;
  assert.deepEqual(parseTimes(html), ["23:30", "24:00", "28:30"]);
  assert.equal(parseShop({ shop: "J001231778", course: "d04", times: ["24:30"] }).times[0], "24:30");
  assert.throws(() => parseShop({ shop: "J001231778", course: "d04", times: ["30:00"] }), /times contains "30:00"/);
});

test("parseTimes refuses a time that is not a clock instead of asking about it", () => {
  const html = `<select name="RTM" id="RTM"><option value="1800">18:00</option><option value="2599">25:99</option></select>`;
  assert.throws(() => parseTimes(html), /unreadable arrival time "25:99"/);
});

const day = (number, mark) =>
  `<td class="copiousness"><div class="multiLineList"><p class="cellNumber">${number}</p>` +
  (mark ? `<p class="cellMarkDim lastChild">${mark}</p>` : `<p class="lastChild">&nbsp;</p>`) +
  `</div></td>`;
const month = (title, days) =>
  `<div class="calendarTitle"><p class="calendarTitleDay">${title.slice(0, 4)}年 ${Number(title.slice(4))}月</p></div>` +
  `<table class="calendarNumber"><tr class="calendarWeek"><td><span class="weekday">月</span></td></tr><tr>${days
    .map(([number, mark]) => day(number, mark))
    .join("")}</tr></table>`;
const CALENDAR_HTML =
  `<ul class="chooseMonth"><li class="chooseNextMonth"><a>次の月</a></li></ul>` +
  month("202612", [[9, ""], [10, "休"], [11, "TEL"], [20, "◎"], [21, "×"]]) +
  month("202701", [[3, "休"], [19, "◎"], [20, "□"], [25, "新"]]) +
  `<ul class="calendarIcnDescription"><li><span class="enabled">◎</span>：即予約可</li></ul>`;

test("parseCalendar keys each day's mark by the month Hot Pepper titled the table with", () => {
  const months = parseCalendar(CALENDAR_HTML);
  assert.deepEqual([...months.keys()], ["202612", "202701"]);
  assert.deepEqual([...months.get("202612")], [["10", "休"], ["11", "TEL"], ["20", "◎"], ["21", "×"]]);
  assert.deepEqual([...months.get("202701")], [["03", "休"], ["19", "◎"], ["20", "□"], ["25", "新"]]);
});

test("parseCalendar refuses an unrecognised fragment instead of claiming a closed day", () => {
  assert.throws(() => parseCalendar("<html><body>maintenance</body></html>"), /unexpected calendar response/);
});

const STOCK_PATH = "/CSP/imrCourseCalendar/ajaxCourseFullDateStock";
const CALENDAR_PATH = "/CSP/psi060/ajaxCalendar";

const seats = () =>
  new Response(card("カウンター", "/strJ000000002/yoyaku/reserve/20261220_1800_rpn2_cnod04_rsi1/"));
const calendar = () => new Response(CALENDAR_HTML);
const counts = (calls) => ({
  calendar: calls.filter((url) => url.startsWith(`https://www.hotpepper.jp${CALENDAR_PATH}`)).length,
  stock: calls.filter((url) => url.startsWith(`https://www.hotpepper.jp${STOCK_PATH}`)).length,
});

test("a closed or phone-only day is disabled without a per-time request", async () => {
  const shop = parseShop({ shop: "J000000001", course: "d04", times: ["18:00"] });
  const dates = ["2026-12-10", "2026-12-11", "2026-12-20"];
  const context = createContext();
  const { result, calls } = await against(
    (url) => (url.includes(CALENDAR_PATH) ? calendar() : seats()),
    async () => {
      // One watcher cycle checks its dates at once and shares one calendar read.
      const out = await Promise.all(
        dates.map((date) => availability({ ...shop, partySize: 2, timezone: "Asia/Tokyo" }, { date }, { context })),
      );
      return out.map((entry, i) => [dates[i], entry.status, entry.slots.length]);
    },
  );

  assert.deepEqual(result, [
    ["2026-12-10", "disabled", 0],
    ["2026-12-11", "disabled", 0],
    ["2026-12-20", "ok", 1],
  ]);
  assert.deepEqual(counts(calls), { calendar: 1, stock: 1 });
  assert.ok(calls[0].includes("ajaxCalendar?CDT=202612&RPN=2&RTM=&SP=J000000001"));
  assert.ok(calls[1].includes("RDT=20261220&"));

  // The next cycle reads the calendar afresh.
  const next = await against(calendar, () =>
    availability({ ...shop, partySize: 2, timezone: "Asia/Tokyo" }, { date: "2026-12-10" }, { context: createContext() }));
  assert.deepEqual(counts(next.calls), { calendar: 1, stock: 0 });
});

test("a rate-limited arrival-times page defers Hot Pepper", async () => {
  const shop = { ...parseShop({ shop: "J000000004", course: "d04" }), partySize: 2, timezone: "Asia/Tokyo" };
  const { result, calls } = await against(
    (url) => (url.includes(CALENDAR_PATH) ? calendar() : new Response("slow down", { status: 429 })),
    () => availability(shop, { date: "2026-12-20" }, { context: createContext() }).catch((err) => err),
  );
  assert.ok(calls.some((url) => url.endsWith("/strJ000000004/yoyaku/")));
  assert.equal(result.retryAfterMs, 600_000);
});

test("a failed calendar is shared by the rest of its cycle", async () => {
  const shop = { ...parseShop({ shop: "J000000003", course: "d04", times: ["18:00"] }), partySize: 2, timezone: "Asia/Tokyo" };
  const context = createContext();
  const { calls } = await against(
    () => new Response("throttled", { status: 429 }),
    async () => {
      for (const date of ["2026-12-10", "2026-12-11", "2026-12-20"]) {
        await assert.rejects(availability(shop, { date }, { context }), /429/);
      }
    },
  );
  assert.deepEqual(counts(calls), { calendar: 1, stock: 0 });
});

test("a day that may hold seats keeps its per-time requests, from one calendar read per month", async () => {
  const shop = parseShop({ shop: "J000000002", course: "d04", times: ["18:00", "19:00"] });
  const dates = ["2026-12-20", "2027-01-20", "2027-03-05"];
  const { result, calls } = await against(
    (url) => (url.includes(CALENDAR_PATH) ? calendar() : seats()),
    async () => {
      const out = [];
      const context = createContext();
      // One date at a time: the later ones must reuse what the first one cached.
      for (const date of dates) {
        out.push(await availability({ ...shop, partySize: 2, timezone: "Asia/Tokyo" }, { date, before: "19:00" }, { context }));
      }
      return out;
    },
  );

  assert.deepEqual(
    result.map((r) => r.slots.map((slot) => slot.seconds)),
    dates.map(() => [18 * 3600]),
  );
  // One course at chosen arrival times never proves a seat gone, and a date
  // the calendar does not mark is incomplete besides.
  assert.deepEqual(result.map((r) => r.coverage), ["filtered", "filtered", "partial"]);
  assert.equal(result[2].coverageDetail, "the day calendar has no mark for this date");
  // ◎ and □ are checked. Both months come from one answer; the last date falls
  // outside them and is checked anyway.
  assert.deepEqual(counts(calls), { calendar: 2, stock: 3 });
  for (const date of dates) {
    assert.ok(calls.some((url) => url.includes(`${STOCK_PATH}?`) && url.includes(`RDT=${date.replaceAll("-", "")}&`)));
  }
});

test("an unreadable calendar fails the date instead of guessing or falling back to per-time requests", async () => {
  const shop = parseShop({ shop: "J000000003", course: "d04", times: ["18:00"] });
  const cases = [
    [() => new Response("<html><body>maintenance</body></html>"), /unexpected calendar response/],
    [() => new Response("slow down", { status: 429 }), (err) => err.retryAfterMs === 600_000],
    // Hot Pepper's own backoff is a floor under a short Retry-After.
    [() => new Response("slow down", { status: 429, headers: { "retry-after": "0" } }), (err) => err.retryAfterMs === 600_000],
    [() => new Response("slow down", { status: 429, headers: { "retry-after": "900" } }), (err) => err.retryAfterMs === 900_000],
  ];
  for (const [respond, error] of cases) {
    const { calls } = await against(respond, () =>
      assert.rejects(
        availability({ ...shop, partySize: 2, timezone: "Asia/Tokyo" }, { date: "2026-12-20" }),
        error,
      ),
    );
    assert.deepEqual(counts(calls), { calendar: 1, stock: 0 });
  }
});

test("an unmarked day in a titled month is checked, partial, and alerts with the shop's own reserve page only", async () => {
  const shop = { ...parseShop({ shop: "J000000002", course: "d04", times: ["18:00"] }), partySize: 2, timezone: "Asia/Tokyo" };
  const foreign = () => new Response(card("カウンター", "https://reserve.example/strJ000000002/yoyaku/reserve/x/"));
  for (const [respond, url] of [
    [seats, "https://www.hotpepper.jp/strJ000000002/yoyaku/reserve/20261220_1800_rpn2_cnod04_rsi1/"],
    [foreign, null],
  ]) {
    const { result, calls } = await against(
      (req) => (req.includes(CALENDAR_PATH) ? calendar() : respond()),
      () => availability(shop, { date: "2026-12-09" }),
    );
    assert.equal(result.coverage, "partial");
    assert.deepEqual(result.slots.map((slot) => slot.url), [url]);
    assert.deepEqual(counts(calls), { calendar: 1, stock: 1 });
  }
});
