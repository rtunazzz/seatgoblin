// A frozen clock for a test process, started at SEATGOBLIN_TEST_NOW. The
// watcher reads Date.now and sleeps by setTimeout, so fixture dates stay in the
// future and poll timing is exact.
let now = Number(process.env.SEATGOBLIN_TEST_NOW);
Date.now = () => now;
const startTimer = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  now += ms;
  return startTimer(fn, 0, ...args);
};
