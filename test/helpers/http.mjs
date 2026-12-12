// Fake HTTP for provider tests: canned answers, fixtures, and a swapped fetch,
// so no test reaches the network.
import fs from "node:fs";
import { mock } from "node:test";

/** A JSON answer; `null` sends an empty body, and `headers` may replace the content type. */
export const json = (body, status = 200, headers = {}) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** An answer whose body is sent as is. */
export const rawResponse = (body, status = 200, type = "application/json") =>
  new Response(body, { status, headers: { "content-type": type } });

/** A parsed JSON file from test/fixtures. */
export const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

/** Append one request to the JSON array a CLI test reads back, when it asked for one. */
export function logRequest(file, entry) {
  if (!file) return;
  const calls = JSON.parse(fs.readFileSync(file, "utf8"));
  calls.push(entry);
  fs.writeFileSync(file, `${JSON.stringify(calls, null, 2)}\n`);
}

/**
 * Run `check` with fetch answered by `respond(request)`; returns its result and
 * every request. `read(url, init)` turns a fetch call into the request, its URL by default.
 */
export async function against(respond, check, read = (url) => String(url)) {
  const calls = [];
  const fetch = mock.method(globalThis, "fetch", async (url, init) => {
    const request = read(url, init);
    calls.push(request);
    return respond(request);
  });
  try {
    return { result: await check(), calls };
  } finally {
    fetch.mock.restore();
  }
}
