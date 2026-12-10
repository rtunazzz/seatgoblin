import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures", name), "utf8"));
const search = fixture("resy-search.json");
const venue = fixture("resy-venue.json");
const availability = fixture("resy-availability.json");
const logFile = process.env.SEATGOBLIN_TEST_RESY_LOG;
if (logFile) fs.writeFileSync(logFile, "[]\n");

function rawResponse(body, status = 200, type = "application/json") {
  return new Response(body, { status, headers: { "content-type": type } });
}

function response(body, status = 200) {
  return rawResponse(body === null ? null : JSON.stringify(body), status);
}

function withSlots(slots) {
  const entry = availability.results.venues[0];
  return { results: { venues: [{ ...entry, slots }] } };
}

function generatedHits(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: { resy: index + 1 },
    url_slug: `venue-${index + 1}`,
    name: `Venue ${index + 1}`,
  }));
}

const malformedHits = {
  "empty-hit": [{}],
  "null-slug": [{ id: { resy: 301 }, url_slug: null, book_token: "private-malformed-hit-token" }],
  "numeric-slug": [{ id: { resy: 302 }, url_slug: 302 }],
  "full-empty-hit": [...generatedHits(19), {}],
  "full-numeric-slug": [...generatedHits(19), { id: { resy: 303 }, url_slug: 303 }],
  "beside-exact": [{ id: { resy: 304 }, url_slug: "malformed-beside-exact", name: "Exact Beside Malformed" }, {}],
};

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  const method = options.method || "GET";
  if (logFile) {
    const calls = JSON.parse(fs.readFileSync(logFile, "utf8"));
    calls.push({ method, path: url.pathname });
    fs.writeFileSync(logFile, `${JSON.stringify(calls, null, 2)}\n`);
  }

  if (url.pathname === "/3/venuesearch/search" && method === "POST") {
    const query = JSON.parse(options.body).query;
    if (query === "empty" || query === "missing") return response({ search: { hits: [] } });
    if (query === "limit") return response({ search: { hits: generatedHits(21) } });
    if (query === "limited") return response({ search: { hits: generatedHits(20) } });
    if (query === "truncated-exact" || query === "truncated-ambiguous") {
      const hits = generatedHits(21);
      hits[20] = { id: { resy: 999 }, url_slug: query, name: "Beyond the limit" };
      if (query === "truncated-ambiguous") hits[0].url_slug = query;
      return response({ search: { hits } });
    }
    if (query.startsWith("malformed-")) return response({ search: { hits: malformedHits[query.slice(10)] } });
    const predicates = {
      demo: (hit) => ["demo", "demo-two", "demonstration"].includes(hit.url_slug),
      dem: (hit) => hit.url_slug === "demonstration",
      ambiguous: (hit) => hit.url_slug === "ambiguous",
    };
    const hits = predicates[query] ? search.search.hits.filter(predicates[query]) : search.search.hits;
    return response({ search: { hits } });
  }
  if (url.pathname === "/3/venue" && method === "GET") {
    const id = url.searchParams.get("id");
    if (id === "404") return response({ message: "private missing detail" }, 404);
    if (id === "500") return response({ message: "private provider detail" }, 500);
    if (id === "205") return response(null);
    if (id === "206") return rawResponse("null");
    if (id === "207") return rawResponse("private non-json detail", 200, "text/plain");
    if (id === "208") return rawResponse('{"private":');
    if (id === "209") return response({ venue: null });
    return response(venue);
  }
  if (url.pathname === "/4/find" && method === "GET") {
    const day = url.searchParams.get("day");
    if (day === "2026-12-21") return response(fixture("resy-availability-empty.json"));
    if (day === "2026-12-22") return response(fixture("resy-availability-malformed.json"));
    if (day === "2026-12-23") return response(fixture("resy-availability-disabled.json"));
    if (day === "2026-12-24") return response(fixture("resy-availability-incomplete.json"));
    if (day === "2026-12-25") return response({ message: "private rate-limit detail" }, 429);
    if (day === "2026-12-26") throw new Error("private network detail");
    if (day === "2026-12-27") return response(withSlots([{}]));
    if (day === "2026-12-28") return response(withSlots([{ date: { start: "not-a-time" } }]));
    if (day === "2026-12-29") {
      return response(withSlots([{
        date: { start: "2026-12-29 17:00:00" },
        payment: { deposit_fee: { amount: { token: "nested-invalid-fee-secret" } } },
      }]));
    }
    if (day === "2026-12-30") return response(withSlots([null]));
    if (day === "2026-12-31") return rawResponse("null");
    if (day === "2027-01-01") return response(null);
    if (day === "2027-01-02") return rawResponse("private non-json availability", 200, "text/plain");
    if (day === "2027-01-03") return rawResponse('{"private":');
    return response(availability);
  }
  if (["/3/details", "/3/book"].includes(url.pathname)) {
    return response({ message: "booking endpoint forbidden in read test" }, 599);
  }
  return response({ message: "unknown test endpoint" }, 404);
};
