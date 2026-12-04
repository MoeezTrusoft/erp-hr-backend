// src/lib/schedulePattern.js
//
// What a roster is allowed to say (HR-ROSTER-03).
//
// schedule_pattern is untyped JSON, and every consumer degrades QUIETLY on
// nonsense rather than complaining:
//
//   offDays: [8]       no such weekday, so the person is never off
//   offDays: ["Sat"]   Number("Sat") is NaN — same result
//   shift: {from:"9"}  fails the HH:MM match, so the day has no window and
//                      every scan on it is unrostered
//   cycle, no anchor   the rotation stops applying and rest days read as work
//
// Each is a silent wrong answer with a payroll cost, and this month produced
// real ones: Akash's 07:00 start against a 07:30 arrival turned 18 days into
// lates; Zubair's missing cycle left 9 artefacts nothing could clean; Tanveer's
// weekend was simply the wrong two days. All were found by eye against a
// workbook, which does not scale and did not catch them for a month.
//
// Validation belongs where the pattern is WRITTEN, not spread through every
// reader. At the write boundary a wrong roster is still cheap.
//
// This is deliberately not a schema migration. The shape is genuinely
// open-ended — rotating shifts, cycles, per-weekday hours and per-tenant notes
// have all arrived since it was created — and a validated JSON column keeps
// that flexibility while removing the silent failures, which is the part that
// actually hurt.

import { validateCheckoutWindow } from './shiftCheckout.js';
import { scheduledShifts } from './attendanceShift.js';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const isWeekday = (v) => Number.isInteger(v) && v >= 1 && v <= 7;

function checkWindow(win, label, errors) {
  if (!win || typeof win !== "object") {
    errors.push(`${label}: expected { from, to }`);
    return;
  }
  for (const end of ["from", "to"]) {
    if (!HHMM.test(String(win[end] ?? ""))) {
      errors.push(`${label}.${end}: expected HH:MM, got ${JSON.stringify(win[end])}`);
    }
  }
  if (win.checkoutCutoffTime) {
    try { validateCheckoutWindow(win); } catch (error) { errors.push(`${label}: ${error.message}`); }
  }
}

/**
 * Check a schedule_pattern before it is stored.
 *
 * Collects EVERY problem rather than stopping at the first: whoever is fixing a
 * roster should see the whole list, not discover the next one on the next save.
 *
 * @param {object|null} pattern
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateSchedulePattern(pattern) {
  const errors = [];

  if (!pattern || typeof pattern !== "object" || Array.isArray(pattern)) {
    return { valid: false, errors: ["pattern: expected an object"] };
  }

  // ── off days ────────────────────────────────────────────────────────────
  const offDays = pattern.offDays;
  if (offDays !== undefined) {
    if (!Array.isArray(offDays)) {
      errors.push("offDays: expected an array of ISO weekdays (Mon=1 .. Sun=7)");
    } else {
      for (const d of offDays) {
        if (!isWeekday(d)) {
          errors.push(`offDays: ${JSON.stringify(d)} is not an ISO weekday (Mon=1 .. Sun=7)`);
        }
      }
      if (offDays.length >= 7) {
        errors.push("offDays: off every day is not a roster");
      }
      if (new Set(offDays).size !== offDays.length) errors.push('offDays: remove duplicate weekdays');
    }
  }

  // ── on-call days (HR-ATT-ONCALL-03) ─────────────────────────────────────
  // Weekdays the person is off but may be rung in for. Informational for the
  // roster (the timesheet marks them); the call-in itself is what makes the
  // day a working day. Without a rotation an on-call day must be a day off.
  const onCall = pattern.onCallDays;
  if (onCall !== undefined) {
    if (!Array.isArray(onCall)) {
      errors.push("onCallDays: expected an array of ISO weekdays (Mon=1 .. Sun=7)");
    } else {
      for (const d of onCall) {
        if (!isWeekday(d)) errors.push(`onCallDays: ${JSON.stringify(d)} is not an ISO weekday (Mon=1 .. Sun=7)`);
        else if (!pattern.cycle && !(Array.isArray(offDays) && offDays.includes(d)))
          errors.push(`onCallDays: ${d} is a working day; an on-call day must be a day off`);
      }
      if (new Set(onCall).size !== onCall.length) errors.push("onCallDays: remove duplicate weekdays");
    }
  }

  // ── shifts ──────────────────────────────────────────────────────────────
  const rotating = Array.isArray(pattern.rotatingShifts) ? pattern.rotatingShifts : null;
  if (pattern.rotatingShifts !== undefined && !rotating) {
    errors.push("rotatingShifts: expected an array of { from, to }");
  }
  if (rotating) {
    rotating.forEach((w, i) => checkWindow(w, `rotatingShifts[${i}]`, errors));
  }
  if (pattern.shift !== undefined) checkWindow(pattern.shift, "shift", errors);
  if (pattern.shifts !== undefined) {
    if (!Array.isArray(pattern.shifts)||!pattern.shifts.length||pattern.shifts.length>4)
      errors.push('shifts: choose 1–4 non-overlapping windows');
    else {
      pattern.shifts.forEach((w,i)=>checkWindow(w,'shifts['+i+']',errors));
      if (!errors.length) {
        const mins=t=>Number(t.slice(0,2))*60+Number(t.slice(3));
        const windows=pattern.shifts.map(w=>[mins(w.from),mins(w.to)+(mins(w.to)<=mins(w.from)?1440:0)]).sort((a,b)=>a[0]-b[0]);
        if(windows.some((w,i)=>i&&w[0]<windows[i-1][1])||windows.at(-1)[1]>windows[0][0]+1440)errors.push('shifts: windows overlap');
      }
    }
    if(pattern.rotatingShifts||pattern.shiftByDay)errors.push('shifts cannot be combined with rotatingShifts or shiftByDay');
  }

  if (pattern.shiftByDay !== undefined) {
    if (!pattern.shiftByDay || typeof pattern.shiftByDay !== "object") {
      errors.push("shiftByDay: expected an object keyed by ISO weekday");
    } else {
      for (const [k, win] of Object.entries(pattern.shiftByDay)) {
        if (!isWeekday(Number(k))) {
          errors.push(`shiftByDay: ${JSON.stringify(k)} is not an ISO weekday (Mon=1 .. Sun=7)`);
        }
        checkWindow(win, `shiftByDay.${k}`, errors);
      }
    }
  }

  // HR-ROSTER-06 — the flag must agree with the hours. Windows are built from
  // from/to, so a contradicting flag only misleads the readers that trust it.
  if (pattern.crossesMidnight !== undefined) {
    if (typeof pattern.crossesMidnight !== "boolean") {
      errors.push("crossesMidnight: expected true or false");
    } else if (HHMM.test(String(pattern.shift?.from)) && HHMM.test(String(pattern.shift?.to))) {
      const crosses = pattern.shift.to <= pattern.shift.from;
      if (crosses !== pattern.crossesMidnight) {
        errors.push(`crossesMidnight: ${pattern.shift.from}-${pattern.shift.to} ${crosses ? "ends the next day" : "ends the same day"}, so it must be ${crosses}`);
      }
    }
  }

  // Without one of these, nothing knows when the person works: every scan is
  // unrostered and grouping falls back to the calendar day, which is the exact
  // defect the sessionisation rewrite existed to remove.
  if (pattern.shift === undefined && !rotating?.length && !pattern.shifts?.length) {
    errors.push("pattern: needs a shift or rotatingShifts — otherwise no day has a window");
  }

  // ── rotation phase ──────────────────────────────────────────────────────
  if (pattern.cycle !== undefined) {
    const c = pattern.cycle;
    if (!c || typeof c !== "object") {
      errors.push("cycle: expected { days, anchor, offIndex }");
    } else {
      const days = Number(c.days);
      const daysOk = Number.isInteger(days) && days > 0;
      if(c.sequence !== undefined && (!Array.isArray(c.sequence) || c.sequence.length !== days || c.sequence.some(i=>i!==null&&(!Number.isInteger(i)||i<0||i>=(rotating?.length||0))))) errors.push('cycle.sequence: choose one shift index or null per cycle day');
      if (!daysOk) {
        errors.push(`cycle.days: expected a positive integer, got ${JSON.stringify(c.days)}`);
      }
      if (!ISO_DATE.test(String(c.anchor ?? ""))) {
        errors.push(`cycle.anchor: expected YYYY-MM-DD, got ${JSON.stringify(c.anchor)}`);
      }
      else {
        const anchor = new Date(`${c.anchor}T00:00:00Z`);
        if (!Number.isFinite(+anchor) || anchor.toISOString().slice(0,10) !== c.anchor) errors.push('cycle.anchor: invalid calendar date');
      }
      // A rest position may be a single index (3-day "work, work, off") or a
      // list of them (4-day "day, night, off, off"). Both spellings are read by
      // workingDay.service, which normalises to a Set.
      const offs = c.offIndex===undefined && Array.isArray(c.sequence) ? [] : Array.isArray(c.offIndex) ? c.offIndex : [c.offIndex];
      if (!offs.length && !Array.isArray(c.sequence)) {
        errors.push("cycle.offIndex: an off-index array must not be empty");
      }
      for (const raw of offs) {
        const off = Number(raw);
        if (!Number.isInteger(off) || off < 0 || (daysOk && off >= days)) {
          errors.push(
            `cycle.offIndex: expected 0..${daysOk ? days - 1 : "days-1"}, `
            + `got ${JSON.stringify(raw)}`,
          );
        }
      }
    }
  }

  if (pattern.breaks !== undefined) {
    if (!Array.isArray(pattern.breaks)) errors.push('breaks: expected an array');
    else pattern.breaks.forEach((b,i)=>{
      checkWindow(b,`breaks[${i}]`,errors);
      if(typeof b.paid !== 'boolean')errors.push(`breaks[${i}].paid: choose paid or unpaid`);
    });
  }
  if(pattern.cycle?.sequence?.every(i=>i==null))errors.push('cycle.sequence: at least one day must work');
  if(pattern.maxConsecutiveDays!=null && !Number.isInteger(pattern.maxConsecutiveDays))errors.push('maxConsecutiveDays: use whole days');
  for(const [key,max] of [['minRestHours',24],['maxConsecutiveDays',31],['maxHoursPerWeek',168]]) {
    if(pattern[key] != null && (!Number.isFinite(pattern[key]) || pattern[key]<0 || pattern[key]>max))errors.push(`${key}: must be between 0 and ${max}`);
  }

  const hasCutoff=[pattern.shift,...(Array.isArray(pattern.shifts)?pattern.shifts:[]),...(Array.isArray(rotating)?rotating:[]),...Object.values(pattern.shiftByDay||{})].some(w=>w?.checkoutCutoffTime);
  if (!errors.length && hasCutoff) {
    // Cover weekdays and a complete rotation, including the transition back
    // to its first day. The next scheduled start bounds every explicit cutoff.
    const first = new Date(`${pattern.cycle?.anchor || '2026-01-05'}T00:00:00Z`);
    const days = Math.min(740, Math.max(14, Number(pattern.cycle?.days || 7) * 2 + 2));
    let previous = null;
    for (let i = 0; i < days; i++) {
      const day = new Date(+first + i * 86400000);
      if (pattern.offDays?.includes(day.getUTCDay() || 7)) continue;
      for (const shift of scheduledShifts(pattern, day)) {
        if (previous?.checkoutCutoff && +previous.checkoutCutoff > +shift.start - 3600000)
          errors.push('Latest checkout must be at least one hour before the next scheduled shift starts');
        previous = shift;
      }
    }
  }
  return { valid: errors.length === 0, errors: [...new Set(errors)] };
}

/**
 * HR-ROSTER-06b — the flag is derived from the hours, so a stale one is corrected, not refused. A request filed from an
 * earlier night pattern can carry crossesMidnight:true onto a day shift; refusing it at approval left Management unable
 * to apply a decision nobody could fix. The evaluator never reads the flag, so setting it right changes no evaluation.
 */
export function settleCrossesMidnight(pattern) {
  const from = pattern?.shift?.from;
  const to = pattern?.shift?.to;
  if (typeof pattern?.crossesMidnight !== "boolean" || !HHMM.test(String(from)) || !HHMM.test(String(to)))
    return pattern;
  const crosses = to <= from;
  return crosses === pattern.crossesMidnight ? pattern : { ...pattern, crossesMidnight: crosses };
}

/** Throwing form, for write paths that should refuse rather than branch. */
export function assertSchedulePattern(pattern) {
  const { valid, errors } = validateSchedulePattern(pattern);
  if (!valid) {
    throw Object.assign(
      new Error(`invalid schedule pattern: ${errors.join("; ")}`),
      { status: 400, errors },
    );
  }
  return pattern;
}
