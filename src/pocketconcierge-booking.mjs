// Pocket Concierge signed-in flow: HTTP login and signup, then secret seats,
// the default card on file, and reservationCreate. Never adds or changes a card.
import { absorbCookies, loadSession as readSession, saveSession } from "./auth.mjs";
import { USER_AGENT } from "./http.mjs";
import { graphql, NAME, SLOTS_QUERY } from "./pocketconcierge-client.mjs";

const HOME = "https://www.pocket-concierge.jp/";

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

// The home page sets the cookies and CSRF token a guest mutation needs.
async function guestSession() {
  const page = await fetch(HOME, {
    headers: { "user-agent": USER_AGENT, "accept-language": "ja,en;q=0.8" },
    signal: AbortSignal.timeout(20000),
  });
  const cookies = absorbCookies(page, {});
  const csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(await page.text())?.[1] || null;
  return { cookies, csrf };
}

/** Log in over HTTP and return `{ credentials, cookies, csrf }`. */
export async function login({ email, password }) {
  if (!email || !password) throw new Error("Pocket Concierge login needs an email and password");
  const session = await guestSession();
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
  const session = await guestSession();
  await graphql(
    mutation,
    { email, password, firstName, lastName, birthday, newsletter: false, confirmationRedirectUrl: HOME },
    { session },
  );
  return session;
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
  return sessions?.find((session) => {
    if (!session || session.__typename !== "ReservableAvailability") return false;
    if (slot.course && String(session.course?.id) !== String(slot.course)) return false;
    return Math.floor(new Date(session.startTime).getTime() / 1000) === epoch;
  });
}

function pickCard(cards) {
  return cards?.find((card) => card.defaultCard) || null;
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
  if (!seat) throw Object.assign(new Error("that seat is gone (it was not in availability or secret availability)"), { code: "SLOT_GONE" });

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
      card: card ? `${card.cardBrand || "card"} ****${card.cardLast4}` : "no default card",
      cancelPolicy: terms?.reservationTerms || null,
    },
    input: buildReservationInput({ seat, shop, card, partySize: shop.partySize }),
  };
}

export async function confirm(shop, prepared, { session, dir }) {
  if (!prepared.input.creditCardId) {
    throw Object.assign(new Error("Pocket Concierge has no default card on file; set one on the site"), { code: "PRE_CONFIRM" });
  }
  const data = await graphql(CREATE, { input: prepared.input }, { session, dir });
  const reservation = data?.reservationCreate?.reservation;
  if (!reservation?.id) throw new Error("Pocket Concierge did not return a reservation id");
  return { status: "booked", url: shop.url, reservation };
}

// Pocket Concierge seats expire on their own (secretSeatExpiration), so there is no release.
export const booking = { prepare, confirm, loadSession, login, signup, confirmSignup, saveLogin, needsSession: true };
