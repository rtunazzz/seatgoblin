import { PROVIDERS } from "./providers.mjs";
import { checkBudget } from "./config.mjs";
import { localParts } from "./time.mjs";
import { expandTargets } from "./targets.mjs";

/**
 * The checks of one cycle. A dateless shop is one job whatever its party
 * sizes; a dated shop is one job per watched date and party size. Each dated
 * shop is expanded once: the budget, the requests, and the alerts that read
 * `shop.targets` then all see the same dates, whatever the clock does meanwhile.
 */
export function availabilityJobs(shops, now) {
  const jobs = [];
  for (const [i, shop] of shops.entries()) {
    const api = PROVIDERS[shop.provider];
    if (api.dateless) {
      jobs.push({ shop, target: null, size: null, api });
      continue;
    }
    const targets = expandTargets(shop.targets, localParts(now, shop.timezone).date);
    checkBudget(`shops[${i}]`, targets, shop.partySizes || [shop.partySize]);
    for (const target of targets) {
      for (const size of shop.partySizes || [shop.partySize]) {
        jobs.push({ shop: { ...shop, partySize: size, targets }, target, size, api });
      }
    }
  }
  return jobs;
}
