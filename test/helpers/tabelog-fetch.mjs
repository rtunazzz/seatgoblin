import fs from "node:fs";
// The calendar's 1.5 s spacing costs no real time: the clock advances by every wait.
import "./clock.mjs";
import { json, logRequest } from "./http.mjs";

// Swaps fetch for Tabelog's captured keyword suggestions, listings and
// restaurant page (test/fixtures/tabelog-*), and for synthetic calendar and
// vacancy answers, so no test reaches the network. The listing and detail
// fixtures are trimmed captures; every other answer is derived from them here.
// Any other path or host answers 599.
const suggest = (name) => JSON.parse(fs.readFileSync(new URL(`../fixtures/tabelog-suggest-${name}.json`, import.meta.url), "utf8"));
const page = (name) => fs.readFileSync(new URL(`../fixtures/tabelog-${name}.html`, import.meta.url), "utf8");
// The caller creates this file and reads every CLI process's requests from it.
const logFile = process.env.SEATGOBLIN_TEST_TABELOG_LOG;
if (logFile) fs.writeFileSync(logFile, "[]\n");

const AREA = "/en/tokyo/A1301/A130101";
const VENUE_URL = `${AREA}/13300481/`;

const response = (body, status = 200, type = "text/html") => new Response(body, { status, headers: { "content-type": type } });
const swap = (html, from, to) => {
  if (!html.includes(from)) throw new Error(`the listing fixture no longer holds ${from}`);
  return html.replace(from, to);
};

// A listing answers by its keyword or by its cuisine path, so each case is one request URL.
const NEXT_ITEM = /<li class="c-pagination__item">\s*<a class="c-pagination__arrow c-pagination__arrow--next"[^>]*>Next 20<\/a>\s*<\/li>/;
const CHIP =
  /<li class="list-condition__condition-item">\s*<a class="list-condition__condition-target" href="https:\/\/tabelog.com\/en\/tokyo\/A1301\/A130101\/rstLst\/\?SrtT=rt" rel="nofollow">sushi<\/a>\s*<\/li>/;
const CARD = '<div class="list-rst js-bookmark js-rst-cassette-wrap"';
const cardBounds = (html) => [...html.matchAll(/<div class="list-rst js-bookmark js-rst-cassette-wrap"/g)].map((match) => match.index);

const second = page("listing-keyword-2");
const COUNT =
  /<span class="c-page-count__num"><strong>\d+<\/strong><\/span>～<span class="c-page-count__num"><strong>\d+<\/strong><\/span><span class="c-page-count__line">／<\/span><span class="c-page-count__num"><strong>\d+<\/strong>/;
const PAGE_NUMBERS = /<ul class="c-pagination__list">[\s\S]*?<\/ul>/;
// A page read as the last one for the page asked for: its count runs from
// where that page starts to its last card, and its pagination ends there,
// without a next-page item. Its page links keep the form of the page's own.
const last = (html, pageNumber) => {
  const link = /href="([^"]+)" rel="next"/.exec(html)?.[1];
  if (!link || !COUNT.test(html) || !PAGE_NUMBERS.test(html))
    throw new Error("the listing fixture no longer holds its count, pagination or next-page link");
  const from = (pageNumber - 1) * 20 + 1;
  const to = from + cardBounds(html).length - 1;
  const pageLink = (page) => link.replace(/(\d+)\/(\?|$)/, (_match, _number, end) => `${page}/${end}`);
  const number = (page) =>
    page === pageNumber
      ? `<strong class="c-pagination__num is-current">${page}</strong>`
      : `<a href="${pageLink(page)}" class="c-pagination__num">${page}</a>`;
  return html
    .replace(COUNT, (found) => {
      const values = [from, to, to];
      return found.replace(/\d+(?=<\/strong>)/g, () => String(values.shift()));
    })
    .replace(PAGE_NUMBERS, () =>
      [
        '<ul class="c-pagination__list">',
        ...(pageNumber > 1
          ? [
              `<li class="c-pagination__item"><a class="c-pagination__arrow c-pagination__arrow--prev" href="${pageLink(pageNumber - 1)}">Previous 20</a></li>`,
            ]
          : []),
        ...Array.from({ length: pageNumber }, (_, page) => `<li class="c-pagination__item">${number(page + 1)}</li>`),
        "</ul>",
      ].join("\n"),
    );
};
// The keyword page as the plain area listing: no keyword in its links or filters.
const area = (html) => html.replaceAll("?SrtT=rt&amp;sw=sushi", "?SrtT=rt").replaceAll("?SrtT=rt&sw=sushi", "?SrtT=rt").replace(CHIP, "");
// The plain area listing as the cuisine listing: its filter links are the
// cuisine listing's, and every other listing link gets the cuisine path
// instead of the sort parameter, which a cuisine listing has none of.
const withCuisine = (html) =>
  html
    .replace('href="https://tabelog.com/en/rstLst/2/?SrtT=rt"', 'href="https://tabelog.com/en/rstLst/sushi/"')
    .replace(
      'href="https://tabelog.com/en/tokyo/A1301/A130101/rstLst/2/?SrtT=rt"',
      'href="https://tabelog.com/en/tokyo/A1301/A130101/rstLst/"',
    )
    .replace(/A130101\/rstLst\/(\d+\/)?\?SrtT=rt/g, "A130101/rstLst/sushi/$1");
// The link of the next-page item, rewritten by `change`.
const nextLink = (html, change) => html.replace(NEXT_ITEM, (item) => change(item));
// A listing page for the keyword it names as applied and links onward for, so
// only the page's own fault refuses it.
const faulty = (name, html) => html.replace('rel="nofollow">sushi</a>', `rel="nofollow">${name}</a>`).replaceAll("sw=sushi", `sw=${name}`);
const first = page("listing-keyword");
const at = cardBounds(first);
const card = (index) => first.slice(at[index], at[index + 1] ?? first.indexOf('<div class="list-pagenation">'));
const distinct = (index, n) => card(index).replaceAll(/13188186|13024076|13300481/g, String(14000000 + n));
// The captures are trimmed to a few cards. Normal non-final responses expand
// them to Tabelog's full 20-card block, with distinct restaurant ids and a
// matching count; the raw captures remain available for malformed responses.
const fullPage = (html, pageNumber, total = 191) => {
  const bounds = cardBounds(html);
  const end = html.indexOf('<div class="list-pagenation">');
  if (!bounds.length || end < 0 || !COUNT.test(html)) throw new Error("the listing fixture no longer holds cards, pagination or a count");
  const originals = bounds.map((at, index) => html.slice(at, bounds[index + 1] ?? end));
  const extras = Array.from({ length: 20 - originals.length }, (_, index) => {
    const source = originals[index % originals.length];
    const id = /data-rst-id="(\d+)"/.exec(source)?.[1];
    if (!id) throw new Error("the listing fixture no longer holds restaurant ids");
    return source.replaceAll(id, String(14100000 + pageNumber * 100 + index));
  });
  const from = (pageNumber - 1) * 20 + 1;
  return `${html.slice(0, bounds[0])}${[...originals, ...extras].join("")}${html.slice(end)}`.replace(COUNT, (found) => {
    const values = [from, from + 19, total];
    return found.replace(/\d+(?=<\/strong>)/g, () => String(values.shift()));
  });
};
const broken = (name) => faulty(name, listings[name](fullPage(first, 1)));
const listings = {
  "malformed-no-count": (html) => html.replace(/<div class="c-page-count">[\s\S]*?<\/div>/, ""),
  "malformed-count-mismatch": (html) => swap(html, "<strong>191</strong>", "<strong>3</strong>"),
  "malformed-oversized": (html) =>
    swap(html, card(2), [...Array(19)].map((_, n) => distinct(2, n)).join("")).replace("<strong>3</strong>", "<strong>21</strong>"),
  "malformed-duplicate": (html) => swap(html, card(2), card(1)),
  "malformed-no-cards": (html) => html.replace(/<div class="list-rst js-bookmark[\s\S]*?(?=<div class="list-pagenation">)/, ""),
  "malformed-more-without-next": (html) => html.replace(NEXT_ITEM, ""),
  "malformed-next-without-more": (html) => {
    const at = html.lastIndexOf("</ul>");
    return `${html.slice(0, at)}<li class="c-pagination__item"><a href="https://tabelog.com/en/tokyo/A1301/A130101/rstLst/3/?SrtT=rt&amp;sw=sushi" rel="next">Next 20</a></li>${html.slice(at)}`;
  },
  "malformed-foreign-next": (html) => nextLink(html, (item) => swap(item, "https://tabelog.com/", "https://tabelog.example/")),
  "malformed-other-area-next": (html) => nextLink(html, (item) => swap(item, "A130101/rstLst/2/", "A130103/rstLst/2/")),
  "malformed-skip-next": (html) => nextLink(html, (item) => swap(item, "rstLst/2/", "rstLst/3/")),
  "malformed-dropped-keyword": (html) => html.replace(CHIP, ""),
  "malformed-card-url": (html) =>
    swap(
      html,
      'data-detail-url="https://tabelog.com/en/tokyo/A1301/A130101/13188186/"',
      'data-detail-url="https://tabelog.com/en/tokyo/A1301/A130101/13188187/"',
    ),
  "malformed-card-budget": (html) => swap(html, "JPY 60,000 - JPY 79,999", "private budget canary"),
  // Tabelog's budget scale is open at both ends, and an unrated restaurant shows "-".
  "open-ended": (html) =>
    swap(
      swap(swap(html, "JPY 60,000 - JPY 79,999", "JPY 100,000 -"), "JPY 50,000 - JPY 59,999", "- JPY 999"),
      '<span class="c-rating__val c-rating__val--strong list-rst__rating-val">4.62</span>',
      '<span class="c-rating__val c-rating__val--strong list-rst__rating-val">-</span>',
    ),
  "malformed-card-rating": (html) =>
    swap(
      html,
      '<span class="c-rating__val c-rating__val--strong list-rst__rating-val">4.62</span>',
      '<span class="c-rating__val c-rating__val--strong list-rst__rating-val">private rating canary</span>',
    ),
};
// What the second page answers for a keyword whose pages do not follow from
// the first one.
const seconds = {
  // The first page again.
  stale: () => faulty("stale", first),
  // A next-page link that skips a page, and one that does not leave the page it is on.
  "skip-next": (html) => nextLink(html, (item) => swap(item, "rstLst/3/", "rstLst/4/")),
  "same-next": (html) => nextLink(html, (item) => swap(item, "rstLst/3/", "rstLst/2/")),
  // The result count of a later page.
  "ahead-range": (html) => swap(html, "<strong>21</strong>", "<strong>41</strong>"),
};

const detail = page("detail");
const CANONICAL = '<link href="https://tabelog.com/en/tokyo/A1301/A130101/13300481/" rel="canonical" />';
const details = {
  // The page must be the restaurant asked for, by its canonical link, its JSON-LD and its name.
  13000001: () => swap(detail, CANONICAL, '<link href="https://tabelog.com/en/tokyo/A1301/A130101/13000099/" rel="canonical" />'),
  13000002: () =>
    detail.replace(
      '{"@context":"http://schema.org","@type":"Restaurant","@id":"https://tabelog.com/en/tokyo/A1301/A130101/13300481/"',
      '{"@context":"http://schema.org","@type":"Restaurant","@id":"https://tabelog.com/en/tokyo/A1301/A130101/13000002/"',
    ),
  13000003: () =>
    swap(
      detail,
      '<div class="rstinfo-table__name-wrap"><span>Sushi Ikkou</span>',
      '<div class="rstinfo-table__name-wrap"><span>private other restaurant canary</span>',
    ),
  13000004: () =>
    swap(
      detail,
      "</head>",
      `${detail.slice(detail.indexOf('{"@context":"http://schema.org"'), detail.indexOf("</script>"))}</script></head>`,
    ),
  13000005: () => swap(detail, '"aggregateRating":{"@type":"AggregateRating"', '"aggregateRating":"private rating canary"'),
  13000006: () => swap(detail, "<em>JPY 60,000 - JPY 79,999</em>", "<em>private budget canary</em>"),
  13000007: () => response("<html>private upstream detail</html>", 500),
  13000008: () => response("<html>private rate-limit detail</html>", 429),
  13000009: () => response("<html>private blocked page</html>", 403),
  13000010: () => response("<html><head><title>Just a moment...</title></head><body>private challenge canary</body></html>"),
  13000011: () => new Response(null, { status: 302, headers: { location: "https://tabelog.com/en/tokyo/A1301/A130101/13300481/" } }),
  13000012: () => {
    throw Object.assign(new TypeError("private network detail"), { code: "ECONNREFUSED" });
  },
  13000013: () => detail.replace(CANONICAL, ""),
  13000014: () => swap(detail, '"latitude":35.66950157834758', '"latitude":350.66950157834758'),
};

// Synthetic calendars. A date is asked for on the English vacancy path only.
const DATE = { year: 2026, month: 12, day: 20 };
const calendar = (status) => ({
  date_with_status: {
    dateList: [
      { ...DATE, available: status },
      { year: 2026, month: 12, day: 21, available: 0 },
    ],
  },
});
const SLOT = (time, extra = {}) => [
  `/en/booking/form_course/new?member=2&rcd=1&visit_date=20261220&visit_time=${time.replace(":", "")}`,
  { time, ...extra },
];
const VACANCY = {
  members: 2,
  base_date: { ...DATE, dow: "Sun" },
  selection: Object.fromEntries(
    [SLOT("11:00"), SLOT("17:30"), SLOT("18:00"), SLOT("20:00", { hash: "private vacancy canary" })].map(([url, slot]) => [url, slot]),
  ),
};
const refused = (status, body) => () => json(body, status);
const SHOP = {
  open: 13000101,
  beyond: 13000102,
  soldout: 13000103,
  "partial-slots": 13000104,
  "partial-empty": 13000105,
  "malformed-calendar": 13000106,
  "malformed-vacancy": 13000107,
  "other-party": 13000108,
  "vacancy-blocked": 13000109,
  "vacancy-rate-limited": 13000110,
  "vacancy-network": 13000111,
  blocked: 13000112,
  "calendar-rate-limited": 13000113,
};
// A vacancy answer echoes the party it was asked for.
const vacancy = (party) => ({ ...VACANCY, members: Number(party) });
const calendars = {
  [SHOP.open]: { en: () => calendar(2), ja: () => calendar(2), vacancy },
  // Outside the calendar: the date is not listed at all.
  [SHOP.beyond]: {
    en: () => ({ date_with_status: { dateList: [{ year: 2026, month: 12, day: 21, available: 2 }] } }),
    ja: () => ({ list: [{ year: 2026, month: 12, day: 21, available: 2 }] }),
    vacancy,
  },
  // Listed, and not bookable on either date list.
  [SHOP.soldout]: { en: () => calendar(0), ja: () => calendar(0), vacancy },
  [SHOP["partial-slots"]]: { en: refused(500, "private calendar detail"), ja: () => calendar(2), vacancy },
  // The English date list says no and the Japanese one says yes; the English times are empty.
  [SHOP["partial-empty"]]: { en: () => calendar(0), ja: () => calendar(2), vacancy: (party) => ({ ...vacancy(party), selection: {} }) },
  [SHOP["malformed-calendar"]]: { en: () => ({ date_with_status: {} }), ja: () => ({ date_with_status: {} }), vacancy },
  [SHOP["malformed-vacancy"]]: {
    en: () => calendar(2),
    ja: () => calendar(2),
    vacancy: () => ({ ...VACANCY, selection: { 0: { url: "private vacancy canary" } } }),
  },
  // A party other than the one asked for: the answer is not for this request.
  [SHOP["other-party"]]: { en: () => calendar(2), ja: () => calendar(2), vacancy: () => vacancy(4) },
  [SHOP["vacancy-blocked"]]: { en: () => calendar(2), ja: () => calendar(2), vacancy: () => response("access concentrated", 403) },
  [SHOP["vacancy-rate-limited"]]: {
    en: () => calendar(2),
    ja: () => calendar(2),
    vacancy: () => response("private rate-limit detail", 429),
  },
  [SHOP["vacancy-network"]]: {
    en: () => calendar(2),
    ja: () => calendar(2),
    vacancy: () => {
      throw Object.assign(new TypeError("private network detail"), { code: "ECONNREFUSED" });
    },
  },
  // The refusal carries a cookie, which an anonymous read must not keep.
  [SHOP.blocked]: {
    en: () => new Response("access concentrated", { status: 403, headers: { "set-cookie": "__cf_bm=private cloudflare canary; Path=/" } }),
    ja: () => response("access concentrated", 403),
    vacancy,
  },
  [SHOP["calendar-rate-limited"]]: {
    en: () => response("private rate-limit detail", 429),
    ja: () => response("private rate-limit detail", 429),
    vacancy,
  },
};

const suggests = {
  sushi: suggest("sushi"),
  tokyo: suggest("tokyo"),
  empty: [],
  "malformed-object": { message: "private suggest detail" },
  "malformed-null-row": [null],
  "malformed-id": [
    { name: "Private", datatype: "AreaRestaurant", id_in_datatype: "private id canary", url: `https://tabelog.com${VENUE_URL}` },
  ],
  "malformed-url": [{ ...suggest("sushi")[1], url: "private url canary" }],
  "malformed-other-id": [{ ...suggest("sushi")[1], id_in_datatype: 13300481 }],
  "malformed-station": [
    { name: "Private", datatype: "RailroadStation", pal: "tokyo", LstPrf: "private station canary", LstAre: "A130101" },
  ],
  "malformed-subname": [{ ...suggest("sushi")[1], sub_name: { private: "subname canary" } }],
  "malformed-cuisine": [{ name: "Private", datatype: "Genre2", site_name: "private cuisine canary" }],
};
// A keyword answering more than the suggestion list that was verified. Each
// restaurant, station and cuisine row is complete on its own.
const rows = (row, count) => Array.from({ length: count }, (_, n) => ({ ...row, name: `${row.name} ${n}` }));
const restaurants = (count) =>
  Array.from({ length: count }, (_, n) => ({
    ...suggest("sushi")[1],
    id_in_datatype: 15000000 + n,
    url: `https://tabelog.com/en/tokyo/A1301/A130101/${15000000 + n}/`,
  }));
Object.assign(suggests, {
  // The bound itself is a success; one row more is not.
  full: [...suggest("sushi"), ...restaurants(10)],
  "over-limit": [...suggest("sushi"), ...restaurants(11)],
  oversized: restaurants(1000),
  "oversized-areas": [...suggest("tokyo"), ...rows(suggest("tokyo")[2], 996)],
  "oversized-cuisines": [...suggest("sushi"), ...rows(suggest("sushi")[10], 1000)],
});

// A failed answer, asked for by keyword.
const failures = {
  "http-error": () => response("private upstream detail", 500),
  "rate-limited": () => response("private rate-limit detail", 429),
  blocked: () => response("<html>private blocked page</html>", 403),
  network: () => {
    throw Object.assign(new TypeError("private network detail"), { code: "ECONNREFUSED" });
  },
};

function answer(url) {
  const path = url.pathname;
  if (path === "/en/suggest/keyword_suggest") {
    const keyword = url.searchParams.get("keyword");
    const only = {
      "non-json": () => response("private non-json suggest", 200, "text/plain"),
      redirect: () => new Response(null, { status: 302, headers: { location: "https://tabelog.com/en/" } }),
    };
    if (keyword in failures) return failures[keyword]();
    if (keyword in only) return only[keyword]();
    if (keyword in suggests) return json(suggests[keyword]);
  }
  // A listing by its keyword or cuisine path: the first page, a captured second one, and a last one after it.
  const listing = /^\/en\/[a-z]+\/A\d{4}\/A\d{6}\/rstLst\/(sushi\/)?(\d+\/)?$/.exec(path);
  if (listing) {
    const [cuisine, pageNumber] = [listing[1], Number(listing[2]?.replace("/", "") || 1)];
    const keyword = url.searchParams.get("sw");
    if (keyword in failures) return failures[keyword]();
    if (cuisine && !url.search)
      return response(pageNumber === 1 ? fullPage(page("listing-cuisine"), 1, 235) : last(withCuisine(area(second)), pageNumber));
    if (keyword === "short-nonfinal") return response(faulty(keyword, first));
    if (keyword in listings) return response(broken(keyword));
    if (keyword in seconds)
      return response(pageNumber === 1 ? fullPage(faulty(keyword, first), 1) : faulty(keyword, seconds[keyword](fullPage(second, 2))));
    // Pages one to three of a keyword listing, the third its last; "last" is a listing of one page.
    if (keyword === "last") return response(faulty(keyword, last(first, 1)));
    if (keyword === "sushi")
      return response(
        pageNumber === 1 ? fullPage(faulty(keyword, first), 1) : pageNumber === 2 ? fullPage(second, 2) : last(second, pageNumber),
      );
    // The plain area listing, without a keyword.
    if (keyword === null && url.search === "?SrtT=rt")
      return response(
        pageNumber === 1 ? fullPage(area(first), 1) : pageNumber === 2 ? fullPage(area(second), 2) : last(area(second), pageNumber),
      );
  }
  if (path === VENUE_URL) return response(detail);
  const restaurant = /^\/en\/tokyo\/A1301\/A130101\/(\d{7,9})\/$/.exec(path);
  if (restaurant) return (details[restaurant[1]] || (() => response("<html>Not found</html>", 404)))();
  if (
    path === "/booking/calendar/initial_vacancy" ||
    path === "/en/booking/calendar/initial_vacancy" ||
    path === "/en/booking/calendar/find_vacancy"
  ) {
    const shop = calendars[url.searchParams.get("rst_id")];
    if (!shop) return response("unknown shop", 404);
    const read = path.includes("find_vacancy") ? shop.vacancy : path.startsWith("/en/") ? shop.en : shop.ja;
    const result = read(url.searchParams.get("svps"));
    return result instanceof Response ? result : json(result);
  }
  return json({ message: "forbidden request in read test" }, 599);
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
  const result = answer(url);
  return result instanceof Response ? result : json(result);
};
