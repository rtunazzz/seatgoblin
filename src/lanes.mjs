const PROVIDER_CONCURRENCY = 2;

/**
 * All-settled availability execution. A provider has a bounded lane and shops
 * inside it take turns; no provider can consume every global worker.
 */
export function runAvailabilityJobs(jobs, run, limit = 4) {
  const results = new Array(jobs.length);
  const lanes = [];
  const byProvider = new Map();
  jobs.forEach((job, index) => {
    const provider = job.shop.provider;
    if (!byProvider.has(provider)) {
      const lane = { provider, shops: new Map(), active: 0, queued: 0, turn: 0 };
      byProvider.set(provider, lane);
      lanes.push(lane);
    }
    const lane = byProvider.get(provider);
    const id = `${provider}:${job.shop.shop}`;
    if (!lane.shops.has(id)) lane.shops.set(id, { id, jobs: [], active: 0 });
    lane.shops.get(id).jobs.push({ job, index });
    lane.queued++;
  });

  let active = 0;
  let complete = 0;
  let turn = 0;
  return new Promise((resolve) => {
    if (!jobs.length) return resolve(results);

    const nextShop = (lane) => {
      const shops = [...lane.shops.values()];
      // A waiting sibling goes before a second request for an active shop.
      for (const pass of [true, false]) {
        for (let step = 0; step < shops.length; step++) {
          const i = (lane.turn + step) % shops.length;
          const shop = shops[i];
          if (!shop.jobs.length || (pass && shop.active)) continue;
          lane.turn = (i + 1) % shops.length;
          return shop;
        }
      }
      return null;
    };

    const pump = () => {
      while (active < limit) {
        let selected = null;
        for (let step = 0; step < lanes.length; step++) {
          const i = (turn + step) % lanes.length;
          const lane = lanes[i];
          if (!lane.queued || lane.active >= PROVIDER_CONCURRENCY) continue;
          selected = { lane, index: i };
          break;
        }
        if (!selected) break;
        const { lane, index } = selected;
        const shop = nextShop(lane);
        const next = shop.jobs.shift();
        lane.queued--;
        lane.active++;
        shop.active++;
        active++;
        turn = (index + 1) % lanes.length;
        Promise.resolve().then(() => run(next.job)).then(
          (value) => settle({ status: "fulfilled", value }, lane, shop, next.index),
          (reason) => settle({ status: "rejected", reason }, lane, shop, next.index),
        );
      }
      if (complete === jobs.length) resolve(results);
    };

    const settle = (result, lane, shop, index) => {
      results[index] = result;
      lane.active--;
      shop.active--;
      active--;
      complete++;
      pump();
    };
    pump();
  });
}
