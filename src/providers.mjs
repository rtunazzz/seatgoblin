// Provider registry. Each platform is one module exporting plain data and
// functions: `label`, `hosts`, `features`, `parseShop`, `shopUrl`,
// `availability`, and optionally `timezone`, `usualCountry` (where most of
// the shops of a platform without a `timezone` are, if the default zone is that
// country's; the hosted page asks every other one's), `currency`, `reservationsUrl`,
// `signIn`, `alertHint`, `imageFrom`, `createContext`, `booking`, `operations`,
// `features.window` for a provider whose request reads a target's time window
// (any other is asked for the date alone, poll.mjs), `features.link` for one
// whose page link alone names a shop (what the hosted page accepts),
// `dateless` and `statePrefix` for offer providers, and provider-owned date
// expansion through `targets`. `availability(request, target, options)` sees
// only what identifies the request (jobs.mjs), so its answer is the same for
// every config that asks, except a Tabelog read with a config's saved session;
// the watcher reads it against each shop. `createContext(requests)` is made
// once a cycle with every request that provider will be asked in it, and may
// count its HTTP requests in `fetches` for the cycle's log. Options carry the
// cycle's `context`, `now`, for Tabelog alone the config's `dir` (where it
// finds that session), and Nesnězeno's known `channels`.
import * as tablecheck from "./tablecheck.mjs";
import * as tabelog from "./tabelog.mjs";
import * as pocketconcierge from "./pocketconcierge.mjs";
import * as hotpepper from "./hotpepper.mjs";
import * as resy from "./resy.mjs";
import * as dishcult from "./dishcult.mjs";
import * as restaurantweek from "./restaurantweek.mjs";
import * as zenchef from "./zenchef.mjs";
import * as guestplan from "./guestplan.mjs";
import * as nesnezeno from "./nesnezeno.mjs";
import { invalid } from "./operations-contract.mjs";

export const PROVIDERS = {
  tablecheck,
  tabelog,
  pocketconcierge,
  hotpepper,
  resy,
  dishcult,
  restaurantweek,
  zenchef,
  guestplan,
  nesnezeno,
};

/** The provider a shop URL belongs to, or null when it is not a URL we know. */
export function detectProvider(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  return Object.keys(PROVIDERS).find((name) => PROVIDERS[name].hosts.test(url.hostname)) || null;
}

/** A pasted provider URL and its provider; anything else is an invalid argument. */
export function providerUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw invalid("expected an absolute http(s) provider URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw invalid("expected an absolute http(s) provider URL without credentials");
  }
  const provider = detectProvider(url.href);
  if (!provider) throw invalid(`URL host "${url.hostname}" is not a known provider`);
  return { provider, url: url.href };
}
