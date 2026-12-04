// src/services/timesheetReport.service.js
//
// HR → Timesheet read screen backend: KPI cards, two graphs, and the
// check-in/out table.
//
// AUTHORITY: every read uses the STORED Attendance.status (enum
// StatusAttendance: PRESENT | ABSENT | LATE | HALF_DAY | MISSING_CHECKIN |
// MISSING_CHECKOUT | WEEKLY_OFF | HOLIDAY | ON_LEAVE) and STORED
// Attendance.work_mode ("Remote" | "Onsite" | "Hybrid"). We NEVER re-derive
// status from check_in/check_out — the stored value is the source of truth
// (it was computed at punch time with the tenant's shift rules).
//
// TENANCY: Attendance is a C.2 (camelCase `tenantId`) FORCE-RLS table, so its
// reads fold the tenant via scopedWhere(tenantId, where). Employee carries the
// snake_case `tenant_id` column, so employee counts use scopedEmployeeWhere.
//
// PERIOD DEFAULT: when from/to (or month) are omitted we default to the CURRENT
// calendar month, computed from new Date().
import { todayInPakistan, visibleTimesheetRows } from "../lib/timesheetVisibility.js";
import { applyTimesheetColumnFilters, shiftSortKey } from "../lib/timesheetFilters.js";
import { waitStageLabel } from "../lib/approvalMatrix.js";
import prisma from "../lib/prisma.js";
import { scopedWhere, scopedEmployeeWhere } from "../lib/tenancy.js";
import logger from "../lib/logger.js";
import { loadAttendanceRuntime } from '../lib/attendanceRuntime.js';
import { completeTimesheetRows } from '../lib/timesheetRows.js';
import { rowAnomalies } from '../lib/timesheetRowAnomalies.js';
import { appealInfo, appealsByOriginal } from '../lib/attendanceCaseAppeal.js';
import { isSystemClosedRequest } from '../lib/attendanceRequestState.js';
import { computeAnomalyDeadline } from './attendanceAnomalyRequest.service.js';
import { RULE_TYPES } from '../lib/attendanceAnomalyRules.js';
import { attendanceActorCodes } from '../lib/attendanceActorCodes.js';

// Statuses that count as "showed up" for a working day.
// T&A-RULE-06 — EARLY_CHECKOUT is an attended (half-credit) day: it counts as
// present here, never as a late arrival.
const PRESENT_STATUSES = ["PRESENT", "LATE", "HALF_DAY", "EARLY_CHECKOUT"];
// Statuses that count as a late arrival.
const LATE_STATUSES = ["LATE", "HALF_DAY"];
// T&A-KPI-EARLY-01 (operator 2026-10-06) — the timesheet KPI row reports
// EARLY CHECKOUT days instead of the WFH/Remote headcount. A remote shift is
// not an attendance exception; leaving before the rostered end IS.
const EARLY_CHECKOUT_STATUSES = ["EARLY_CHECKOUT"];

// UI-FIX-2026-09-15 (#9) — stored statuses that mean a person was rostered in
// but NOT satisfactorily present. The weekly tooltip lists these by name, so
// "98% with no absentees" becomes impossible: the gap IS listed.
const ATTENDANCE_PROBLEM_STATUSES = new Set(["ABSENT", "MISSING_CHECKIN", "MISSING_CHECKOUT"]);
// HR-RECON-02 — days nobody was rostered in. These come OUT of every
// denominator: they are not days somebody failed to attend, they are days
// nobody was due. Same set the reconciliation report excludes, so the two
// cannot drift apart.
const NON_WORKING_STATUSES = ["WEEKLY_OFF", "HOLIDAY", "ON_LEAVE"];
// TS-WEEKLY-01 (operator item 4, 2026-09-17) — a day with an UNRESOLVED
// missing punch is neither present nor a verdict: it is a question the
// employee is still answering. Counting it expected-but-not-present is what
// held the weekly bars at 98/96% while the tooltip (ABSENT-only, same rule as
// the Absentees KPI) showed zero absentees. Unresolved MISSING_* drops out of
// BOTH numerator and denominator; a RESOLVED one (punch filled) is a normal
// working day again. Same asymmetry the KPI tile already uses, so the bar and
// the tile can never disagree.
const UNRESOLVED_MISSING_STATUSES = ["MISSING_CHECKIN", "MISSING_CHECKOUT"];
// TS-AWAITING-OFF-01 (operator, 2026-10-28) — "Awaiting attendance" is not a
// record. A shift still in progress, or one whose setup is not published, has no
// verdict yet, so it is neither a day somebody attended nor a day they missed.
// It is not listed in the table (see listCheckInOuts) and drops out of every
// denominator here, so an old stored row can never inflate the shifts owed or
// dilute attendance and absenteeism.
const NOT_YET_SCORED_STATUSES = ["PENDING_ATTENDANCE", "SETUP_REQUIRED"];
// work_mode values that count as remote/WFH.
const REMOTE_MODES = ["Remote", "Hybrid"];

// HR-ATT-ELIG-01 (2026-09-14) — who may appear in a timesheet report at all.
//
// The KPIs, both graphs and the table previously counted EVERY employee row
// (and, via the unfiltered ABSENT store, rows for people who had already
// left). Reported symptoms this fixes: "terminated employees (Shiza, Afzal,
// Affan) participate as absentees" and Meesam counted during his Aug 20 –
// Sep 3 termination gap. Rules:
//   * Employee.payroll_included = false → HR excluded them from attendance
//     and payroll altogether (HR-PAY-ELIG-01). Never count them.
//   * Employee.status = 'Inactive' → separated. Their historic rows stay in
//     the DB (payroll history), but they must not surface as today's
//     absentees. Obaid (terminated 2026-09-08) was charged again on the 9th.
//   * Employment periods: an employee whose termination date has passed (last
//     period endDate before the report window) is out; Meesam's Aug gap is
//     covered by the ABSENT-row cleanup, since the rows already exist.
// The single source of this predicate is eligibilityGuard() below so the
// KPI count, both graphs and the table cannot drift apart.
async function eligibilityEmployeeIds(tenantId, windowStart) {
  const employees = await prisma.employee.findMany({
    where: scopedEmployeeWhere(tenantId, {
      payroll_included: true,
      attendanceInputMode: {not:"MANUAL_MONTHLY"},
    }),
    select: { id: true, status: true },
  });
  const ids = employees.map((e) => e.id);

  // TIMESHEET-ELIG-02 (2026-09-16) — employment SPANS, not "separated = gone".
  //
  // The old rule dropped an employee whose LAST period ended before the window,
  // and separately dropped everyone with status Inactive. Both halves erased
  // LEGITIMATE in-window history:
  //   * Obaid, terminated 2026-09-08: his Sep 1–8 rows must still show in the
  //     September table ("Obaid's timesheet is not available for September").
  //   * Meesam, suspended Aug 20 and re-hired Sep 4: his OLD period ends Aug 20,
  //     so "last period before the window" dropped him from September entirely
  //     even though his re-hire period covers it from Sep 4.
  //
  // New rules:
  //   * An employee stays in the id set when ANY employment period intersects
  //     the window (open endDate, or endDate >= windowStart), or when they have
  //     no period rows at all (legacy employees predate the model).
  //   * `status: Inactive` no longer removes the id — the SPAN decides. Only an
  //     Inactive employee whose every period ended BEFORE the window drops, so
  //     a data gap can never resurface a leaver forever.
  //
  // Consumers additionally filter ROWS per-day with employmentEndByEmployee:
  // a row dated after the person's last period end is not theirs to show, and
  // a not-yet-re-hired person's pre-hire days stay excluded by their periods'
  // absence (no row should exist there anyway).
  let employmentEndByEmployee = new Map();
  let periodExcluded = new Set();
  if (ids.length) {
    const rows = await prisma.employmentPeriod.findMany({
      where: { employeeId: { in: ids } },
      select: { employeeId: true, startDate: true, endDate: true },
    });
    const hasOpenOrFuture = new Set();
    const lastEnd = new Map();
    for (const p of rows) {
      if (p.endDate == null || p.endDate.getTime() >= windowStart.getTime()) {
        hasOpenOrFuture.add(p.employeeId);
      }
      if (p.endDate != null) {
        const prev = lastEnd.get(p.employeeId);
        if (!prev || p.endDate.getTime() > prev.getTime()) lastEnd.set(p.employeeId, p.endDate);
      }
    }
    const win = windowStart.getTime();
    for (const e of employees) {
      const personRows = rows.filter((p) => p.employeeId === e.id);
      if (!personRows.length) {
        // No period rows at all. Legacy behaviour: Active stays, Inactive drops.
        if (e.status === "Inactive") periodExcluded.add(e.id);
        continue;
      }
      if (hasOpenOrFuture.has(e.id)) {
        // A period covers (or outlives) the window start → eligible. Their
        // per-day span cap is their last endDate, if any (rehire case: the
        // old spell's end caps nothing because the open period is later —
        // lastEnd still holds the OLD spell, so only cap when the person has
        // NO open period).
        if (e.status === "Inactive" || lastEnd.has(e.id)) {
          const hasOpen = personRows.some((p) => p.endDate == null);
          if (!hasOpen) employmentEndByEmployee.set(e.id, lastEnd.get(e.id) ?? null);
        }
        continue;
      }
      // Every period ended before the window start.
      if (e.status === "Inactive") {
        periodExcluded.add(e.id);
      } else {
        // Not marked Inactive but all periods closed pre-window: keep visible
        // up to the last end (span-capped) rather than vanish mid-history.
        employmentEndByEmployee.set(e.id, lastEnd.get(e.id) ?? null);
      }
    }
  }
  const eligible = ids.filter((id) => !periodExcluded.has(id));
  // Empty list must match NOTHING, not everything: Prisma treats `in: []` as
  // a guaranteed-empty set, which is exactly what we want — keep [-1] out.
  return { eligible, excludedCount: periodExcluded.size, employmentEndByEmployee };
}

/**
 * TIMESHEET-ELIG-02 — drop rows dated AFTER the employee's employment ended
 * (per-day span enforcement). Rows up to and including the end date stay.
 */
function filterRowsByEmploymentSpan(rows, employmentEndByEmployee) {
  if (!employmentEndByEmployee?.size) return rows;
  return rows.filter((r) => {
    const end = employmentEndByEmployee.get(r.employeeId);
    return end == null || r.date.getTime() <= end.getTime();
  });
}

// ── Anomaly-request pick ────────────────────────────────────────────────────

const FORM_SOURCE_KINDS = ["REGULARIZATION", "PAPER_FORM"];
const SETTLED_EVIDENCE_STATES = new Set(["RESOLVED", "SUPERSEDED"]);

// TS-REQ-PICK-01 — which anomaly row of an employee-day carries the day's
// request story. A raised case (`id@factHash` approval exists) outranks an
// employee form, which outranks a grading row; a live case outranks a settled
// one; ties keep the first entry, i.e. the newest (the fetch is createdAt desc).
export function pickDayAnomaly(list = [], approvalByAnomaly) {
  const rank = (an) => {
    let score = 0;
    if (approvalByAnomaly?.has(String(an.id))) score += 4;
    if (FORM_SOURCE_KINDS.includes(String(an.sourceKind ?? "").toUpperCase())) score += 2;
    if (!SETTLED_EVIDENCE_STATES.has(String(an.evidenceState ?? "").toUpperCase())) score += 1;
    return score;
  };
  let best = null;
  let bestRank = -1;
  for (const an of list) {
    const score = rank(an);
    if (score > bestRank) {
      best = an;
      bestRank = score;
    }
  }
  return best;
}

// ── Date helpers ────────────────────────────────────────────────────────────

// Start of a UTC day.
function startOfDay(d) {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  return x;
}

// End of a UTC day (23:59:59.999).
function endOfDay(d) {
  const x = new Date(d);
  x.setUTCHours(23, 59, 59, 999);
  return x;
}

// Parse an ISO date string to a Date, or null when absent/invalid.
function parseDate(raw) {
  if (raw == null || raw === "") return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Resolve a [from,to] window. Defaults to the current calendar month.
// Exported for timesheetSubmission.service (TS-SUBMIT-01) so the submission
// window and every report window are computed by the same rule.
export function resolvePeriod(from, to) {
  const now = new Date();
  const parsedFrom = parseDate(from);
  const parsedTo = parseDate(to);
  const start = parsedFrom
    ? startOfDay(parsedFrom)
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = parsedTo
    ? endOfDay(parsedTo)
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59, 999));
  return { from: start, to: end };
}

// Resolve a "YYYY-MM" month string to its calendar-month bounds. Defaults to
// the current month when absent/invalid.
function resolveMonth(month) {
  const now = new Date();
  let year = now.getUTCFullYear();
  let mon = now.getUTCMonth(); // 0-based
  if (typeof month === "string") {
    const m = month.match(/^(\d{4})-(\d{2})$/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]) - 1;
      if (Number.isFinite(y) && mo >= 0 && mo <= 11) {
        year = y;
        mon = mo;
      }
    }
  }
  const start = new Date(Date.UTC(year, mon, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, mon + 1, 0, 23, 59, 59, 999));
  const label = `${year}-${String(mon + 1).padStart(2, "0")}`;
  return { year, mon, start, end, label };
}

// HR-RECON-02 — isWorkingDay() and countWorkingDays() lived here and hardcoded
// Mon-Sat. Both are gone rather than left unused: whether a day is a working
// one is a property of that employee's ROSTER, never of the weekday, and a
// helper that says otherwise is an invitation to reintroduce the bug. What a
// day was is now read from the stored status (HR-ATT-STATUS-01).

// Split a calendar month into successive Week 1..N chunks. Each week runs from
// its first day up to the following Sunday (inclusive) so a "week" is a
// Mon–Sun calendar week clipped to the month bounds. The first chunk starts on
// day 1 of the month regardless of weekday.
function monthWeeks(monthStart, monthEnd) {
  // UI-FIX-2026-09-14 — COHERENT WEEKS. The old chunking clipped Mon–Sun weeks
  // to the month edge, so a month opening mid-week produced a 1–2 day "Week 1"
  // stub: August 2026 (starts Saturday) rendered SIX weeks with Week 1 = 0%
  // and Week 6 = a lone Aug 31. Rule now: an edge chunk shorter than 4 days
  // MERGES into its neighbour (leading stub extends week 1, trailing stub
  // extends the last week), so every month yields 4–5 honest weeks.
  const raw = [];
  let cursor = startOfDay(monthStart);
  const last = startOfDay(monthEnd);
  while (cursor.getTime() <= last.getTime()) {
    // End of this week = the coming Sunday (getUTCDay 0), clipped to month end.
    const weekEnd = new Date(cursor);
    const dow = weekEnd.getUTCDay();
    const daysToSunday = (7 - dow) % 7;
    weekEnd.setUTCDate(weekEnd.getUTCDate() + daysToSunday);
    const clippedEnd = weekEnd.getTime() > last.getTime() ? new Date(last) : weekEnd;
    raw.push({ from: startOfDay(cursor), to: endOfDay(clippedEnd) });
    cursor = startOfDay(clippedEnd);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const weeks = [];
  for (let i = 0; i < raw.length; i++) {
    const spanDays = Math.round((raw[i].to.getTime() - raw[i].from.getTime()) / (24 * 3600 * 1000)) + 1;
    const isFirst = weeks.length === 0;
    const isLast = i === raw.length - 1;
    if (spanDays < 4 && isFirst && raw.length > 1) {
      // Leading stub: fold into the NEXT chunk by extending this one's end.
      raw[i + 1].from = raw[i].from;
      continue; // drop this chunk; next iteration carries the merged span
    }
    if (spanDays < 4 && isLast && weeks.length > 0) {
      // Trailing stub: extend the previous week's end over it.
      weeks[weeks.length - 1].to = raw[i].to;
      continue;
    }
    weeks.push({ from: raw[i].from, to: raw[i].to });
  }
  return weeks.map((w, i) => ({ label: `Week ${i + 1}`, from: w.from, to: w.to }));
}

// Map a date to its Week N label within the month's week chunks.
function weekLabelFor(date, weeks) {
  const t = date.getTime();
  for (const w of weeks) {
    if (t >= w.from.getTime() && t <= w.to.getTime()) return w.label;
  }
  return weeks.length ? weeks[weeks.length - 1].label : "Week 1";
}

// ── KPIs ────────────────────────────────────────────────────────────────────

/**
 * Timesheet KPI cards over [from,to] (default = current calendar month).
 *
 * DEFINITIONS (computed from the STORED status/work_mode):
 *   totalEmployees : count of tenant Employee rows (scopedEmployeeWhere).
 *   present        : DISTINCT employeeIds that showed up — status in
 *                    (PRESENT, LATE, HALF_DAY) at least once in the window.
 *   lateArrivals   : COUNT of Attendance ROWS with status in (LATE, HALF_DAY).
 *   wfhRemote      : DISTINCT employeeIds with work_mode in ("Remote","Hybrid").
 *   absentees      : DISTINCT employeeIds with status ABSENT.
 *
 * @param {{tenantId:string|null, from?:string, to?:string}} args
 * @returns {Promise<{present:number,lateArrivals:number,wfhRemote:number,absentees:number,totalEmployees:number,period:{from:string,to:string}}>}
 */
export async function getTimesheetKpis({ tenantId, from, to, employeeId, _withDeltas = true }) {
  const period = resolvePeriod(from, to);

  // HR-FE-UNBLOCK-01 — optional single-employee scope, so a person's own
  // profile can show their own KPIs. Omitted keeps the tenant-wide behaviour
  // every existing caller relies on.
  const scopedEmployeeId = employeeId == null ? null : Number(employeeId);

  // HR-ATT-ELIG-01 — total headcount and every set below count ELIGIBLE
  // employees only (tenant-scoped, payroll-included, not separated, not
  // terminated before the window). Without this, separated people surfaced as
  // today's absentees forever.
  const { eligible, employmentEndByEmployee } = await eligibilityEmployeeIds(tenantId, period.from);
  const eligibleFilter = scopedEmployeeId == null
    ? { employeeId: { in: eligible } }
    : { employeeId: scopedEmployeeId };

  // `rows` must be rebindable: TIMESHEET-ELIG-02 span-caps it in place below.
  let rows;
  const totalEmployees = await prisma.employee.count({
    where: scopedEmployeeWhere(
      tenantId,
      scopedEmployeeId == null ? { id: { in: eligible } } : { id: scopedEmployeeId },
    ),
  });
  rows = await prisma.attendance.findMany({
    where: scopedWhere(tenantId, { ...eligibleFilter, date: { gte: period.from, lte: period.to } }),
    select: { employeeId: true, status: true, work_mode: true, date: true },
  });

  // TIMESHEET-ELIG-02 — rows past the person's employment end never count
  // (Obaid's post-termination rows, if any survive, stay invisible).
  rows = filterRowsByEmploymentSpan(rows, employmentEndByEmployee);

  const presentEmp = new Set();
  const wfhEmp = new Set();
  const absentEmp = new Set();
  let lateArrivals = 0;
  let earlyCheckouts = 0;

  for (const r of rows) {
    if (PRESENT_STATUSES.includes(r.status)) presentEmp.add(r.employeeId);
    if (LATE_STATUSES.includes(r.status)) lateArrivals += 1;
    if (EARLY_CHECKOUT_STATUSES.includes(r.status)) earlyCheckouts += 1;
    if (r.status === "ABSENT") absentEmp.add(r.employeeId);
    if (r.work_mode && REMOTE_MODES.includes(r.work_mode)) wfhEmp.add(r.employeeId);
  }

  // availableShifts (operator item 11, 2026-09-15) — the true denominator:
  // every rostered shift the tenant OWED in the window, counting each stored
  // row once. Rows the roster never owed (rest days, holidays, leaves) are
  // excluded, and employment spans are enforced by the writer (separated
  // employees stop gaining rows). Feeds the FE "X / Y shifts" denominators.
  const availableShifts = rows.reduce((n, r) => {
    if (NON_WORKING_STATUSES.includes(r.status)) return n;
    if (NOT_YET_SCORED_STATUSES.includes(r.status)) return n;
    return n + 1;
  }, 0);

  // Operator item 5 (2026-09-15) — machine-detected exceptions MINUS the ones
  // with their own tiles (absent + late arrivals are LATE_CHECKIN/ABSENT
  // anomalies). Backed by attendance_anomalies, which the evaluator now
  // persists (HR-ATT-ANOM-PERSIST-01) — before that this count was
  // structurally zero.
  // Guarded: some callers (unit tests) inject a Prisma stub without the
  // anomaly delegate; production always has it.
  // §364 (operator, 2026-11-04) — the same tile on the employee profile must
  // count what the Timesheet tile counts: cases that are open under the CURRENT
  // rules. It used to count every case ever detected in the window, so a decided
  // or a superseded rules-v1 row kept inflating it. (The Timesheet tile resolves
  // a day settled by an older decision through attendanceRules' `decided` check;
  // this per-employee KPI applies the status/version/evidence filters only.)
  const anomalies = prisma.attendanceAnomaly?.count
    ? await prisma.attendanceAnomaly.count({
        where: scopedWhere(tenantId, {
          ...eligibleFilter,
          date: { gte: period.from, lte: period.to },
          type: { notIn: ["ABSENT", "LATE_CHECKIN"] },
          rulesVersion: 2,
          status: "PENDING",
          evidenceState: "ACTIVE",
        }),
      })
    : 0;

  // Operator item 10 (2026-09-15) — each tile carries a vs-last-month delta
  // (percentage, signed). No baseline (previous value 0) → null, the FE shows
  // "–". The window is mirrored: same span immediately before this one. The
  // baseline call passes _withDeltas:false — otherwise this would recurse
  // forever.
  let deltas = null;
  if (_withDeltas) {
    const spanMs = period.to.getTime() - period.from.getTime();
    const prev = await getTimesheetKpis({
      tenantId,
      from: new Date(period.from.getTime() - spanMs - 1).toISOString(),
      to: new Date(period.from.getTime() - 1).toISOString(),
      employeeId,
      _withDeltas: false,
    });
    const pct = (cur, before) =>
      before > 0 ? Math.round(((cur - before) / before) * 100) : null;
    deltas = {
      absentees: pct(absentEmp.size, prev.absentees),
      lateArrivals: pct(lateArrivals, prev.lateArrivals),
      earlyCheckouts: pct(earlyCheckouts, prev.earlyCheckouts),
      wfhRemote: pct(wfhEmp.size, prev.wfhRemote),
      anomalies: pct(anomalies, prev.anomalies ?? 0),
    };
  }

  return {
    present: presentEmp.size,
    lateArrivals,
    // T&A-KPI-EARLY-01 — early-checkout DAYS in the window.
    earlyCheckouts,
    wfhRemote: wfhEmp.size,
    absentees: absentEmp.size,
    totalEmployees,
    availableShifts,
    anomalies,
    deltas,
    period: { from: period.from.toISOString(), to: period.to.toISOString() },
  };
}

// ── GRAPH 1: weekly attendance % (horizontal bar) ───────────────────────────

/**
 * Weekly attendance percentage for the month (default current month).
 *
 * For each Mon–Sun week chunk of the month:
 *   presentDays  = COUNT of Attendance rows in that week with status in
 *                  (PRESENT, LATE, HALF_DAY).
 *   expectedDays = COUNT of rows in that week that are NOT WEEKLY_OFF,
 *                  HOLIDAY or ON_LEAVE — the days somebody was rostered in.
 *   attendancePct = round(presentDays / expectedDays * 100), 0 on divide-by-zero.
 *
 * @param {{tenantId:string|null, month?:string}} args
 * @returns {Promise<{month:string, weeks:Array<{label:string,from:string,to:string,attendancePct:number}>}>}
 */
/**
 * UI-FIX-2026-09-14 (operator item 5) — coherent per-day month grid for the
 * "My attendance" heatmap. The FE derived it from the first 100 rows of the
 * table fetch, so late pages silently dropped days and the grid disagreed
 * with the charts. Here every calendar day of the month comes from the same
 * STORED statuses the KPIs/charts use, so all widgets on the screen agree.
 *
 * Per day:
 *   present = rows with a working status (PRESENT | LATE | HALF_DAY)
 *   absent  = ABSENT rows
 *   weekend / holiday / onLeave = the respective non-working counts
 *   noData = true only when NO row exists at all for that day (future days,
 *            or a pre-import gap) — the heatmap can render it distinctly.
 *
 * @param {{tenantId:string|null, month?:string, employeeId?:string|number}} args
 * @returns {Promise<{month:string, days:Array<{date:string,day:number,present:number,absent:number,weekend:number,holiday:number,onLeave:number,total:number,noData:boolean}>}>}
 */
export async function getAttendanceMonthGrid({ tenantId, month, employeeId }) {
  const { start, end, label } = resolveMonth(month);
  const where = { date: { gte: start, lte: end } };
  let gridSpanEnds = null; // TIMESHEET-ELIG-02 span caps (tenant-wide path only)
  const asNum = employeeId != null ? Number(employeeId) : null;
  if (asNum != null && Number.isFinite(asNum)) where.employeeId = asNum;
  else if (employeeId) where.employeeId = employeeId;
  else {
    const { eligible, employmentEndByEmployee } = await eligibilityEmployeeIds(tenantId, start);
    where.employeeId = { in: eligible };
    gridSpanEnds = employmentEndByEmployee;
  }

  let rows = await prisma.attendance.findMany({
    where: scopedWhere(tenantId, where),
    select: { date: true, status: true, employee: { select: EMPLOYEE_SELECT } },
  });
  // TIMESHEET-ELIG-02 — span-cap before daily aggregation.
  rows = filterRowsByEmploymentSpan(rows, gridSpanEnds);

  const byDay = new Map();
  for (const r of rows) {
    const key = startOfDay(r.date).toISOString().slice(0, 10);
    const bucket = byDay.get(key) ?? {
      present: 0,
      absent: 0,
      weekend: 0,
      holiday: 0,
      onLeave: 0,
      total: 0,
      absentees: [],
    };
    bucket.total += 1;
    if (PRESENT_STATUSES.includes(r.status)) bucket.present += 1;
    else if (r.status === "ABSENT") {
      bucket.absent += 1;
      // TIMESHEET-ABSENTEE-02 — per-day names for the heatmap tooltip
      // (operator item 3): who was absent ON THIS DAY, ABSENT-only, same rule
      // as the weekly tooltip and the KPI tile.
      if (r.employee) {
        bucket.absentees.push({
          id: r.employee.id,
          name: fullName(r.employee),
        });
      }
    }
    else if (r.status === "WEEKLY_OFF") bucket.weekend += 1;
    else if (r.status === "HOLIDAY") bucket.holiday += 1;
    else if (r.status === "ON_LEAVE") bucket.onLeave += 1;
    byDay.set(key, bucket);
  }

  const days = [];
  const cur = startOfDay(start);
  const last = startOfDay(end);
  while (cur.getTime() <= last.getTime()) {
    const key = cur.toISOString().slice(0, 10);
    const b = byDay.get(key);
    days.push({
      date: key,
      day: cur.getUTCDate(),
      present: b?.present ?? 0,
      absent: b?.absent ?? 0,
      weekend: b?.weekend ?? 0,
      holiday: b?.holiday ?? 0,
      onLeave: b?.onLeave ?? 0,
      total: b?.total ?? 0,
      absentees: b?.absentees ?? [],
      noData: !b,
    });
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  return { month: label, days };
}

export async function getAttendanceSummaryWeekly({ tenantId, month, employeeId }) {
  const { start, end, label } = resolveMonth(month);
  const weeks = monthWeeks(start, end);

  // HR-RECON-02 — every row, so the denominator can be DERIVED.
  //
  // This used to fetch only PRESENT_STATUSES and compute
  // expectedDays = totalEmployees * Mon-Sat days. Both halves were wrong: the
  // fleet's rosters are Tue+Fri, Mon+Wed, Tue+Thu, Fri+Sat, Sat+Mon,
  // Tue+Wed+Thu and 3-day rotations, and Sunday is a working day for the whole
  // night-shift population. A Sunday shift counted in the numerator with no
  // matching denominator, and everyone's rostered days off counted as days
  // they were expected in. Both errors flatter the number.
  let rows = await prisma.attendance.findMany({
    where: scopedWhere(tenantId, {
      // HR-ATT-ELIG-01 — eligible employees only (see getTimesheetKpis).
      employeeId: employeeId == null ? { in: (await eligibilityEmployeeIds(tenantId, start)).eligible } : Number(employeeId),
      date: { gte: start, lte: end },
    }),
    select: { date: true, status: true, employee: { select: EMPLOYEE_SELECT } },
  });
  // TIMESHEET-ELIG-02 — span-cap rows before any week math (see getTimesheetKpis).
  rows = filterRowsByEmploymentSpan(
    rows,
    (await eligibilityEmployeeIds(tenantId, start)).employmentEndByEmployee,
  );

  // Days before the company's first published attendance setup were never scored by the rules: leave them out, so a
  // week that is entirely before the setup reads "no data" instead of 100% on stray old-engine rows (issue 103).
  const firstSetup = await prisma.attendanceSetupRelease.findFirst({
    where: scopedWhere(tenantId, {}),
    orderBy: { effectiveFrom: "asc" },
    select: { effectiveFrom: true },
  });
  if (firstSetup?.effectiveFrom) rows = rows.filter((r) => r.date.getTime() >= firstSetup.effectiveFrom.getTime());

  const out = weeks.map((w) => {
    const inWeek = rows.filter(
      (r) => r.date.getTime() >= w.from.getTime() && r.date.getTime() <= w.to.getTime(),
    );
    const presentDays = inWeek.filter((r) => PRESENT_STATUSES.includes(r.status)).length;
    // Expected = the days somebody was actually rostered in, straight from what
    // the day was recorded as. Same rule the reconciliation report uses, so the
    // graph and the report cannot disagree. TS-WEEKLY-01: unresolved missing-
    // punch days are excluded from the denominator (see the constant above).
    const expectedDays = inWeek.filter(
      (r) =>
        !NON_WORKING_STATUSES.includes(r.status) &&
        !UNRESOLVED_MISSING_STATUSES.includes(r.status) &&
        !NOT_YET_SCORED_STATUSES.includes(r.status),
    ).length;
    // TS-WEEKLY-02 — a week with NO expected days is NO DATA, not 0%: a
    // future week of the current month read as a 0% bar and implied catastrophic
    // absence. null renders as no bar (FE adapter passes it through); 0% stays
    // reserved for a real week where nobody made it in.
    const attendancePct = expectedDays > 0 ? Math.round((presentDays / expectedDays) * 100) : null;
    // UI-FIX-3 (2026-09-14) — hover tooltip lists the week's problem days by
    // name. UI-FIX-2026-09-15 (#9) — an "absentee" for the tooltip is anything
    // TIMESHEET-ABSENTEE-02 (operator item 2, 2026-09-16) — the tooltip lists
    // STRICT ABSENT days only, the same rule the Absentees KPI tile uses. The
    // previous "any problem status" source (MISSING_CHECKIN/MISSING_CHECKOUT
    // included) listed Samina's checkout anomaly and Abdullah/Faiq/Shahzaib's
    // regularization-pending days as "absentees" — those are anomalies an
    // employee is already answering, not days the company owes nobody. The
    // weekly percentage itself is untouched. DISTINCT per employee: one person
    // absent 3 days appears once, with the days missed.
    const byEmployee = new Map();
    for (const r of inWeek) {
      if (r.status !== "ABSENT" || !r.employee) continue;
      const entry = byEmployee.get(r.employee.id) ?? {
        id: r.employee.id,
        name: fullName(r.employee),
        days: [],
      };
      entry.days.push(r.date.toISOString().slice(0, 10));
      byEmployee.set(r.employee.id, entry);
    }
    const absentees = Array.from(byEmployee.values()).sort((a, b) =>
      (a.name ?? "").localeCompare(b.name ?? ""),
    );
    return {
      label: w.label,
      from: w.from.toISOString(),
      to: w.to.toISOString(),
      attendancePct,
      absentees,
    };
  });

  return { month: label, weeks: out };
}

// ── GRAPH 2: day-wise absenteeism trend ─────────────────────────────────────

/**
 * Day-wise absenteeism percentage for the month (default current month),
 * tagged by week label.
 *
 * We emit every day SOMEBODY WAS ROSTERED ON, which is not the same as Mon-Sat:
 * Sunday is a working day for the night-shift population, and plenty of people
 * are off midweek. Per day:
 *   rostered        = DISTINCT employeeIds with a row that is not WEEKLY_OFF,
 *                     HOLIDAY or ON_LEAVE.
 *   absentEmployees = DISTINCT employeeIds with status ABSENT on that date.
 *   absenteeismPct  = round(absentEmployees / rostered * 100).
 * A day nobody was rostered on is omitted, not reported as 0%.
 *
 * @param {{tenantId:string|null, month?:string}} args
 * @returns {Promise<{month:string, days:Array<{date:string,weekLabel:string,absenteeismPct:number}>}>}
 */
export async function getAbsenteeismTrend({ tenantId, month, employeeId }) {
  const { start, end, label } = resolveMonth(month);
  const weeks = monthWeeks(start, end);

  // HR-RECON-02 — absenteeism against who was ROSTERED, not against everyone.
  //
  // This emitted only Mon-Sat and divided by the whole headcount. Both are
  // wrong here: Sunday is a working day for the night-shift population, so
  // their absences were never plotted; and counting people who were on their
  // weekly off in the denominator dilutes the rate, because they were never
  // due in.
  let rows = await prisma.attendance.findMany({
    where: scopedWhere(tenantId, {
      // HR-ATT-ELIG-01 — eligible employees only (see getTimesheetKpis).
      employeeId: employeeId == null ? { in: (await eligibilityEmployeeIds(tenantId, start)).eligible } : Number(employeeId),
      date: { gte: start, lte: end },
    }),
    select: { employeeId: true, date: true, status: true },
  });
  // TIMESHEET-ELIG-02 — span-cap before trend aggregation.
  rows = filterRowsByEmploymentSpan(
    rows,
    (await eligibilityEmployeeIds(tenantId, start)).employmentEndByEmployee,
  );

  // Per day: who was rostered, and who of them was absent.
  const rosteredByDay = new Map();
  const absentByDay = new Map();
  for (const r of rows) {
    if (NON_WORKING_STATUSES.includes(r.status)) continue;
    // A shift with no verdict yet is not "rostered and present" — counting it
    // flattered today's absenteeism the moment the first rows were created.
    if (NOT_YET_SCORED_STATUSES.includes(r.status)) continue;
    const key = startOfDay(r.date).toISOString().slice(0, 10);
    if (!rosteredByDay.has(key)) rosteredByDay.set(key, new Set());
    rosteredByDay.get(key).add(r.employeeId);
    if (r.status === "ABSENT") {
      if (!absentByDay.has(key)) absentByDay.set(key, new Set());
      absentByDay.get(key).add(r.employeeId);
    }
  }

  const days = [];
  const cur = startOfDay(start);
  const last = startOfDay(end);
  while (cur.getTime() <= last.getTime()) {
    const key = cur.toISOString().slice(0, 10);
    const rostered = rosteredByDay.get(key)?.size ?? 0;
    // A day nobody was rostered on is not 0% absenteeism — it is not a data
    // point. Plotting it as zero draws a perfect day nobody worked.
    if (rostered > 0) {
      const absentEmployees = absentByDay.get(key)?.size ?? 0;
      days.push({
        date: key,
        weekLabel: weekLabelFor(cur, weeks),
        absenteeismPct: Math.round((absentEmployees / rostered) * 100),
      });
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  return { month: label, days };
}

// ── Check-in/out table ──────────────────────────────────────────────────────

// Map STORED enum status → FE display token.
const STATUS_DISPLAY = {
  PENDING_ATTENDANCE:'pending-attendance',
  PUNCH_CONFLICT:'punch-conflict',
  SETUP_REQUIRED:'setup-required',
  PRESENT: "on-time",
  LATE: "late",
  HALF_DAY: "half-day",
  // T&A-RULE-06 — the after-half-day-mark early checkout status.
  EARLY_CHECKOUT: "early-checkout",
  ABSENT: "absent",
  // HR-FE-TIMESHEET-TABLE-01 — map the non-attendance statuses too so the FE
  // receives one consistent token spelling (it filters weekly-off/holiday rows
  // and previously received the raw enum verbatim).
  WEEKLY_OFF: "weekly-off",
  HOLIDAY: "holiday",
  ON_LEAVE: "on-leave",
  MISSING_CHECKIN: "missing-checkin",
  MISSING_CHECKOUT: "missing-checkout",
};

// Map a caller-supplied status filter (display OR enum, case-insensitive) →
// the enum stored on Attendance. Returns null when unrecognized.
// UI-FIX-2026-09-14 — the FULL token set: the server-side table (operator ask:
// "column search, sort and pagination must be server side controlled") can now
// filter any status the UI can name, not just the four attendance verdicts.
function toEnumStatus(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  switch (s) {
    case 'pending-attendance': return 'PENDING_ATTENDANCE';
    case 'punch-conflict': return 'PUNCH_CONFLICT';
    case 'setup-required': return 'SETUP_REQUIRED';
    case "on-time":
    case "present":
      return "PRESENT";
    case "late":
      return "LATE";
    case "half-day":
      return "HALF_DAY";
    case "early-checkout":
      return "EARLY_CHECKOUT";
    case "absent":
      return "ABSENT";
    case "missing-checkin":
      return "MISSING_CHECKIN";
    case "missing-checkout":
      return "MISSING_CHECKOUT";
    case "on-leave":
      return "ON_LEAVE";
    case "weekly-off":
      return "WEEKLY_OFF";
    case "holiday":
      return "HOLIDAY";
    default:
      return null;
  }
}

// TS-EMP-CELL-02 (2026-10-21) — the timesheet's Employee column shows the
// PERSON (avatar, full name, designation · department), not only the payroll
// code. The row builder below previously selected the code alone, so the FE's
// name/position/department fields were always empty and the cell fell back to
// the code with a "—" detail line. Select the identity fields once here; the
// payload is still one employee join per row.
const EMPLOYEE_SELECT = {
  id: true,
  employee_code: true,
  first_name: true,
  middle_name: true,
  last_name: true,
  preferred_name: true,
  employee_name: true,
  photo_url: true,
  job_title: true,
  Position: { select: { title: true } },
  businessUnit: { select: { name: true } },
};

// Display name precedence: preferred name wins, then the HR-managed full name,
// then the structured name parts, then the directory's free-text name.
const displayName = (emp) => {
  if (!emp) return null;
  const parts = [emp.preferred_name || emp.first_name, emp.middle_name, emp.last_name]
    .filter((part) => typeof part === 'string' && part.trim())
    .map((part) => part.trim());
  const structured = parts.length ? parts.join(' ') : null;
  return structured || emp.employee_name?.trim() || null;
};

const designationOf = (emp) => emp?.job_title?.trim() || emp?.Position?.title?.trim() || null;

function fullName(emp) {
  return displayName(emp) || emp?.employee_code || 'Employee code required';
}

/**
 * Paginated / filtered / sorted check-in/out table.
 *
 * @param {object} args
 * @param {string|null} args.tenantId
 * @param {string} [args.q]          employee-name contains, case-insensitive (JS filter)
 * @param {string} [args.status]     display or enum: on-time/present | late | half-day | absent |
 *                                   missing-checkin | missing-checkout | on-leave | weekly-off | holiday
 * @param {string} [args.exclude]    comma list of display tokens to exclude; the shorthand
 *                                   "nonworking" excludes weekly-off | holiday | on-leave. UI-FIX-2026-09-14:
 *                                   the FE hides non-working rows CLIENT-side today, which desyncs the page
 *                                   count from what is visible — exclusion is the server's job so total/page
 *                                   always describe exactly what the user sees.
 * @param {string} [args.from]       date-range start (Attendance.date)
 * @param {string} [args.to]         date-range end (Attendance.date)
 * @param {string} [args.employeeId] exact employeeId
 * @param {'date'|'employee'|'status'|'checkIn'} [args.sortBy='date']
 * @param {'asc'|'desc'} [args.sortDir='desc']
 * @param {number} [args.page=1]
 * @param {number} [args.pageSize=20]
 * @returns {Promise<{items:object[],total:number,page:number,pageSize:number}>}
 */
// T&A-NEW-2 — the raw device punches behind a row's in/out pair.
//
// The table shows ONE check-in and ONE check-out, but a day routinely holds
// more presses (double-taps, a forgotten break, an unpaired checkout). The row
// now carries them all so the UI can show a "+n" badge with the full list on
// hover: HR can see WHY the pair is what it is without leaving the table.
//
// One batched query for the whole page. Each row's window runs from its
// session start (check-in, midnight when there is none) to the later of
// midnight-plus-one or the stored check-out — so a night shift's
// next-morning checkout rides along with ITS day, while the following day's
// row (whose session starts that evening) never inherits it.
const PUNCH_DIR = (status) =>
  status === 0 || status === 4 ? "IN" : status === 1 || status === 5 ? "OUT" : String(status);
const DAY_MS_NEW2 = 24 * 60 * 60 * 1000;

async function punchesForPageRows(pageRows, tenantId) {
  const byKey = new Map();
  const specs = [];
  for (const r of pageRows) {
    if (!Number.isFinite(r._employeeId)) continue;
    const dayStart = startOfDay(r.date);
    const dayEnd = new Date(dayStart.getTime() + DAY_MS_NEW2);
    const from =
      r._checkIn != null && r._checkIn >= dayStart.getTime() ? new Date(r._checkIn) : dayStart;
    const to = r._checkOut != null && r._checkOut > dayEnd.getTime() ? new Date(r._checkOut) : dayEnd;
    specs.push({
      key: `${r._employeeId}:${dayStart.toISOString().slice(0, 10)}`,
      employeeId: r._employeeId,
      from,
      to,
    });
  }
  if (!specs.length) return byKey;

  const punches = await prisma.attendanceDevicePunch.findMany({
    where: scopedWhere(tenantId, {
      employeeId: { in: [...new Set(specs.map((s) => s.employeeId))] },
      punchedAt: {
        gte: new Date(Math.min(...specs.map((s) => s.from.getTime()))),
        lte: new Date(Math.max(...specs.map((s) => s.to.getTime()))),
      },
    }),
    select: { employeeId: true, punchedAt: true, status: true, sn: true },
    orderBy: { punchedAt: "asc" },
  });

  for (const s of specs) {
    const list = punches.filter(
      (p) => p.employeeId === s.employeeId && p.punchedAt >= s.from && p.punchedAt <= s.to,
    );
    byKey.set(
      s.key,
      list.map((p) => ({ at: p.punchedAt, dir: PUNCH_DIR(p.status), sn: p.sn })),
    );
  }
  return byKey;
}

// §367 (operator, 2026-11-04) — a day can carry both punches and no stored
// total: imported, corrected or legacy attendance rows, and rows the evaluator
// never gave a verdict to, leave total_hours null and the Timesheet's worked
// hours went BLANK even though the punches are right there. Fall back to the
// punch-to-punch difference for DISPLAY only — the stored figure (the
// evaluator's credited minutes, already net of unpaid breaks) always wins.
//
// A night shift's punches are stored on the attendance day with the same date
// on both ends (HomeVision: check-in 23:01, check-out 13:35), so a check-out
// earlier than the check-in is the shift crossing midnight, not bad data: wrap
// it by 24 h. A missing punch, identical punches, or a pair less than a minute
// apart (a lone punch stored at both ends — HomeVision has 11-second ABSENT
// rows) stays blank: "0.00 hours" states nothing and reads as a real zero.
function workedHours(row) {
  const stored = row?.total_hours == null ? null : Number(row.total_hours);
  if (stored != null && Number.isFinite(stored)) return stored;
  if (!row?.check_in || !row?.check_out) return null;
  let minutes =
    (new Date(row.check_out).getTime() - new Date(row.check_in).getTime()) / 60000;
  if (!Number.isFinite(minutes)) return null;
  if (minutes < 0) minutes += 24 * 60;
  return minutes >= 1 ? minutes / 60 : null;
}

export async function listCheckInOuts({
  tenantId,
  site, department, shift,
  q,
  status,
  exclude,
  from,
  to,
  employeeId,
  employeeIds,
  exportMode = false,
  exportLimit = 20000,
  shiftFrom, shiftTo, checkInFrom, checkInTo, checkOutFrom, checkOutTo, workedMin, workedMax, requestStatus,
  sortBy = "date",
  sortDir = "desc",
  page = 1,
  pageSize = 20,
}) {
  const where = {};
  let spanEnds = null; // TIMESHEET-ELIG-02 span caps (tenant-wide path only)

  // COLUMN-FILTERS-02 — an explicit `status` token is a positive match
  // (status = ENUM). When `exclude` is also present, the two COMBINE by
  // removing excluded statuses from the match set rather than fighting over
  // the `status` field. The old merge was inverted: it wrote
  // { not: MATCH, notIn: EXCLUDED }, which EXCLUDED the status the user
  // asked for — the Status column filter and column search silently returned
  // everything BUT the chosen status (e.g. "late" showed On-Time rows).
  // Prisma needs `NOT: { status: { in: [...] } }` for "match enum, minus
  // excluded set"; plain `notIn` alongside the positive `equals` is an
  // unsatisfiable contradiction on a single field.
  const enumStatus = toEnumStatus(status);
  if (enumStatus) where.status = enumStatus;

  // UI-FIX-2026-09-14 — server-side exclusion (see JSDoc). Applied so
  // pagination totals describe the visible set, not a superset.
  if (exclude != null && String(exclude).trim() !== "") {
    const tokens = String(exclude)
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const expanded = tokens.flatMap((t) =>
      t.toLowerCase() === "nonworking"
        ? ["WEEKLY_OFF", "HOLIDAY", "ON_LEAVE"]
        : [toEnumStatus(t)].filter(Boolean),
    );
    if (expanded.length) {
      if (enumStatus) {
        // Positive match minus exclusions: NOT (status IN excluded).
        where.NOT = { status: { in: expanded.filter((s) => s !== enumStatus) } };
      } else {
        where.status = { notIn: expanded };
      }
    }
  }

  // [HR-TIMESHEET-WINDOW-01] This used to apply a date filter ONLY when from/to
  // parsed, so a missing or blank window (a cleared date picker sends `from: ""`,
  // and parseDate("") is null) meant ALL TIME — while hr_timesheet_kpis, on the
  // same screen and the same nominal filter, defaulted to the current calendar
  // month. The table then showed the newest rows in the database beside KPI
  // tiles reading zero for the current month, and the two looked like they
  // disagreed about whether the filter was applied. Same default in both now.
  //
  // It also bounds the query: every matching row is fetched and paginated in JS
  // below, so "all time" meant loading the whole attendance table per call.
  const period = resolvePeriod(from, to);
  where.date = { gte: period.from, lte: period.to };

  if (employeeId != null && String(employeeId).trim() !== "") {
    const asNum = Number(employeeId);
    where.employeeId = Number.isFinite(asNum) && String(asNum) === String(employeeId).trim() ? asNum : employeeId;
  } else {
    // HR-ATT-ELIG-01 + TIMESHEET-ELIG-02 — an explicit employeeId lookup (a
    // profile drill-down) must always work even for a separated employee's
    // history; the tenant-wide table shows eligible employees only, SPAN-CAPPED
    // per day: Obaid's Sep 1–8 rows stay, any post-termination row never shows.
    const { eligible, employmentEndByEmployee } = await eligibilityEmployeeIds(tenantId, period.from);
    where.employeeId = { in: eligible };
    spanEnds = employmentEndByEmployee;
  }

  if (employeeIds) {
    const requested = typeof where.employeeId === 'object' ? where.employeeId.in : [where.employeeId];
    where.employeeId = { in: employeeIds.filter(id => requested.includes(id)) };
  }
  let records = await prisma.attendance.findMany({
    where: scopedWhere(tenantId, {date:where.date,employeeId:where.employeeId}),
    include: { employee: { select: EMPLOYEE_SELECT } },
  });
  // TIMESHEET-ELIG-02 — enforce the employment span per row before pagination.
  records = filterRowsByEmploymentSpan(records, spanEnds);

  // TS-REQUEST-01 (operator item 9, 2026-09-17) — the Request column shows the
  // anomaly-request LIFECYCLE per row: Un-submitted (an anomaly-status day with
  // no form), Pending / Approved / Disapproved (form raised, decided or not).
  // Actual punch times stay untouched — this column is ABOUT the request, it
  // never re-grades the day. One batched fetch per window keeps the table at
  // the same query count; rows carry the full form snapshot so the
  // "View anomaly request" modal renders without a second round-trip.
  const ANOMALY_DAY_STATUSES = new Set([
    "LATE", "EARLY_CHECKOUT", "MISSING_CHECKIN", "MISSING_CHECKOUT", "HALF_DAY", "ABSENT",
  ]);
  const dayKey = (d) => startOfDay(d).toISOString().slice(0, 10);
  // TS-REQUEST-05 (2026-10-07) — fetch the window's anomaly forms for the WHOLE
  // tenant, not just the employees on the current page. The old
  // `rowEmployees` scoping joined forms to the page's employees AFTER
  // pagination, so a form whose employee sat on any other page (Homenet has
  // 970 September rows; the page holds 100) never reached the FE — HR verified
  // a request, the row flipped in the anomaly list, but the Timesheet Request
  // chip stayed "Pending"/unsubmitted forever. The window is month-bounded,
  // so the wider fetch stays cheap; the map still only ATTACHES to rows on
  // this page, and page rows not in the map render exactly as before.
  let anomaliesForWindow = await prisma.attendanceAnomaly.findMany({
    where: scopedWhere(tenantId, {
      date: { gte: period.from, lte: period.to },
    }),
    select: {
      id: true, employeeId: true, date: true, type: true, status: true,
      evidenceState: true,
      rulesVersion: true,
      sourceKind: true,
      // HR-ATT-APPEAL-01 — a Management rejection can be appealed (as a new
      // linked case); these two tell the row whether it may be, and which.
      decisionRole: true,
      appealOfAnomalyId: true,
      // TS-REQUEST-HYBRID-01 — a raise binds its approval to `id@factHash`, so
      // the hash is what lets this read model show the request for the exact
      // evidence revision it was raised against (and hide a stale one).
      factHash: true,
      raisedById: true, raisedByName: true,
      reason: true, detail: true, fromTime: true, toTime: true,
      createdAt: true, decidedAt: true, reviewNote: true, requestDeadline: true,
      expectedTime: true, actualTime: true, positionSnapshot: true,
      departmentSnapshot: true, applicationDate: true,
    },
    orderBy: { createdAt: "desc" },
  });
  const employees=await prisma.employee.findMany({where:scopedEmployeeWhere(tenantId,{id:where.employeeId}),select:EMPLOYEE_SELECT});
  if(employees.length) {
    const runtime=await loadAttendanceRuntime({tenantId,from:period.from,to:period.to});
    records=completeTimesheetRows({records,employees,anomalies:anomaliesForWindow,runtime,from:period.from,to:period.to,filters:{site,department,shift}});
  }
  // TS-AWAITING-OFF-01 — a shift with no verdict yet is not an attendance
  // record: neither the stored rows nor the calendar projection list it.
  // Issue 10: when does the employee's window to raise an unraised case close? Only cases from the last week can still be open, so
  // the working-day walk (one roster read per case) is limited to those; older ones are shown as closed by the screen.
  const raiseByByAnomaly = new Map();
  {
    const recent = new Date(Date.now() - 8 * 86_400_000);
    const open = anomaliesForWindow.filter(
      (an) =>
        Number(an.rulesVersion) === 2 && an.status === "PENDING" && an.evidenceState === "ACTIVE" && an.raisedById == null &&
        RULE_TYPES.includes(an.type) && new Date(an.date) >= recent,
    );
    if (open.length) {
      try {
        const rt = await loadAttendanceRuntime({ tenantId, from: new Date(Math.min(...open.map((a) => +new Date(a.date)))), to: new Date(Date.now() + 40 * 86_400_000) });
        for (const an of open) {
          const { deadline } = await computeAnomalyDeadline({ tenantId, employeeId: an.employeeId, anomalyDate: an.date, type: an.type, runtime: rt });
          raiseByByAnomaly.set(an.id, deadline.toISOString());
        }
      } catch (err) {
        logger.warn({ err: err?.message }, "timesheet: raise-by deadlines unavailable");
      }
    }
  }
  records=filterRowsByEmploymentSpan(records,spanEnds);
  // Display rules: nothing for days to come, weekly offs, days before joining, or setup-required days before enrolment.
  if (!exportMode) {
    const ids=[...new Set(records.map(r=>r.employeeId))];
    const [people,enrolments]=ids.length?await Promise.all([
      prisma.employee.findMany({where:scopedEmployeeWhere(tenantId,{id:{in:ids}}),select:{id:true,joining_date:true,hire_date:true}}),
      prisma.employeeDeviceEnrolment.groupBy({by:['employeeId'],where:{tenantId,employeeId:{in:ids}},_min:{effectiveFrom:true}}),
    ]):[[],[]];
    records=visibleTimesheetRows(records,{
      today:todayInPakistan(),
      joining:new Map(people.map(p=>[p.id,p.joining_date||p.hire_date||null])),
      enrolledFrom:new Map(enrolments.map(e=>[e.employeeId,e._min.effectiveFrom])),
      showWeeklyOff:enumStatus==='WEEKLY_OFF',
    });
  }
  records=records.filter(r=>
    r.status!=='PENDING_ATTENDANCE' &&
    (!enumStatus || r.status===enumStatus) && !(where.status?.notIn||where.NOT?.status?.in||[]).includes(r.status));
  // TS-REQ-PICK-01 (2026-11-05) — every anomaly row of an employee-day, newest
  // first (the query is ordered createdAt desc). The row's single `request` is
  // chosen from this list AFTER the approvals are known (pickDayAnomaly).
  const dayAnomalies = new Map();
  for (const an of anomaliesForWindow) {
    if (an.date == null) continue; // window-wide forms don't attach to a day
    const key = `${an.employeeId}:${dayKey(an.date)}`;
    if (!dayAnomalies.has(key)) dayAnomalies.set(key, []);
    dayAnomalies.get(key).push(an);
  }
  // TS-REQUEST-HYBRID-01 (operator, 2026-10-27) — the employee or HR raises the
  // resolution request for a detected case into the HR Approval Centre
  // (hr_attendance_rules_raise / _raise_on_behalf), and THAT request is the
  // row's Request story. The case itself stays a rules-v2 row: the ATTENDANCE
  // approval adapter only finalizes rules-v2 sources, so a raise completes the
  // detected case instead of creating a legacy-shaped sibling.
  //
  // Matching the exact `anomalyId@factHash` reference keeps this honest in both
  // directions — an unraised case has no approval and still reads "Not
  // submitted", and an approval whose evidence has since been re-evaluated is
  // not found, so the row falls back to "Not submitted" rather than claiming a
  // request that no longer describes the current facts.
  // TS-MULTI-ANOM-01 — every active rules-v2 case of a day, not only the one the
  // row's single `request` follows, so each can be shown and raised on its own.
  const casesByDay = new Map();
  for (const an of anomaliesForWindow) {
    if (an.date == null || Number(an.rulesVersion) !== 2 || an.evidenceState !== "ACTIVE") continue;
    const key = `${an.employeeId}:${dayKey(an.date)}`;
    if (!casesByDay.has(key)) casesByDay.set(key, []);
    casesByDay.get(key).push(an);
  }
  // HR-ATT-APPEAL-01 — the appeals already raised against these cases. An
  // appeal is itself a case row (linked by `appealOfAnomalyId`), so the row
  // detail can say "appealed" and stop offering a second one.
  const appeals = appealsByOriginal(anomaliesForWindow);
  const approvalCandidates = new Map(
    [...[...dayAnomalies.values()].flat(), ...[...casesByDay.values()].flat()].map((an) => [an.id, an]),
  );
  const approvalRefs = [...approvalCandidates.values()]
    .filter((an) => an.factHash)
    .map((an) => `${an.id}@${an.factHash}`);
  const approvalByAnomaly = new Map();
  if (approvalRefs.length) {
    const requests = await prisma.hrApprovalRequest.findMany({
      where: scopedWhere(tenantId, {
        kind: "ATTENDANCE",
        sourceRef: { in: approvalRefs },
      }),
      select: { id: true, sourceRef: true, stage: true, route: true, level: true, version: true, updatedAt: true },
    });
    for (const request of requests)
      approvalByAnomaly.set(String(request.sourceRef).split("@")[0], request);
  }
  // TS-REQ-PICK-01 — the day's request story. Before this the pick was "newest
  // wins, a form outranks a grading row", so a SECOND case that settled later
  // (a missing check-out resolved after the late check-in was raised) became
  // the day's pick: the row then read "Not submitted" with the resolved case's
  // id while the raised case was still PENDING at Management, and the Actions
  // menu lost both "View anomaly request" (row.request.status was UNSUBMITTED)
  // and "Raise anomaly request" (the day already had cases, none of them
  // unraised). Ranking: a raised case (an id@factHash approval) outranks a form,
  // which outranks a grading row, and a live case outranks a settled one; ties
  // keep the newest.
  const anomalyByKey = new Map();
  for (const [key, list] of dayAnomalies) anomalyByKey.set(key, pickDayAnomaly(list, approvalByAnomaly));
  const approvalRows = approvalCandidates.size
    ? await prisma.attendanceAnomalyApproval.findMany({
        where: { anomalyId: { in: [...approvalCandidates.keys()] } },
        select: { anomalyId: true, level: true, approverRole: true, decision: true, comments: true, decidedAt: true },
        orderBy: [{ anomalyId: "asc" }, { level: "asc" }],
      })
    : [];
  const decisionsByAnomaly = new Map();
  for (const d of approvalRows) {
    if (!decisionsByAnomaly.has(d.anomalyId)) decisionsByAnomaly.set(d.anomalyId, []);
    decisionsByAnomaly.get(d.anomalyId).push({
      level: d.level, approverRole: d.approverRole, decision: d.decision,
      comments: d.comments, decidedAt: d.decidedAt,
    });
  }

  // Build display rows.
  let rows = records.map((a) => {
    const emp = a.employee;
    // TS-REQUEST-01 — the row's anomaly-request lifecycle (null = nothing to
    // show: a normal present day has no Request story).
    let request = null;
    const key = Number.isFinite(a.employeeId) ? `${a.employeeId}:${dayKey(a.date)}` : null;
    const an = key ? anomalyByKey.get(key) : null;
    // TS-REQUEST-04 (2026-09-22) — only an EMPLOYEE-SUBMITTED form is a
    // "request" for the Request column. The evaluator also stamps machine
    // grading rows (LATE/MISSING_*) into this table with its own sourceKind;
    // those carry no form. A machine-only day therefore falls through to the
    // UNSUBMITTED branch below — the FE renders it as the grey "No Request"
    // chip with NO "View anomaly request" action — while a real REGULARIZATION
    // form renders Pending/Approved/Disapproved and IS viewable. The map is
    // ordered newest-first with forms outranking grading rows, so an employee
    // CAN still answer a machine-flagged day.
    // TS-REQUEST-HYBRID-01 — a raised resolution request counts as the row's
    // request even though the row stays a rules-v2 case. A row with neither a
    // raised request nor a legacy form still falls through to UNSUBMITTED
    // below, which is exactly the "Not submitted" state of a detected anomaly.
    const approval = an != null ? approvalByAnomaly.get(String(an.id)) ?? null : null;
    const anForm =
      an != null &&
      (approval != null ||
        ["REGULARIZATION", "PAPER_FORM"].includes(String(an.sourceKind ?? "").toUpperCase()))
        ? an
        : null;
    if (anForm) {
      request = {
        anomalyId: an.id,
        status: an.status, // PENDING | APPROVED | REJECTED
        // Where the request sits in the HR Approval Centre — HR verification,
        // then Management (the Level-1 manager stage is paused for attendance).
        // Null for a row decided through the legacy chain, which the FE already
        // renders from `decisions`.
        stage: approval?.stage ?? null,
        // A request on a configured route waits at stage LEVEL: say which level.
        stageLabel: waitStageLabel(approval?.route, approval?.level, an.status),
        approvalRef: approval?.id ?? null,
        type: an.type,
        submittedAt: an.createdAt,
        decidedAt: an.decidedAt,
        // TS-ANOM-DELETE-01 — the filer's employee id (set on HR's on-behalf
        // raise): the FE offers Delete when the caller IS this id or the
        // subject employee; the server re-checks authoritatively.
        raisedById: an.raisedById ?? null,
        raisedByName: an.raisedByName ?? null,
        reason: an.reason,
        detail: an.detail,
        fromTime: an.fromTime,
        toTime: an.toTime,
        expectedTime: an.expectedTime,
        actualTime: an.actualTime,
        requestDeadline: an.requestDeadline,
        applicationDate: an.applicationDate,
        position: an.positionSnapshot,
        department: an.departmentSnapshot,
        reviewNote: an.reviewNote,
        decisions: decisionsByAnomaly.get(an.id) ?? [],
        // TS-REQUEST-CLOSED-01 (2026-11-06) — a form the SYSTEM closed has no
        // approver decision behind it: an auto-rejection, e.g. Rustam Khan's
        // 5 Oct case, restated ON_LEAVE because his leave covered the day. The
        // row must not read that as "Management disapproved the employee": an
        // REJECTED case with no decision rows was closed automatically.
        systemClosed: isSystemClosedRequest(an.status, decisionsByAnomaly.get(an.id), an.decisionRole),
        // HR-ATT-APPEAL-01 — a case Management rejected may be appealed once.
        // `canAppeal` mirrors the server's own test (rules v2, a Management
        // rejection on live evidence, no appeal yet); `appealId` is the appeal
        // raised against this case, whatever its state; `appealOf` marks a row
        // that IS the appeal of an earlier decision.
        ...appealInfo(an, appeals),
      };
    } else if (ANOMALY_DAY_STATUSES.has(a.status)) {
      // TS-REQUEST-HYBRID-01 — carry the detected case with the state: the
      // raise addresses ONE case, and this is the row that offers the raise, so
      // the id (and its type) must travel with "Not submitted". A day with no
      // case row at all keeps the id null and is raised by its day instead.
      request = {
        status: "UNSUBMITTED",
        anomalyId: an?.id ?? null,
        type: an?.type ?? null,
        raiseBy: an ? raiseByByAnomaly.get(an.id) ?? null : null,
        ...appealInfo(an, appeals),
      };
    }
    return {
      attendanceId: a.id,
      processingState:a.processingState,
      dayCredit:a.day_credit,
      evaluationVersion:a.evaluationVersion,
      date: a.date,
      employee: emp
        ? {
            id: emp.id,
            code: emp.employee_code,
            // TS-EMP-CELL-02 — person-first identity for the timesheet cell.
            name: displayName(emp),
            avatar: emp.photo_url ?? null,
            position: designationOf(emp),
            department: emp.businessUnit?.name ?? null,
          }
        : { id: null, name: null, avatar: null, position: null, department: null },
      status: STATUS_DISPLAY[a.status] ?? a.status,
      checkIn: a.check_in ?? null,
      checkOut: a.check_out ?? null,
      totalHours: workedHours(a),
      calendarStatus:a.calendarStatus ?? null,
      plannedShift:a.plannedShift ?? null,
      assignedSites:a.assignedSites ?? [],
      timeZone:a.timeZone ?? null,
      setupReason:a.setupReason ?? null,
      holidayName:a.holidayName ?? null,
      absenceAnomaly:a.absenceAnomaly === true,
      workMode: a.work_mode ?? null,
      request,
      anomalies: key
        ? rowAnomalies(casesByDay.get(key) ?? [], { approvalByAnomaly, decisionsByAnomaly, raiseByByAnomaly })
        : [],
      // internal sort keys (not serialized to the FE)
      _checkIn: a.check_in ? a.check_in.getTime() : null,
      _checkOut: a.check_out ? a.check_out.getTime() : null,
      _employeeId: a.employeeId,
    };
  });

  // q = the Employee column's search, case-insensitive, over what the cell
  // SHOWS: the person's name first, then the payroll code, designation and
  // department. It used to match the code alone, so typing a name — the
  // person-first cell shows nothing else prominently — found nothing.
  // Every word must match somewhere ("ali kha" finds Ali Khan).
  if (q && q.trim()) {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    rows = rows.filter((r) => {
      const hay = [r.employee?.name, r.employee?.code, r.employee?.position, r.employee?.department]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  // Column filters on the finished rows (shift window, punch times, worked hours, request state).
  rows = applyTimesheetColumnFilters(rows, { shiftFrom, shiftTo, checkInFrom, checkInTo, checkOutFrom, checkOutTo, workedMin, workedMax, requestStatus });

  const total = rows.length;

  // ── Sort ──────────────────────────────────────────────────────────────────
  const dir = sortDir === "asc" ? 1 : -1; // default date desc
  const cmp = (a, b) => {
    let av;
    let bv;
    switch (sortBy) {
      case "employee":
        av = (a.employee?.name || a.employee?.code || "").toLowerCase();
        bv = (b.employee?.name || b.employee?.code || "").toLowerCase();
        break;
      case "status":
        av = a.status;
        bv = b.status;
        break;
      case "shift": {
        // By the shift's start time of day; days with no shift sort last.
        const aKey = shiftSortKey(a), bKey = shiftSortKey(b);
        if (aKey == null && bKey == null) return 0;
        if (aKey == null) return 1;
        if (bKey == null) return -1;
        av = aKey;
        bv = bKey;
        break;
      }
      case "worked": {
        const aKey = a.totalHours == null ? null : Number(a.totalHours), bKey = b.totalHours == null ? null : Number(b.totalHours);
        if (aKey == null && bKey == null) return 0;
        if (aKey == null) return 1;
        if (bKey == null) return -1;
        av = aKey;
        bv = bKey;
        break;
      }
      case "checkIn":
      case "checkOut": {
        // nulls sort last regardless of direction. _checkOut added with
        // UI-FIX-2 (2026-09-14): the header was sortable in the FE but the
        // whitelist here lacked it, so zod rejected the call — sort appeared
        // broken for that column.
        const aKey = sortBy === "checkIn" ? a._checkIn : a._checkOut;
        const bKey = sortBy === "checkIn" ? b._checkIn : b._checkOut;
        if (aKey == null && bKey == null) return 0;
        if (aKey == null) return 1;
        if (bKey == null) return -1;
        av = aKey;
        bv = bKey;
        break;
      }
      case "date":
      default:
        av = a.date instanceof Date ? a.date.getTime() : new Date(a.date).getTime();
        bv = b.date instanceof Date ? b.date.getTime() : new Date(b.date).getTime();
        break;
    }
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return String(a.employee?.code || '').localeCompare(String(b.employee?.code || ''));
  };
  rows.sort(cmp);

  // ── Paginate ──────────────────────────────────────────────────────────────
  const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  const safeSize = exportMode ? Math.min(100000,Math.max(1,exportLimit)) : Number.isFinite(pageSize) && pageSize > 0 ? Math.min(Math.floor(pageSize), 100) : 20;
  const start = (safePage - 1) * safeSize;
  const pageRows = rows.slice(start, start + safeSize);

  // T&A-NEW-2 — batch-fetch this page's device punches (ONE query) so each row
  // carries `punches: [{ at, dir, sn }]` for the "+n" hover list. Fetched AFTER
  // pagination so a month of attendance never drags a month of punches with it.
  const punchesByRow = await punchesForPageRows(pageRows, tenantId);

  // HR-ATT-ONCALL-01 — flag called-in days so the table can show the chip and
  // offer cancel. Batched the same way: one query for the whole page.
  const pageEmployeeIds = [...new Set(pageRows.map((r) => r._employeeId).filter(Number.isFinite))];
  const callInByKey = new Map();
  const correctionByKey = new Map();
  const rostersByEmployee = new Map();
  if (pageEmployeeIds.length) {
    const dates = pageRows.map((r) => startOfDay(r.date).getTime());
    // HR-ATT-ONCALL-03 — the roster names the weekdays a person is on call, so
    // the table can show "on-call day" before anyone is rung in.
    const rosters = await prisma.workSchedule.findMany({
      where: scopedWhere(tenantId, {
        employeeId: { in: pageEmployeeIds },
        effective_start_date: { lte: new Date(Math.max(...dates)) },
        OR: [{ effective_end_date: null }, { effective_end_date: { gte: new Date(Math.min(...dates)) } }],
      }),
      select: { employeeId: true, effective_start_date: true, effective_end_date: true, schedule_pattern: true },
    });
    for (const r of rosters) {
      if (!rostersByEmployee.has(r.employeeId)) rostersByEmployee.set(r.employeeId, []);
      rostersByEmployee.get(r.employeeId).push(r);
    }
    const callIns = await prisma.attendanceCallIn.findMany({
      where: scopedWhere(tenantId, {
        employeeId: { in: pageEmployeeIds },
        date: { gte: new Date(Math.min(...dates)), lte: new Date(Math.max(...dates)) },
      }),
      select: { id: true, employeeId: true, date: true, reason: true, calledBy: true },
    });
    const actorCodes = await attendanceActorCodes(prisma, tenantId, callIns.map(c=>c.calledBy));
    for (const c of callIns) {
      callInByKey.set(`${c.employeeId}:${dayKey(c.date)}`, {...c,calledBy:actorCodes.get(String(c.calledBy)) || 'Authorized HR operator'});
    }
    const corrections = await prisma.attendanceCorrectionRequest.findMany({
      where:{tenantId,employeeId:{in:pageEmployeeIds},date:{gte:new Date(Math.min(...dates)),lte:new Date(Math.max(...dates))}},
      select:{id:true,employeeId:true,date:true,status:true},orderBy:{createdAt:'desc'},
    });
    const approvals = corrections.length ? await prisma.hrApprovalRequest.findMany({where:{tenantId,kind:'ATTENDANCE_CORRECTION',sourceRef:{in:corrections.map(c=>c.id)}},select:{sourceRef:true,stage:true}}) : [];
    const stages = new Map(approvals.map(a=>[a.sourceRef,a.stage]));
    for(const c of corrections){
      const key=`${c.employeeId}:${dayKey(c.date)}`;
      if(!correctionByKey.has(key))correctionByKey.set(key,[]);
      correctionByKey.get(key).push({reference:c.id,stage:stages.get(c.id) || (c.status==='PENDING'?'DRAFT':c.status)});
    }
  }

  const items = pageRows.map(({ _checkIn, _checkOut, _employeeId, ...rest }) => {
    const key = Number.isFinite(_employeeId) ? `${_employeeId}:${dayKey(rest.date)}` : null;
    const callIn = key ? callInByKey.get(key) : null;
    const day = dayKey(rest.date);
    const roster = (rostersByEmployee.get(_employeeId) || []).find(
      (r) => dayKey(r.effective_start_date) <= day && (!r.effective_end_date || dayKey(r.effective_end_date) >= day),
    );
    const weekday = startOfDay(rest.date).getUTCDay() || 7;
    const onCallDays = Array.isArray(roster?.schedule_pattern?.onCallDays) ? roster.schedule_pattern.onCallDays : [];
    return {
      ...rest,
      onCallDay: onCallDays.includes(weekday),
      punches: punchesByRow.get(key) ?? [],
      correctionRequests:correctionByKey.get(key) || [],
      onCall: callIn
        ? { id: callIn.id, reason: callIn.reason ?? null, calledBy: callIn.calledBy ?? null }
        : null,
    };
  });

  logger.debug(
    { tenantId, total, page: safePage, pageSize: safeSize, sortBy, sortDir, from: period.from, to: period.to },
    "listCheckInOuts served"
  );

  // [HR-TIMESHEET-WINDOW-01] Echo the window that was actually applied, same
  // shape hr_timesheet_kpis already returns. A caller can now show it, or assert
  // the two tools agree, instead of inferring the filter from the rows.
  return {
    items,
    total,
    page: safePage,
    pageSize: safeSize,
    period: { from: period.from.toISOString(), to: period.to.toISOString() },
  };
}

// Test seam — the eligibility core is internal by design (single source of
// truth across KPIs, graphs and table), but its span rules are exactly what
// must be unit-tested (TIMESHEET-ELIG-02).
export const __test = { eligibilityEmployeeIds, filterRowsByEmploymentSpan };
