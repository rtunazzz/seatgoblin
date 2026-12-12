// A frozen clock for a test process, started at SEATGOBLIN_TEST_NOW, else the
// real time. The watcher and the request pacers read Date.now and sleep by
// setTimeout, so fixture dates stay in the future, poll timing is exact, and a
// paced request costs no real time.
let now = Number(process.env.SEATGOBLIN_TEST_NOW) || Date.now();
Date.now = () => now;
const startTimer = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  now += ms;
  return startTimer(fn, 0, ...args);
};
