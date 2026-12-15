import { PROVIDERS } from "./providers.mjs";
import { checkBudget, shopTargets } from "./targets.mjs";
import { localParts } from "./time.mjs";

/** The dates a dated shop is watched for: its provider's own, else the shop's targets. */
export function watchedTargets(shop, now) {
  const own = PROVIDERS[shop.provider].targets;
  return own ? own(shop, now) : shopTargets(shop, now);
}

/** The earliest date any shop still watches: its local today, or an earlier date its provider still asks for. */
export function earliestShopDate(shops, now = Date.now()) {
  let earliest = null;
  for (const shop of shops) {
    let today = localParts(now, shop.timezone).date;
    const targets = watchedTargets(shop, now);
    // Hot Pepper may still be watching yesterday's late arrivals. A future-only
    // selector never moves the cutoff forward: old records still expire today.
    if (targets[0]?.date < today) today = targets[0].date;
    if (!earliest || today < earliest) earliest = today;
  }
  return earliest;
}

/**
 * What a provider is asked for a shop: its identity, locale and timezone, plus
 * the party size, never the config's directory, name, filter, booking or
 * dates, so two configs watching the same shop ask the same thing.
 */
function request(shop, partySize) {
  const { dir, name, partySize: _, partySizes, filter, targets, booking, ...identity } = shop;
  return partySize === null ? identity : { ...identity, partySize };
}

/**
 * The checks of one cycle. `shop` is the configured shop the answer is read
 * against; `request` is the part of it the provider is asked with. A dateless
 * shop is one job whatever its party sizes; a dated shop is one job per
 * watched date and party size. Each dated
 * shop is expanded once: the budget, the requests, and the alerts that read
 * `shop.targets` then all see the same dates, whatever the clock does meanwhile.
 */
export function availabilityJobs(shops, now) {
  const jobs = [];
  for (const [i, shop] of shops.entries()) {
    const api = PROVIDERS[shop.provider];
    if (api.dateless) {
      jobs.push({ shop, request: request(shop, null), target: null, size: null, api });
      continue;
    }
    const targets = watchedTargets(shop, now);
    checkBudget(`shops[${i}]`, targets, shop.partySizes);
    for (const target of targets) {
      for (const size of shop.partySizes) {
        jobs.push({ shop: { ...shop, partySize: size, targets }, request: request(shop, size), target, size, api });
      }
    }
  }
  return jobs;
}
