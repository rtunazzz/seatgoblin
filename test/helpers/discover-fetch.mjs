import fs from "node:fs";
import { json, logRequest, rawResponse } from "./http.mjs";

const logFile = process.env.SEATGOBLIN_TEST_DISCOVER_LOG;
if (logFile) fs.writeFileSync(logFile, "[]\n");
const fixture = (name, type = "application/json") =>
  rawResponse(fs.readFileSync(new URL(`../fixtures/discover-${name}`, import.meta.url), "utf8"), 200, type);
const reserve = () => fixture("reserve.html", "text/html");
const timetable = (url) =>
  url.pathname.includes("/paris-shop/")
    ? json({ status: "disabled", data: { slots: {} } })
    : json(JSON.parse(fs.readFileSync(new URL("../fixtures/discover-timetable.json", import.meta.url), "utf8")));
const menuItems = () => json(JSON.parse(fs.readFileSync(new URL("../fixtures/discover-menu-items.json", import.meta.url), "utf8")));

// Real discover subprocesses use these local fixtures. Every other request is
// refused, and no route accepts a booking or login mutation.
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  const method = options.method || "GET";
  logRequest(logFile, { method, host: url.hostname, path: url.pathname, query: [...url.searchParams] });
  if (url.pathname === "/v2/hub/availability_calendar_v2" && method === "POST") {
    return json({
      availability_calendar: {
        type: "success",
        time_zone: "Europe/Paris",
        closed_dates: [],
        data: { "2027-01-15": { "2027-01-15T18:00:00.000Z": { is_available: true } } },
      },
    });
  }
  if (method !== "GET") throw new Error("unexpected discovery mutation");
  if (url.pathname.includes("/shops/network/")) {
    throw Object.assign(new TypeError("private discovery network detail"), { code: "ECONNREFUSED" });
  }
  if (url.pathname === "/v2/shops/paris-shop") {
    return json({ shops: [{ _id: "paris-shop-id", slug: "paris-shop", booking_page_mode: "v2", time_zone: "Europe/Paris" }] });
  }
  if (url.pathname.endsWith("/reserve")) return reserve();
  if (url.pathname.endsWith("/available/timetable")) return timetable(url);
  if (url.pathname.endsWith("/menu_items")) return menuItems();
  throw new Error(`unexpected discovery request: ${url.pathname}`);
};
