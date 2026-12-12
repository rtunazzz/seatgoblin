// Building a formatter costs far more than using one, and every slot of every
// provider passes through here.
const formatters = new Map();

function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(
      timeZone,
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }),
    );
  }
  return formatters.get(timeZone);
}

// Wall-clock parts in a named timezone, with a numeric epoch for that same wall time.
export function localParts(ms, timeZone) {
  const p = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    minutes: Number(p.hour) * 60 + Number(p.minute),
    seconds: Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second),
  };
}

function offsetMs(ms, timeZone) {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(
    Number(p.date.slice(0, 4)),
    Number(p.date.slice(5, 7)) - 1,
    Number(p.date.slice(8, 10)),
    p.hour,
    p.minute,
    p.second,
  );
  return asUtc - ms;
}

// Every instant matching a wall-clock time: two in a DST fold, none in a gap.
export function epochCandidates(date, hhmm, timeZone) {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const utc = Date.UTC(y, m - 1, d, hh, mm);
  const offsets = new Set();
  for (const days of [-2, -1, 0, 1, 2]) offsets.add(offsetMs(utc + days * 86_400_000, timeZone));

  let guess = utc;
  for (let i = 0; i < 4; i++) {
    const offset = offsetMs(guess, timeZone);
    offsets.add(offset);
    guess = utc - offset;
  }

  return [...offsets]
    .map((offset) => utc - offset)
    .filter((ms, i, all) => {
      const p = localParts(ms, timeZone);
      return all.indexOf(ms) === i && p.date === date && p.seconds === hh * 3600 + mm * 60;
    })
    .sort((a, b) => a - b);
}

// Epoch ms for a wall-clock time on a date in a timezone (handles DST by iterating).
export function epochAt(date, hhmm, timeZone) {
  const candidates = epochCandidates(date, hhmm, timeZone);
  if (candidates.length) return candidates[0];
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const utc = Date.UTC(y, m - 1, d, hh, mm);
  let guess = utc;
  for (let i = 0; i < 2; i++) guess = utc - offsetMs(guess, timeZone);
  return guess;
}

/** Epoch seconds and seconds past local midnight for a wall-clock slot. */
export function slotTime(date, hhmm, timeZone) {
  return { epoch: Math.floor(epochAt(date, hhmm, timeZone) / 1000), seconds: parseClock(hhmm) };
}

/** True for a real calendar day: 2024-02-29 yes, 2026-02-29 no. */
export function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // A day past the end of a month rolls over instead of failing to parse.
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** HH:MM from 00:00 to 23:59. */
export function validClock(value) {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function validTimezone(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

/** Whether seconds past local midnight fall in a target's window: `after` inclusive, `before` exclusive. */
export function inWindow(target, seconds) {
  return (target.after === undefined || seconds >= parseClock(target.after)) &&
    (target.before === undefined || seconds < parseClock(target.before));
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function parseClock(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 3600 + m * 60;
}

export function fmtClock(seconds) {
  const h = String(Math.floor(seconds / 3600)).padStart(2, "0");
  const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  return `${h}:${m}`;
}

export function weekday(date, timeZone) {
  return new Intl.DateTimeFormat("en", { timeZone, weekday: "short" }).format(
    new Date(epochAt(date, "12:00", timeZone)),
  );
}

export function humanDate(date, timeZone) {
  return new Intl.DateTimeFormat("en", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(epochAt(date, "12:00", timeZone)));
}
