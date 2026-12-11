import test from "node:test";
import assert from "node:assert/strict";
import { mapLimit } from "../src/maplimit.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("mapLimit keeps to its limit and holds each result at its item's index", async () => {
  const gates = new Map();
  const all = mapLimit(
    [0, 1, 2, 3, 4, 5],
    2,
    (item) => new Promise((resolve) => gates.set(item, () => resolve(item * 10))),
  );
  await tick();
  assert.deepEqual([...gates.keys()], [0, 1], "a third item started before one finished");

  // Released out of order: the next item starts as soon as a slot frees.
  gates.get(1)();
  await tick();
  assert.deepEqual([...gates.keys()], [0, 1, 2]);

  for (const item of [1, 0, 3, 2, 5, 4]) {
    gates.get(item)();
    await tick();
  }
  const results = await all;
  assert.deepEqual(
    results.map((result) => result.status),
    Array(6).fill("fulfilled"),
  );
  assert.deepEqual(
    results.map((result) => result.value),
    [0, 10, 20, 30, 40, 50],
  );
});

test("a rejected item leaves a rejected result in its own place", async () => {
  const results = await mapLimit(["a", "b", "c"], 4, async (item) => {
    if (item !== "b") throw new Error(item);
    return item;
  });
  assert.deepEqual(
    results.map((result) => result.status),
    ["rejected", "fulfilled", "rejected"],
  );
  assert.equal(results[0].reason.message, "a");
  assert.equal(results[1].value, "b");
  assert.equal(results[2].reason.message, "c");
  assert.deepEqual(await mapLimit([], 4, () => assert.fail("nothing to run")), []);
});
