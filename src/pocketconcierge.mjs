// Pocket Concierge availability. Anonymous GraphQL reads; booking is a separate
// signed-in flow and never happens here.
const ENDPOINT = "https://www.pocket-concierge.jp/graphql";
const RESTAURANT = /^https:\/\/www\.pocket-concierge\.jp\/(?:(?:ja|en)\/)?restaurants\/(\d+)\/?$/;

// Reservation windows, so a party size outside a slot's range is filtered here
// rather than advertised as bookable.
const SLOTS_QUERY = `query Slots($id: ID!, $date: ISO8601Date!) {
  availabilitySearch(venueId: $id, date: $date) {
    __typename
    ... on ReservableAvailability {
      id
      startTime
      endTime
      seatingType
      minPartySize
      maxPartySize
      course { id name }
    }
    ... on WaitlistableAvailability {
      startTime
      endTime
      minPartySize
      maxPartySize
      course { id name }
    }
  }
}`;

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Pocket Concierge restaurant URL or id)");
  const value = String(raw.shop).trim();
  const id = /^\d+$/.test(value) ? value : RESTAURANT.exec(value)?.[1];
  if (!id) throw new Error(`shop "${raw.shop}" is not a Pocket Concierge restaurant URL or id`);
  return {
    shop: id,
    url: `https://www.pocket-concierge.jp/restaurants/${id}`,
    ...(raw.course ? { course: String(raw.course) } : {}),
  };
}

export function shopUrl(shop) {
  return shop.url;
}

async function graphql(query, variables) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "accept-language": "ja",
      "x-auth-origin": "GUEST_ORIGIN",
      origin: "https://www.pocket-concierge.jp",
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  });

  if (res.status === 429) {
    const err = new Error("rate limited by Pocket Concierge (429)");
    err.retryAfterMs = 600_000;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const body = await res.json().catch(() => null);
  if (body?.errors?.length) {
    throw new Error(`unexpected GraphQL response: ${body.errors[0]?.message ?? "unknown error"}`);
  }
  if (!Array.isArray(body?.data?.availabilitySearch)) throw new Error("unexpected availability payload");
  return body.data.availabilitySearch;
}

/** Map sessions to slots; the course filter is optional, the party filter is not. */
export function availabilitySlots(sessions, { partySize, course, url }) {
  return sessions
    .filter((session) => session && typeof session.startTime === "string")
    .filter((session) => session.minPartySize <= partySize && partySize <= session.maxPartySize)
    .filter((session) => !course || String(session.course?.id) === String(course))
    .map((session) => {
      const start = new Date(session.startTime);
      if (Number.isNaN(start.getTime())) throw new Error("unexpected session time");
      // Tabelog and Pocket Concierge both publish Japan time with a +09:00 offset.
      const hhmm = session.startTime.slice(11, 16);
      return {
        epoch: Math.floor(start.getTime() / 1000),
        seconds: Number(hhmm.slice(0, 2)) * 3600 + Number(hhmm.slice(3, 5)) * 60,
        meal: null,
        mode: session.__typename === "ReservableAvailability" ? "instant" : "waitlist",
        note: [session.course?.name, session.seatingType].filter(Boolean).join(" · ") || null,
        url,
      };
    })
    .sort((a, b) => a.epoch - b.epoch);
}

export async function availability(shop, target) {
  const sessions = await graphql(SLOTS_QUERY, { id: shop.shop, date: target.date });
  return {
    status: "ok",
    slots: availabilitySlots(sessions, {
      partySize: shop.partySize,
      course: shop.course,
      url: shop.url,
    }),
  };
}