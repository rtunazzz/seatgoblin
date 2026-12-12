import test from "node:test";
import assert from "node:assert/strict";
import { runAvailabilityJobs } from "../src/lanes.mjs";

const job = (provider, shop, n) => ({ shop: { provider, shop }, n });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

test("a slow provider does not block a healthy provider and the global limit is four", async () => {
  const jobs = [
    job("slow", "a", 1), job("slow", "a", 2), job("slow", "b", 1),
    job("fast", "a", 1), job("fast", "a", 2),
  ];
  const gates = jobs.map(deferred);
  const active = new Map();
  let global = 0;
  let maxGlobal = 0;
  let maxSlow = 0;
  const started = [];
  const running = runAvailabilityJobs(jobs, async ({ shop, n }) => {
    const key = `${shop.provider}:${shop.shop}:${n}`;
    started.push(key);
    global++;
    maxGlobal = Math.max(maxGlobal, global);
    const count = (active.get(shop.provider) ?? 0) + 1;
    active.set(shop.provider, count);
    if (shop.provider === "slow") maxSlow = Math.max(maxSlow, count);
    await gates[jobs.findIndex((item) => item.shop === shop && item.n === n)].promise;
    active.set(shop.provider, active.get(shop.provider) - 1);
    global--;
    return key;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(started.includes("fast:a:1"), "the healthy lane starts behind no slow request");
  assert.ok(maxSlow <= 2);
  assert.ok(maxGlobal <= 4);

  for (const gate of gates) gate.resolve();
  const results = await running;
  assert.deepEqual(results.map((result) => result.status), jobs.map(() => "fulfilled"));
  assert.equal(results[4].value, "fast:a:2", "results retain their original job positions");
});

test("shops inside one provider lane take turns and rejections stay in place", async () => {
  const jobs = [job("same", "a", 1), job("same", "a", 2), job("same", "b", 1), job("same", "b", 2)];
  const started = [];
  const results = await runAvailabilityJobs(jobs, async ({ shop, n }) => {
    const key = `${shop.shop}:${n}`;
    started.push(key);
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (key === "a:2") throw new Error("no");
    return key;
  }, 2);
  assert.deepEqual(started.slice(0, 2), ["a:1", "b:1"]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  assert.equal(results[0].value, "a:1");
  assert.equal(results[3].value, "b:2");
});
