// Pocket Concierge availability and booking. Anonymous GraphQL reads;
// userLogin + availabilitySearch/secretAvailabilitySearch + reservationCreate
// for the signed-in flow. No browser.
import { absorbCookies, clearSession, cookieHeader, loadSession as readSession, saveSession } from "./auth.mjs";

const ENDPOINT = "https://www.pocket-concierge.jp/graphql";
const HOME = "https://www.pocket-concierge.jp/";
const RESTAURANT = /^https:\/\/www\.pocket-concierge\.jp\/(?:(?:ja|en)\/)?restaurants\/(\d+)\/?$/;
const NAME = "pocketconcierge";
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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
      course { id name serviceType fixedPrice costPerGuest }
    }
    ... on WaitlistableAvailability {
      startTime
      endTime
      minPartySize
      maxPartySize
      course { id name serviceType fixedPrice costPerGuest }
    }
  }
}`;

const SECRET_QUERY = `query Secret($id: ID!) {
  secretAvailabilitySearch(venueId: $id) {
    __typename
    ... on ReservableAvailability {
      id
      startTime
      endTime
      seatingType
      minPartySize
      maxPartySize
      secretSeatExpiration
      course { id name serviceType fixedPrice costPerGuest }
    }
  }
}`;

const CARDS_QUERY = `query Cards($includeExpired: Boolean) {
  creditCardSearch(includeExpired: $includeExpired) {
    id cardBrand cardExpiryMonth cardExpiryYear cardLast4 defaultCard cardInUse
  }
}`;

const TERMS_QUERY = `query Terms($id: ID!) {
  venue(id: $id) { id name reservationTerms realTimeBooking }
}`;

const LOGIN = `mutation login($email: String!, $password: String!) {
  userLogin(email: $email, password: $password) {
    credentials { accessToken uid tokenType expiry client }
  }
}`;

const CREATE = `mutation createReservation($input: ReservationCreateInput!) {
  reservationCreate(input: $input) {
    clientMutationId
    reservation { id }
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

function requestHeaders(session, { csrf = true, authOrigin = true } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "accept-language": "ja",
    origin: "https://www.pocket-concierge.jp",
    "user-agent": USER_AGENT,
  };
  if (authOrigin) headers["x-auth-origin"] = "GUEST_ORIGIN";
  if (session?.cookies && Object.keys(session.cookies).length) headers.cookie = cookieHeader(session.cookies);
  if (csrf && session?.csrf) headers["x-csrf-token"] = session.csrf;
  if (session?.credentials) {
    headers["access-token"] = session.credentials.accessToken;
    headers.uid = session.credentials.uid;
    headers["token-type"] = session.credentials.tokenType;
    headers.expiry = String(session.credentials.expiry);
    headers.client = session.credentials.client;
  }
  return headers;
}

async function graphql(query, variables, { session, dir, csrf = true, authOrigin = true } = {}) {
  const headers = requestHeaders(session, { csrf, authOrigin });
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  });

  if (session) {
    const before = cookieHeader(session.cookies);
    absorbCookies(res, session.cookies);
    if (dir && cookieHeader(session.cookies) !== before) saveSession(dir, NAME, session);
  }

  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Pocket Concierge rejected the session (HTTP ${res.status})`);
    err.auth = true;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error("rate limited by Pocket Concierge (429)");
    err.retryAfterMs = 600_000;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const body = await res.json().catch(() => null);
  if (body?.errors?.length) {
    const message = body.errors[0]?.message ?? "unknown error";
    const err = new Error(`Pocket Concierge: ${message}`);
    if (/unauthori[sz]ed|invalid login|expired|sign in/i.test(message)) err.auth = true;
    throw err;
  }
  return body?.data;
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
      const course = session.course || {};
      const price = Number(course.fixedPrice ?? course.costPerGuest);
      return {
        epoch: Math.floor(start.getTime() / 1000),
        seconds: Number(hhmm.slice(0, 2)) * 3600 + Number(hhmm.slice(3, 5)) * 60,
        meal: course.serviceType ? String(course.serviceType).toLowerCase() : null,
        mode: session.__typename === "ReservableAvailability" ? "instant" : "waitlist",
        note: [course.name, session.seatingType].filter(Boolean).join(" · ") || null,
        course: course.id ? String(course.id) : null,
        price: Number.isFinite(price) && price > 0 ? price : null,
        url,
      };
    })
    .sort((a, b) => a.epoch - b.epoch);
}

export async function availability(shop, target) {
  const sessions = (await graphql(SLOTS_QUERY, { id: shop.shop, date: target.date }))?.availabilitySearch;
  if (!Array.isArray(sessions)) throw new Error("unexpected availability payload");
  return {
    status: "ok",
    slots: availabilitySlots(sessions, {
      partySize: shop.partySize,
      course: shop.course,
      url: shop.url,
    }),
  };
}

// --- signed-in flow -------------------------------------------------------

export function loadSession(dir) {
  const session = readSession(dir, NAME);
  if (!session?.credentials) return null;
  const expiry = Number(session.credentials.expiry);
  // devise-token-auth returns an absolute Unix expiry in seconds.
  if (Number.isFinite(expiry) && expiry > 0 && expiry * 1000 <= Date.now()) return null;
  return session;
}

export function saveLogin(dir, session) {
  return saveSession(dir, NAME, session);
}

export function forget(dir) {
  clearSession(dir, NAME);
}

/** Log in over HTTP and return `{ credentials, cookies, csrf }`. */
export async function login({ email, password }) {
  if (!email || !password) throw new Error("Pocket Concierge login needs an email and password");
  const session = { cookies: {}, csrf: null };

  const page = await fetch(HOME, {
    headers: { "user-agent": USER_AGENT, "accept-language": "ja,en;q=0.8" },
    signal: AbortSignal.timeout(20000),
  });
  absorbCookies(page, session.cookies);
  const html = await page.text();
  session.csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(html)?.[1] || null;

  const data = await graphql(LOGIN, { email, password }, { session });
  const credentials = data?.userLogin?.credentials;
  if (!credentials?.accessToken) throw new Error("Pocket Concierge login did not return credentials");
  session.credentials = credentials;
  return session;
}

/** Sign up over HTTP. The account still needs the emailed confirmation link. */
export async function signup({ email, password, firstName, lastName, birthday }) {
  const mutation = `mutation signup($birthday: ISO8601Date!, $email: String!, $firstName: String!, $lastName: String!, $newsletter: Boolean!, $password: String!, $confirmationRedirectUrl: String) {
    userSignUp(input: { birthday: $birthday, email: $email, firstName: $firstName, lastName: $lastName, newsletter: $newsletter, password: $password, confirmationRedirectUrl: $confirmationRedirectUrl }) {
      clientMutationId
    }
  }`;
  const session = { cookies: {}, csrf: null };
  const page = await fetch(HOME, {
    headers: { "user-agent": USER_AGENT, "accept-language": "ja,en;q=0.8" },
    signal: AbortSignal.timeout(20000),
  });
  absorbCookies(page, session.cookies);
  const html = await page.text();
  session.csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(html)?.[1] || null;
  await graphql(
    mutation,
    { email, password, firstName, lastName, birthday, newsletter: false, confirmationRedirectUrl: HOME },
    { session },
  );
  return { credentials: null, session };
}

/** Exchange the emailed confirmation token for a signed-in session. */
export async function confirmSignup(token, session = { cookies: {}, csrf: null }) {
  const mutation = `mutation confirm($token: String!) {
    userConfirmRegistrationWithToken(confirmationToken: $token) {
      authenticatable { id }
      credentials { accessToken client expiry tokenType uid }
    }
  }`;
  const data = await graphql(mutation, { token }, { session, csrf: false, authOrigin: false });
  const credentials = data?.userConfirmRegistrationWithToken?.credentials;
  if (!credentials?.accessToken) throw new Error("confirmation did not return credentials");
  return { ...session, credentials };
}

function matchSession(sessions, slot) {
  const epoch = slot.epoch;
  return (sessions || []).find((session) => {
    if (!session || session.__typename !== "ReservableAvailability") return false;
    if (slot.course && String(session.course?.id) !== String(slot.course)) return false;
    return Math.floor(new Date(session.startTime).getTime() / 1000) === epoch;
  });
}

function pickCard(cards) {
  return (cards || []).find((card) => card.defaultCard) || (cards || [])[0] || null;
}

/** Pure input builder; kept separate so the shape is testable without a login. */
export function buildReservationInput({ seat, shop, card, partySize }) {
  const course = seat.course || {};
  return {
    allergy: "",
    couponCode: "",
    courseId: String(course.id || ""),
    creditCardId: card ? String(card.id) : "",
    dateTime: new Date(seat.startTime).toISOString(),
    numberOfPeople: partySize,
    seatingType: seat.seatingType,
    secretSeatId: String(seat.id),
    serviceType: course.serviceType,
    venueId: String(shop.shop),
    visitFrequency: "FIRST_VISIT",
    visitPurpose: "OTHER",
  };
}

export async function prepare(shop, slot, { session, dir }) {
  if (!session?.credentials) throw Object.assign(new Error("Pocket Concierge session is missing"), { auth: true });
  if (slot.mode === "waitlist") {
    const err = new Error("waitlist seats are not booked automatically (only instant seats)");
    err.code = "WAITLIST";
    throw err;
  }

  const availability = (await graphql(SLOTS_QUERY, { id: shop.shop, date: slot.date }, { session, dir }))?.availabilitySearch;
  let seat = matchSession(availability, slot);

  if (!seat) {
    const secret = (await graphql(SECRET_QUERY, { id: shop.shop }, { session, dir }))?.secretAvailabilitySearch;
    seat = matchSession(secret, slot);
  }
  if (!seat) throw new Error("that seat is gone (it was not in availability or secret availability)");

  const cards = (await graphql(CARDS_QUERY, { includeExpired: false }, { session, dir }))?.creditCardSearch;
  const card = pickCard(cards);

  const terms = (await graphql(TERMS_QUERY, { id: shop.shop }, { session, dir }))?.venue;
  const course = seat.course || {};

  return {
    summary: {
      date: slot.date,
      time: slot.time,
      party: shop.partySize,
      course: course.name || null,
      price: course.fixedPrice ?? course.costPerGuest ?? null,
      card: card ? `${card.cardBrand || "card"} ****${card.cardLast4}` : "none on file",
      cancelPolicy: terms?.reservationTerms || null,
    },
    input: buildReservationInput({ seat, shop, card, partySize: shop.partySize }),
  };
}

export async function confirm(shop, prepared, { session, dir }) {
  const data = await graphql(CREATE, { input: prepared.input }, { session, dir });
  const reservation = data?.reservationCreate?.reservation;
  if (!reservation?.id) throw new Error("Pocket Concierge did not return a reservation id");
  return { status: "booked", url: shop.url, reservation };
}

export function release() {
  // Pocket Concierge seats expire on their own (secretSeatExpiration).
}

export const booking = { prepare, confirm, release, loadSession, login, signup, confirmSignup, saveLogin, forget, needsSession: true };