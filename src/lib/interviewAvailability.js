// HR-REC-INVITE — pure helpers for "when is everyone free?". No database here:
// the scheduling service loads shifts, schedules, leave, holidays and existing
// interviews and hands them in, so these rules can be tested on their own.
//
// Times are kept as real instants (Date). A "day" is a company-local civil date
// (YYYY-MM-DD) in the company zone; work hours like "09:00" are read in that
// zone. Windows are [{ start: Date, end: Date }], always sorted and disjoint.
import { scheduledShifts } from "./attendanceShift.js";
import { DEFAULT_HOLIDAY_ZONE } from "./holidayDates.js";

export const ZONE = DEFAULT_HOLIDAY_ZONE || "Asia/Karachi";
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

// Used when an interviewer has neither a shift nor a work schedule on file.
export const DEFAULT_WORK = { days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" };

/** Minutes the zone is ahead of UTC at `instant`. */
export function zoneOffsetMinutes(instant, zone = ZONE) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const n = (t) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / MIN_MS);
}

/** The instant of local wall time `hhmm` on civil date `day` in `zone`. */
export function zonedTime(day, hhmm, zone = ZONE) {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const [y, mo, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, mo - 1, d, Number(m[1]), Number(m[2]));
  // Two passes settle the offset even across a DST change.
  let t = guess - zoneOffsetMinutes(new Date(guess), zone) * MIN_MS;
  t = guess - zoneOffsetMinutes(new Date(t), zone) * MIN_MS;
  return new Date(t);
}

/** Civil date (YYYY-MM-DD) of `instant` in `zone`. */
export function localDay(instant, zone = ZONE) {
  return new Date(instant.getTime() + zoneOffsetMinutes(instant, zone) * MIN_MS).toISOString().slice(0, 10);
}

/** Local wall time "HH:MM" of `instant` in `zone`. */
export function localTime(instant, zone = ZONE) {
  return new Date(instant.getTime() + zoneOffsetMinutes(instant, zone) * MIN_MS).toISOString().slice(11, 16);
}

/** Every civil date from `from` to `to` inclusive. */
export function eachDay(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** ISO weekday 1 (Mon) … 7 (Sun) of a civil date. */
export const isoWeekday = (day) => ((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;

function windowFrom(day, from, to, zone) {
  const start = zonedTime(day, from, zone);
  let end = zonedTime(day, to, zone);
  if (!start || !end) return null;
  if (end <= start) end = new Date(end.getTime() + DAY_MS); // overnight shift
  return { start, end };
}

/**
 * Working hours of one person on one civil day, and where they came from.
 * Priority: a shift assignment for that date, then the work schedule in force,
 * then the default office week.
 * @returns {{ windows: {start:Date,end:Date}[], source: 'shift'|'schedule'|'default', off?: string }}
 */
export function workWindows({ day, assignment, schedule, zone = ZONE, fallback = DEFAULT_WORK }) {
  if (assignment) {
    if (assignment.status && assignment.status !== "on_shift") {
      const off = { on_leave: "On leave", holiday: "Holiday", off: "Day off" }[assignment.status] || "Not working";
      return { windows: [], source: "shift", off };
    }
    const w = windowFrom(day, assignment.fromTime || fallback.from, assignment.toTime || fallback.to, zone);
    return { windows: w ? [w] : [], source: "shift" };
  }
  if (schedule?.schedule_pattern) {
    // attendanceShift reads shift times as hours on a UTC midnight; take the
    // wall-clock hours from it and place them in the company zone.
    const shifts = scheduledShifts(schedule.schedule_pattern, new Date(`${day}T00:00:00Z`));
    const windows = shifts
      .filter((s) => s.start && s.end)
      .map((s) => windowFrom(day, s.start.toISOString().slice(11, 16), s.end.toISOString().slice(11, 16), zone))
      .filter(Boolean);
    return { windows, source: "schedule", ...(windows.length ? {} : { off: "Not a working day" }) };
  }
  if (!fallback.days.includes(isoWeekday(day))) return { windows: [], source: "default", off: "Weekend" };
  return { windows: [windowFrom(day, fallback.from, fallback.to, zone)], source: "default" };
}

/** Remove every busy interval (each padded by `bufferMin` on both sides). */
export function subtract(windows, busy, bufferMin = 0) {
  const pad = bufferMin * MIN_MS;
  let out = windows.map((w) => ({ start: w.start, end: w.end }));
  for (const b of busy) {
    const bs = b.start.getTime() - pad;
    const be = b.end.getTime() + pad;
    const next = [];
    for (const w of out) {
      if (be <= w.start.getTime() || bs >= w.end.getTime()) {
        next.push(w);
        continue;
      }
      if (bs > w.start.getTime()) next.push({ start: w.start, end: new Date(bs) });
      if (be < w.end.getTime()) next.push({ start: new Date(be), end: w.end });
    }
    out = next;
  }
  return out.filter((w) => w.end > w.start);
}

/** Time when both window lists are free. */
export function intersect(a, b) {
  const out = [];
  for (const x of a) {
    for (const y of b) {
      const start = Math.max(x.start.getTime(), y.start.getTime());
      const end = Math.min(x.end.getTime(), y.end.getTime());
      if (end > start) out.push({ start: new Date(start), end: new Date(end) });
    }
  }
  return out.sort((p, q) => p.start - q.start);
}

/**
 * Start times of every `durationMin` slot that fits inside `windows`, on a
 * `stepMin` grid of local wall time (so slots start on :00 / :30), not before
 * `notBefore`.
 */
export function slotsIn(windows, { durationMin, stepMin = 30, notBefore = null, zone = ZONE }) {
  const out = [];
  const dur = durationMin * MIN_MS;
  const step = stepMin * MIN_MS;
  for (const w of windows) {
    const offset = zoneOffsetMinutes(w.start, zone) * MIN_MS;
    // First grid point at or after the window start, measured in local time.
    let t = Math.ceil((w.start.getTime() + offset) / step) * step - offset;
    if (notBefore && t < notBefore.getTime()) {
      t = Math.ceil((notBefore.getTime() + offset) / step) * step - offset;
    }
    for (; t + dur <= w.end.getTime(); t += step) out.push({ start: new Date(t), end: new Date(t + dur) });
  }
  return out;
}

/** True when [start, end) overlaps any busy interval padded by `bufferMin`. */
export function clashes({ start, end }, busy, bufferMin = 0) {
  const pad = bufferMin * MIN_MS;
  return busy.some((b) => start.getTime() < b.end.getTime() + pad && end.getTime() > b.start.getTime() - pad);
}
