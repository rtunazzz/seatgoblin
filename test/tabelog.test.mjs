import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import "./helpers/clock.mjs";
import { against, json } from "./helpers/http.mjs";
import { parseShopUrl, mapCalendar, mergeCalendars, vacancySlots, availability, createContext } from "../src/tabelog-client.mjs";

test("parseShopUrl accepts every locale and normalizes to the English page", () => {
  const expected = {
    url: "https://tabelog.com/en/tokyo/A1301/A130101/13277198/",
    rstId: "13277198",
  };
  for (const input of [
    "https://tabelog.com/tokyo/A1301/A130101/13277198/",
    "https://tabelog.com/en/tokyo/A1301/A130101/13277198/",
    "https://tabelog.com/cn/tokyo/A1301/A130101/13277198/?utm=1",
    "https://www.tabelog.com/kr/tokyo/A1301/A130101/13277198",
    "  https://tabelog.com/th/tokyo/A1301/A130101/13277198/#top  ",
  ]) {
    assert.deepEqual(parseShopUrl(input), expected, input);
  }
});

test("parseShopUrl rejects anything that is not a restaurant page", () => {
  assert.throws(() => parseShopUrl("https://tabelog.com/en/tokyo/"), /restaurant page/);
  assert.throws(() => parseShopUrl("13277198"), /not a Tabelog restaurant URL/);
  assert.throws(() => parseShopUrl("https://example.com/en/tokyo/A1301/A130101/13277198/"), /not a tabelog\.com URL/);
});

test("mapCalendar keys dates and keeps Tabelog's status code", () => {
  const days = mapCalendar([
    { year: 2026, month: 12, day: 9, available: 2, today: 1 },
    { year: 2026, month: 12, day: 10, available: 0 },
    { year: 2027, month: 1, day: 1, available: 4 },
    { year: "2027", month: 1, day: 2, available: 2 },
  ]);
  assert.equal(days.size, 3);
  assert.equal(days.get("2026-12-09"), 2);
  assert.equal(days.get("2026-12-10"), 0);
  assert.equal(days.get("2027-01-01"), 4);
});

test("an unreadable date status stays unknown through the merge, and only that date is affected", () => {
  // An unreadable status must not read as "not bookable": an empty answer that marks seen seats gone.
  const en = mapCalendar([
    { year: 2026, month: 12, day: 9, available: "2" },
    { year: 2026, month: 12, day: 10 },
    { year: 2026, month: 12, day: 11, available: 0 },
  ]);
  assert.equal(en.get("2026-12-09"), null);
  assert.equal(en.get("2026-12-10"), null);
  assert.equal(en.get("2026-12-11"), 0);
  const ja = mapCalendar([
    { year: 2026, month: 12, day: 9, available: 0 },
    { year: 2026, month: 12, day: 10, available: 2 },
    { year: 2026, month: 12, day: 11, available: "x" },
  ]);
  const days = mergeCalendars(en, ja);
  assert.equal(days.get("2026-12-09"), null, "a readable 'closed' cannot outvote an unreadable side");
  assert.equal(days.get("2026-12-10"), 2, "either side's seats still count");
  assert.equal(days.get("2026-12-11"), null);
});

test("vacancySlots maps a slot time to local seconds, an epoch, and an absolute URL", () => {
  const slots = vacancySlots(
    {
      members: 2,
      base_date: { year: 2026, month: 12, day: 20, dow: "Sun" },
      selection: {
        0: { time: "12:00", url: "/en/booking/form_course/new?member=2&rcd=1&visit_date=20261220&visit_time=1200" },
        1: { time: "18:30", url: "/en/booking/form_course/new?member=2&rcd=1&visit_date=20261220&visit_time=1830" },
      },
    },
    "2026-12-20",
    2,
    "Asia/Tokyo",
  );

  assert.deepEqual(
    slots.map((slot) => [slot.seconds, slot.meal]),
    [
      [12 * 3600, null],
      [18 * 3600 + 30 * 60, null],
    ],
  );
  // 12:00 in Tokyo is 03:00 UTC.
  assert.equal(slots[0].epoch, Date.UTC(2026, 11, 20, 3, 0) / 1000);
  assert.equal(slots[0].url, "https://tabelog.com/en/booking/form_course/new?member=2&rcd=1&visit_date=20261220&visit_time=1200");
});

test("vacancySlots treats an empty selection as no open times", () => {
  assert.deepEqual(vacancySlots({ members: 1, selection: {} }, "2026-12-20", 1, "Asia/Tokyo"), []);
});

test("vacancySlots rejects malformed entries instead of filtering them into a no-seat answer", () => {
  for (const selection of [
    { 0: null },
    { 0: [] },
    { 0: {} },
    { 0: { time: null } },
    { 0: { time: "not-a-time" } },
    { 0: { time: "18:99" } },
    { 0: { time: "24:00" } },
    { 0: { time: "18:00" }, 1: {} },
  ]) {
    assert.throws(
      () => vacancySlots({ members: 1, selection }, "2026-12-20", 1, "Asia/Tokyo"),
      /unexpected vacancy payload/,
      JSON.stringify(selection),
    );
  }
});

test("vacancySlots refuses a response that does not echo the request", () => {
  assert.throws(() => vacancySlots({ members: 4, selection: {} }, "2026-12-20", 2, "Asia/Tokyo"), /unexpected vacancy payload/);
  assert.throws(() => vacancySlots({ base_date: {}, members: 2 }, "2026-12-20", 2, "Asia/Tokyo"), /unexpected vacancy payload/);
});

test("a saved session rides along on the availability requests", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, opts = {}) => {
    seen.push({ url, cookie: opts.headers?.Cookie });
    return json(
      String(url).includes("initial_vacancy")
        ? { date_with_status: { dateList: [{ year: 2026, month: 12, day: 20, available: 2 }] } }
        : { members: 1, selection: { 0: { time: "18:00", url: "/en/booking/form_course/new?member=1" } } },
    );
  });

  await withSession(
    async (dir) => {
      const slots = await availability(
        { url: "https://tabelog.com/en/tokyo/A1301/A130101/1/", shop: "session-test", partySize: 1 },
        { date: "2026-12-20" },
        { dir },
      );
      assert.equal(slots.status, "ok");
      assert.equal(slots.slots.length, 1);
      assert.equal(seen.length, 3);
      for (const request of seen) assert.match(request.cookie, /SID=abc123/);
    },
    { SID: "abc123" },
  );
});

test("a corrupt session fails every check until it is repaired", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) =>
    json(String(url).includes("initial_vacancy") ? { date_with_status: { dateList: [] } } : { members: 1, selection: {} }),
  );
  await withSession(async (dir) => {
    const file = path.join(dir, "tabelog.session.json");
    fs.writeFileSync(file, "{not json sg-secret-cookie");
    const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/9/", shop: "corrupt-session", partySize: 1 };
    const named = (err) => err.message.includes(file) && !err.message.includes("sg-secret-cookie");
    for (let i = 0; i < 2; i++) await assert.rejects(() => availability(shop, { date: "2026-12-20" }, { dir }), named);
    fs.rmSync(file);
    await availability(shop, { date: "2026-12-20" }, { dir });
  }, null);
});

test("two config directories in one process keep their own cookies", async (t) => {
  const seen = [];
  let asking;
  t.mock.method(globalThis, "fetch", async (url, opts = {}) => {
    seen.push({ asking, cookie: opts.headers?.Cookie || "" });
    // Each answer sets a cookie named after the directory that asked.
    return json(
      String(url).includes("initial_vacancy")
        ? { date_with_status: { dateList: [{ year: 2026, month: 12, day: 20, available: 2 }] } }
        : { members: 1, selection: { 0: { time: "18:00" } } },
      200,
      { "set-cookie": `seen_${asking}=1; Path=/` },
    );
  });

  await withSession(
    (one) =>
      withSession(
        async (two) => {
          const dirs = { one, two };
          for (const name of ["one", "two", "one", "two"]) {
            asking = name;
            const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/11/", shop: "two-dirs", partySize: 1 };
            assert.equal((await availability(shop, { date: "2026-12-20" }, { dir: dirs[name] })).slots.length, 1);
          }
          const other = { one: "two", two: "one" };
          for (const { asking: name, cookie } of seen) {
            assert.match(cookie, new RegExp(`SID=${name}`), cookie);
            assert.doesNotMatch(cookie, new RegExp(`${other[name]}`), cookie);
          }
          assert.ok(seen.some(({ cookie }) => /seen_one/.test(cookie)) && seen.some(({ cookie }) => /seen_two/.test(cookie)));
        },
        { SID: "two" },
      ),
    { SID: "one" },
  );
});

test("one cycle's calendar read with a session is not another config's answer", async (t) => {
  const calendars = [];
  t.mock.method(globalThis, "fetch", async (url, opts = {}) => {
    if (String(url).includes("initial_vacancy")) {
      calendars.push(opts.headers?.Cookie || "");
      return json({ date_with_status: { dateList: [{ year: 2026, month: 12, day: 20, available: 2 }] } });
    }
    return json({ members: 1, selection: {} });
  });

  await withSession(
    (one) =>
      withSession(
        async (two) => {
          const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/12/", shop: "shared-cycle", partySize: 1 };
          const context = createContext();
          for (const dir of [one, two, one, undefined]) await availability(shop, { date: "2026-12-20" }, { context, dir });
          // Each config's session reads the calendar once (both paths); the anonymous read reads its own.
          assert.equal(calendars.length, 6);
          assert.deepEqual(
            calendars.map((cookie) => /SID=(\w+)/.exec(cookie)?.[1] ?? null),
            ["one", "one", "two", "two", null, null],
          );
        },
        { SID: "two" },
      ),
    { SID: "one" },
  );
});

test("a rejected session is dropped instead of blocking the watch", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, opts = {}) => {
    const cookie = opts.headers?.Cookie || "";
    seen.push({ url: String(url), cookie });
    if (String(url).includes("/en/tokyo/")) return new Response("<html></html>", { status: 200 });
    if (/SID=stale/.test(cookie)) return new Response("throttled", { status: 403 });
    return json(
      String(url).includes("initial_vacancy")
        ? { date_with_status: { dateList: [{ year: 2026, month: 12, day: 20, available: 2 }] } }
        : { members: 1, selection: { 0: { time: "18:00", url: "/en/booking/form_course/new?member=1" } } },
    );
  });

  await withSession(
    async (dir) => {
      const slots = await availability(
        { url: "https://tabelog.com/en/tokyo/A1301/A130101/2/", shop: "stale-session-test", partySize: 1 },
        { date: "2026-12-20" },
        { dir },
      );
      assert.equal(slots.status, "ok");
      assert.equal(slots.slots.length, 1);
      assert.ok(
        seen.some((r) => !r.cookie),
        "should retry without the rejected cookies",
      );
    },
    { SID: "stale" },
  );
});

// A Tabelog API whose English calendar, Japanese calendar, or Japanese
// vacancy call may fail; the English vacancy answers `english`, the Japanese `japanese`.
function partialTabelog({ failEnglishCalendar = false, failJapaneseVacancy = false, japanese = {}, japaneseStatus = 1 } = {}) {
  return (url) => {
    const english = url.includes("/en/booking/");
    if (url.includes("initial_vacancy")) {
      if (english && failEnglishCalendar) return json("unavailable", 500);
      return json({ date_with_status: { dateList: [{ year: 2026, month: 12, day: 30, available: english ? 1 : japaneseStatus }] } });
    }
    if (!english && failJapaneseVacancy) return json("unavailable", 500);
    return json({ members: 1, selection: english ? {} : japanese });
  };
}

// A config directory for one test, with a saved session unless `cookies` is null.
async function withSession(run, cookies = { SID: "test" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-tabelog-"));
  if (cookies) fs.writeFileSync(path.join(dir, "tabelog.session.json"), JSON.stringify({ cookies }));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a failed Japanese fallback makes an empty English vacancy incomplete", async () => {
  await withSession(async (dir) => {
    const { result } = await against(partialTabelog({ failJapaneseVacancy: true }), () =>
      availability(
        { url: "https://tabelog.com/en/tokyo/A1301/A130101/5/", shop: "ja-fallback-failure", partySize: 1 },
        { date: "2026-12-30" },
        { dir },
      ),
    );
    assert.deepEqual(result.slots, []);
    assert.equal(result.coverage, "partial");
    assert.match(result.coverageDetail, /Japanese vacancy fallback failed: .*500/);
  });
});

test("a failed calendar makes an otherwise empty vacancy incomplete, and keeps a fallback positive", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/6/", shop: "partial-calendar", partySize: 1 };
  const { result: empty } = await against(partialTabelog({ failEnglishCalendar: true }), () => availability(shop, { date: "2026-12-30" }));
  assert.equal(empty.coverage, "partial");
  assert.deepEqual(empty.slots, []);
  assert.match(empty.coverageDetail, /^English calendar request failed/);

  await withSession(async (dir) => {
    const { result } = await against(
      partialTabelog({ failEnglishCalendar: true, japanese: { 0: { time: "18:00", url: "/booking/form_course/new?member=1" } } }),
      () => availability({ ...shop, shop: "partial-calendar-positive" }, { date: "2026-12-30" }, { dir }),
    );
    assert.equal(result.slots.length, 1);
    assert.equal(result.coverage, "partial");
  });
});

test("the calendar decides a date: listed and not bookable is empty, unlisted is disabled", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/7/", shop: "calendar-authority", partySize: 1 };
  const respond = (url) =>
    json(
      url.includes("initial_vacancy")
        ? { date_with_status: { dateList: [{ year: 2026, month: 12, day: 30, available: 0 }] } }
        : { members: 1, selection: {} },
    );
  const { result: full, calls } = await against(respond, () => availability(shop, { date: "2026-12-30" }));
  assert.deepEqual(full, { status: "ok", slots: [] }, "a sold-out day is a complete empty answer");
  assert.equal(calls.filter((url) => url.includes("find_vacancy")).length, 0);
  const { result: beyond } = await against(respond, () => availability(shop, { date: "2027-06-30" }));
  assert.deepEqual(beyond, { status: "disabled", slots: [] });
});

test("an unreadable far-off date fails only a check of that date", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/9/", shop: "odd-date", partySize: 1 };
  const respond = (url) =>
    json(
      url.includes("initial_vacancy")
        ? {
            date_with_status: {
              dateList: [
                { year: 2026, month: 12, day: 30, available: 0 },
                { year: 2027, month: 2, day: 1, available: null },
              ],
            },
          }
        : { members: 1, selection: {} },
    );
  const { result: watched } = await against(respond, () => availability(shop, { date: "2026-12-30" }));
  assert.deepEqual(watched, { status: "ok", slots: [] });
  const { result: odd } = await against(respond, () =>
    availability(shop, { date: "2027-02-01" }).then(
      () => "no error",
      (err) => err.message,
    ),
  );
  assert.match(odd, /unexpected calendar payload/);
});

test("an empty English vacancy the Japanese calendar contradicts is incomplete without a session", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/8/", shop: "no-session", partySize: 1 };
  const { result } = await against(partialTabelog(), () => availability(shop, { date: "2026-12-30" }));
  assert.deepEqual(result.slots, []);
  assert.equal(result.coverage, "partial");
  assert.match(result.coverageDetail, /no session/);
});

test("an empty English vacancy is incomplete when the Japanese status cannot be read", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/10/", shop: "ja-unreadable", partySize: 1 };
  const { result } = await against(partialTabelog({ japaneseStatus: null }), () => availability(shop, { date: "2026-12-30" }));
  assert.deepEqual(result.slots, []);
  assert.equal(result.coverage, "partial");
});

test("one cycle reads the calendar once for every target date; the next cycle reads it again", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/4/", shop: "cycle-test", partySize: 1 };
  const respond = (url) =>
    json(
      url.includes("initial_vacancy")
        ? { date_with_status: { dateList: [20, 21].map((day) => ({ year: 2026, month: 12, day, available: 2 })) } }
        : { members: 1, selection: {} },
    );
  const calendars = (calls) => calls.filter((url) => url.includes("initial_vacancy")).length;

  const context = createContext();
  const cycle = await against(respond, () =>
    Promise.all(["2026-12-20", "2026-12-21"].map((date) => availability(shop, { date }, { context }))),
  );
  // The English and the Japanese calendar, once each, then one vacancy call per date.
  assert.equal(calendars(cycle.calls), 2);
  assert.equal(cycle.calls.length, 4);
  const next = await against(respond, () => availability(shop, { date: "2026-12-20" }, { context: createContext() }));
  assert.equal(calendars(next.calls), 2);
});

test("a failed calendar is shared by the rest of its cycle", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/5/", shop: "cycle-fail-test", partySize: 1 };
  const respond = () => new Response("throttled", { status: 429 });
  const calendars = (calls) => calls.filter((url) => url.includes("initial_vacancy")).length;

  const one = await against(respond, () => availability(shop, { date: "2026-12-20" }).catch(() => {}));
  const context = createContext();
  const cycle = await against(respond, async () => {
    // One shop's jobs run back to back, so the later ones see a settled failure.
    for (const date of ["2026-12-20", "2026-12-21", "2026-12-22"]) {
      await assert.rejects(availability(shop, { date }, { context }));
    }
  });
  assert.equal(calendars(one.calls), 2);
  assert.equal(calendars(cycle.calls), 2);
});

test("mergeCalendars takes a date as bookable when either path says so", () => {
  const en = new Map([
    ["a", 2],
    ["b", 0],
    ["c", 3],
    ["d", 0],
  ]);
  const ja = new Map([
    ["a", 1],
    ["b", 2],
    ["c", 2],
    ["e", 0],
  ]);
  assert.deepEqual(
    [...mergeCalendars(en, ja)],
    [
      ["a", 2],
      ["b", 2],
      ["c", 2],
      ["d", 0],
      ["e", 0],
    ],
  );
  assert.deepEqual([...mergeCalendars(new Map([["x", 4]]), new Map([["x", 0]]))], [["x", 4]]);
});

test("a session lets the Japanese vacancy call fill a date the English path left empty", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    seen.push(u);
    const ja = !u.includes("/en/booking/");
    if (u.includes("initial_vacancy")) {
      return json({ date_with_status: { dateList: [{ year: 2026, month: 12, day: 30, available: 1 }] } });
    }
    const selection = ja
      ? { 0: { time: "18:00", url: "/booking/form_course/new?member=1&rcd=1&visit_date=20261230&visit_time=1800" } }
      : {};
    return json({ members: 1, selection });
  });

  await withSession(
    async (dir) => {
      const result = await availability(
        { url: "https://tabelog.com/en/tokyo/A1301/A130101/3/", shop: "ja-fallback-test", partySize: 1 },
        { date: "2026-12-30" },
        { dir },
      );
      assert.equal(result.status, "ok");
      assert.equal(result.slots.length, 1);
      assert.equal(result.slots[0].seconds, 18 * 3600);
      assert.ok(seen.some((u) => !u.includes("/en/") && u.includes("find_vacancy")));
    },
    { SID: "live" },
  );
});

test("a rate-limited warm-up defers Tabelog like a rate-limited calendar", async () => {
  await withSession(async (dir) => {
    const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/10/", shop: "warm-limited", partySize: 1 };
    // The calendar is blocked, so the read warms the restaurant page, which is rate limited.
    const { result } = await against(
      (url) => new Response("no", { status: url.includes("initial_vacancy") ? 403 : 429 }),
      () => availability(shop, { date: "2026-12-30" }, { dir }).catch((err) => err),
    );
    assert.equal(result.retryAfterMs, 600_000);
  }, null);
});

test("a shop without a config directory keeps no cookie, and a refusal is not re-warmed", async () => {
  const shop = { url: "https://tabelog.com/en/tokyo/A1301/A130101/9/", shop: "anonymous", partySize: 1 };
  // Both date lists are refused, and the refusal carries a cookie.
  const { result, calls } = await against(
    () => new Response("access concentrated", { status: 403, headers: { "set-cookie": "__cf_bm=cloudflare; Path=/" } }),
    () => availability(shop, { date: "2026-12-30" }).catch((err) => err),
    (url, init) => ({ url: String(url), cookie: init.headers.Cookie ?? null }),
  );
  assert.match(result.message, /blocked by Tabelog/);
  assert.deepEqual(
    calls.map((call) => [new URL(call.url).pathname, call.cookie]),
    [
      ["/en/booking/calendar/initial_vacancy", null],
      ["/booking/calendar/initial_vacancy", null],
    ],
  );
});
