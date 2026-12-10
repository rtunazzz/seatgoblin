import { localParts, epochAt, addDays, parseClock } from "./time.mjs";

const toMinutes = (hhmm) => parseClock(hhmm) / 60;

/** Milliseconds to wait from `now` before the next poll. */
export function nextPollDelay(cfg, now) {
  const poll = cfg.poll;
  const p = localParts(now, cfg.timezone);
  const from = toMinutes(poll.from);
  const to = toMinutes(poll.to);

  if (p.minutes < from || p.minutes >= to) {
    const wake = p.minutes < from
      ? epochAt(p.date, poll.from, cfg.timezone)
      : epochAt(addDays(p.date, 1), poll.from, cfg.timezone);
    return Math.max(1000, poll.floor * 1000, wake - now);
  }

  const burst = poll.burst;
  const inBurst = burst && p.minutes >= toMinutes(burst.from) && p.minutes <= toMinutes(burst.to);
  const base = (inBurst ? burst.seconds : poll.seconds) * 1000;
  const jitter = (Math.random() * 2 - 1) * poll.jitter * base;
  return Math.max(5000, poll.floor * 1000, Math.round(base + jitter));
}
