import fs from "node:fs";
// The 1.5 s request spacing costs no real time: the clock advances by every wait.
import "./clock.mjs";
import { logRequest } from "./http.mjs";

// Swaps fetch for synthetic Hot Pepper answers: the shop page's RTM select,
// the day calendar and the per-time seat cards. Nothing here is a capture: the
// markup follows test/hotpepper.test.mjs and docs/providers/api.md. Any other
// path or host answers 599.
// The caller creates this file and reads every CLI process's requests from it.
const logFile = process.env.SEATGOBLIN_TEST_HOTPEPPER_LOG;
if (logFile) fs.writeFileSync(logFile, "[]\n");

const response = (body, status = 200, type = "text/html") => new Response(body, { status, headers: { "content-type": type } });

const shopPage = (times) =>
  `<html><body><h1 class="shopName">private shop name canary</h1><p class="address">private address canary</p>` +
  `<select name="RPN" id="RPN"><option value="1">1</option></select>` +
  `<select name="RTM" id="RTM"><option value="">指定なし</option>${times.map((time) => `<option value="${time.replace(":", "")}">${time}</option>`).join("")}</select>` +
  `<a href="/strJ000000000/course_cnoprivate-course-canary/">private course canary</a></body></html>`;

const day = (number, mark) =>
  `<td class="copiousness"><div class="multiLineList"><p class="cellNumber">${number}</p>` +
  (mark ? `<p class="cellMarkDim lastChild">${mark}</p>` : `<p class="lastChild">&nbsp;</p>`) +
  `</div></td>`;
const month = (title, days) =>
  `<div class="calendarTitle"><p class="calendarTitleDay">${title.slice(0, 4)}年 ${Number(title.slice(4))}月</p></div>` +
  `<table class="calendarNumber"><tr>${days.map(([number, mark]) => day(number, mark)).join("")}</tr></table>`;

// Every calendar answer titles these two months, whatever month was asked for.
// The 10th is the shop's day off and the 11th phone-only; every other day listed may hold seats.
const CALENDAR =
  month("202612", [
    [10, "休"],
    [11, "TEL"],
    [19, "×"],
    [20, "◎"],
    [21, "□"],
  ]) +
  month("202701", [
    [19, "◎"],
    [20, "□"],
  ]);

const card = (seat, href) =>
  `<li><div class="seatInfo"><span class="seatTypeName">\n\t\t\t\t\t${seat}</span></div>` +
  `<div class="reservationBtnWrap"><a href="${href}" class="reservationBtn">予約する</a></div></li>`;
const reserve = (shop, params, seat) =>
  `/str${shop}/yoyaku/reserve/${params.get("RDT")}_${params.get("RTM")}_rpn${params.get("RPN")}_cno${params.get("CN")}_rsi${seat}/`;
const cards = (shop, params) =>
  response(`<ul class="reserveSeatList">${card("カウンター", reserve(shop, params, 1))}${card("テーブル", reserve(shop, params, 2))}</ul>`);
const NONE = `<div class="reserveSearchResultNone"><p class="seatListNotFoundTitle icnAlert">ご指定の条件でご予約できるお席が見つかりませんでした。</p></div>`;

// Synthetic shops, by id. Every shop's arrival times are 17:30, 18:00 and
// 19:00, and a stock answer holds two seat types at 18:00 and 19:00 and none
// at 17:30, unless a fault below says otherwise.
const SHOP = {
  open: "J000000001",
  empty: "J000000002",
  "malformed-times": "J000000010",
  "bad-time": "J000000011",
  "mixed-bad-time": "J000000014",
  "malformed-calendar": "J000000012",
  "malformed-seats": "J000000013",
  "page-error": "J000000020",
  "page-rate-limited": "J000000021",
  "page-missing": "J000000022",
  "page-network": "J000000023",
  challenge: "J000000024",
  "calendar-error": "J000000030",
  "calendar-rate-limited": "J000000031",
  "calendar-missing": "J000000032",
  "calendar-network": "J000000033",
  "seats-error": "J000000040",
  "seats-rate-limited": "J000000041",
  "seats-network": "J000000042",
  "foreign-link": "J000000050",
  "token-link": "J000000051",
  "malformed-link": "J000000052",
  "credential-link": "J000000053",
  "action-link": "J000000054",
  "path-token-link": "J000000055",
};
const TIMES = ["17:30", "18:00", "19:00"];

const pages = {
  [SHOP["malformed-times"]]: "<html><body><p>private no-times canary</p></body></html>",
  // A challenge page answers 200.
  [SHOP.challenge]: "<html><head><title>Just a moment...</title></head><body>private challenge canary</body></html>",
  [SHOP["bad-time"]]: shopPage(["2599", "18:00"]),
  [SHOP["mixed-bad-time"]]: shopPage(["1900", "180"]),
};

const fail = (status) => () => response(`private upstream detail ${status}`, status, "text/plain");
const network = () => {
  throw Object.assign(new TypeError("private network detail"), { code: "ECONNREFUSED" });
};

function answer(url) {
  const path = url.pathname;
  const params = url.searchParams;
  const shop = /^\/str(J\d{9})\/yoyaku\/$/.exec(path)?.[1] ?? params.get("SP");

  // The shop page, for its arrival times.
  if (!params.has("SP") && path.startsWith("/strJ")) {
    if (shop === SHOP["page-error"]) return fail(500)();
    if (shop === SHOP["page-rate-limited"]) return fail(429)();
    if (shop === SHOP["page-missing"]) return fail(404)();
    if (shop === SHOP["page-network"]) return network();
    return response(pages[shop] ?? shopPage(TIMES));
  }

  if (path === "/CSP/psi060/ajaxCalendar") {
    if (shop === SHOP["calendar-error"]) return fail(500)();
    if (shop === SHOP["calendar-rate-limited"]) return fail(429)();
    if (shop === SHOP["calendar-missing"]) return fail(404)();
    if (shop === SHOP["calendar-network"]) return network();
    if (shop === SHOP["malformed-calendar"]) return response("<html><body>private maintenance canary</body></html>");
    return response(CALENDAR);
  }

  if (path === "/CSP/imrCourseCalendar/ajaxCourseFullDateStock") {
    const time = params.get("RTM");
    // The 19:00 answer fails after the 18:00 one held seats.
    if (time === "1900") {
      if (shop === SHOP["seats-error"]) return fail(500)();
    }
    // The first answer of the day fails, so nothing after it is asked.
    if (shop === SHOP["seats-rate-limited"]) return fail(429)();
    if (shop === SHOP["seats-network"]) return network();
    if (shop === SHOP["malformed-seats"]) return response("<html><body>private seat canary</body></html>");
    if (shop === SHOP.empty || time === "1730") return response(NONE);
    if (shop === SHOP["foreign-link"])
      return response(card("カウンター", "https://reserve.example/yoyaku/reserve/private-foreign-link-canary/"));
    if (shop === SHOP["token-link"]) return response(card("カウンター", `${reserve(shop, params, 1)}?token=private-token-canary`));
    if (shop === SHOP["malformed-link"]) return response(card("カウンター", "https://[/yoyaku/reserve/private-malformed-link-canary"));
    if (shop === SHOP["credential-link"])
      return response(card("カウンター", `https://private-credential-canary@www.hotpepper.jp${reserve(shop, params, 1)}`));
    if (shop === SHOP["action-link"]) return response(card("カウンター", `/str${shop}/yoyaku/reserve/complete/private-action-canary`));
    if (shop === SHOP["path-token-link"]) return response(card("カウンター", `/str${shop}/yoyaku/reserve/private-path-token-canary/`));
    return cards(shop, params);
  }
  return response(JSON.stringify({ message: "forbidden request in read test" }), 599, "application/json");
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  logRequest(logFile, {
    at: Date.now(),
    method: options.method || "GET",
    host: url.hostname,
    path: url.pathname,
    query: [...url.searchParams],
    headers: Object.keys(options.headers || {}).map((name) => name.toLowerCase()),
    body: options.body ?? null,
    redirect: options.redirect ?? "follow",
  });
  return answer(url);
};
