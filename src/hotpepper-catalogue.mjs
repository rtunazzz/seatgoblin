// Hot Pepper read-only operations for tools/ops.mjs: the shop's arrival times
// and its per-course seat calendar. Every read is anonymous. There is no venue
// search: Hot Pepper's official search API needs a developer key, and no
// anonymous one was verified.
import {
  availabilityDisabled,
  availabilityIncomplete,
  availabilityTarget,
  invalid,
  missing,
} from "./operations-contract.mjs";
import {
  availability,
  createContext,
  pageTimes,
  parseShopId,
  timezone,
} from "./hotpepper-client.mjs";
import { fmtClock } from "./time.mjs";

const COURSE = /^[a-zA-Z0-9_-]{1,64}$/;
const shopUrl = (id) => `https://www.hotpepper.jp/str${id}/`;

const SEARCH_LIMITATION =
  "Venue search is not supported: Hot Pepper's official search API needs a developer key, and no anonymous search was verified. A shop is addressed by its id or its hotpepper.jp URL.";
const GET_LIMITATION =
  "venues get reads the shop page for its arrival times only. Name, address, cuisine, courses and prices are not read: the page's markup for them was not verified.";
const AVAILABILITY_LIMITATION =
  "One course only, given by --course as an opaque id from the shop's course page; courses cannot be listed, and a wrong id may find no matching seat. Each arrival time in the window costs one request. Coverage is filtered: an empty answer means no seat for that course and party at the times asked, not that the shop is full. A day the shop calendar does not mark is partial, and empty there is AVAILABILITY_INCOMPLETE.";
// One list for `providers list` and for every availability answer.
const AVAILABILITY_LIMITATIONS = [AVAILABILITY_LIMITATION];

/** The shop of `--id` or `--url`, validated before any request. */
function shopId(args) {
  const value = args.id ?? args.url;
  const id = parseShopId(value);
  // parseShopId also serves the watcher's combined shop field; the CLI's two selectors stay distinct.
  if (!id || (args.id !== undefined ? String(value).trim() !== id : String(value).trim() === id)) {
    throw invalid(
      args.id !== undefined
        ? "--id must be a Hot Pepper shop id (J + 9 digits)"
        : "--url must be a Hot Pepper shop URL such as https://www.hotpepper.jp/strJ001266228/",
    );
  }
  return id;
}

function courseOf(args) {
  if (args.course === undefined) throw missing("--course is required for Hot Pepper availability");
  if (!COURSE.test(args.course)) throw invalid("--course must be a Hot Pepper course id such as d04");
  return args.course;
}

async function getVenue(args) {
  const id = shopId(args);
  // The shop page is read for its arrival times alone; nothing else of it is trusted.
  const times = await pageTimes(id);
  return { venue: { id, url: shopUrl(id), timezone, arrivalTimes: times }, limitations: [GET_LIMITATION] };
}

async function searchAvailability(args) {
  const id = shopId(args);
  const course = courseOf(args);
  const target = availabilityTarget(args);
  const url = shopUrl(id);
  const shop = { shop: id, course, times: [], url, partySize: target.partySize, timezone };

  const answer = await availability(shop, target, { context: createContext() });
  // 休 (day off) and TEL (phone-only for this party size) hold no online seat at any time.
  if (answer.status === "disabled") throw availabilityDisabled();
  // A day the calendar has no mark for is partial: its per-time answers stand
  // on their own, and an empty one is not an empty day.
  if (answer.coverage === "partial" && !answer.slots.length) throw availabilityIncomplete();

  return {
    date: target.date,
    party: target.partySize,
    course,
    coverage: answer.coverage,
    limitations: AVAILABILITY_LIMITATIONS,
    slots: answer.slots.map((slot) => ({
      date: target.date,
      time: fmtClock(slot.seconds),
      timezone,
      epoch: slot.epoch,
      course: null,
      courseId: course,
      mode: null,
      price: null,
      cancellationFee: null,
      meal: null,
      // The seat types offered, each linking to the public reserve page that asks for a sign-in.
      seats: slot.seats,
      url,
    })),
  };
}

/** Read-only handlers in the shape `src/operations.mjs` routes per provider. */
export const operations = {
  "venues.get": {
    options: { id: "string", url: "string" },
    oneOf: ["id", "url"],
    limitations: [GET_LIMITATION, SEARCH_LIMITATION],
    run: getVenue,
  },
  "availability.search": {
    options: { id: "string", url: "string", course: "string", date: "string", party: "string", after: "string", before: "string" },
    required: ["date", "party"],
    oneOf: ["id", "url"],
    limitations: AVAILABILITY_LIMITATIONS,
    run: searchAvailability,
  },
};
