// TableCheck timetable client. Read-only; never posts a reservation.
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function shopUrl(shop, locale = "en") {
  return `https://www.tablecheck.com/${locale}/shops/${shop}/reserve`;
}

export function timetableUrl(shop, locale, date, partySize) {
  const qs = new URLSearchParams({
    "reservation[start_date]": date,
    "reservation[num_people_adult]": String(partySize),
  });
  return `https://www.tablecheck.com/${locale}/shops/${shop}/available/timetable?${qs}`;
}

/**
 * Fetch the weekly timetable containing `date`.
 * Returns { status, slots } where slots is keyed "YYYY-MM-DD" -> { <epoch>: slot }.
 * `status: "disabled"` means online booking is off for that shop/party size.
 */
export async function fetchTimetable({ shop, locale, date, partySize, timeoutMs = 20000 }) {
  const res = await fetch(timetableUrl(shop, locale, date, partySize), {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      Referer: shopUrl(shop, locale),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 429) {
    const seconds = Number(res.headers.get("retry-after")) || 60;
    const err = new Error(`rate limited (429), retry after ${seconds}s`);
    err.retryAfterMs = seconds * 1000;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const body = await res.json();
  if (body?.status === "disabled") return { status: "disabled", slots: {} };
  if (!body?.data?.slots || typeof body.data.slots !== "object") {
    throw new Error("unexpected timetable payload");
  }
  return { status: "ok", slots: body.data.slots };
}

/** Every `available: true` slot (not request-only) for one date. */
export function openSlots(slots, date) {
  const day = slots[date] || {};
  return Object.entries(day)
    .filter(([, slot]) => slot?.available === true)
    .map(([epoch, slot]) => ({
      epoch: Number(epoch),
      seconds: slot.seconds,
      meal: slot.meal || null,
    }))
    .sort((a, b) => a.epoch - b.epoch);
}
