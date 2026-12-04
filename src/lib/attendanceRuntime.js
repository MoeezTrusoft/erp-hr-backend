import prisma from './prisma.js';
import { badSetup, dateOnly, dateKey } from './attendanceDates.js';
import { resolveEmployeeDay } from './attendanceSetup.js';
import { approvedLeaveDays } from './approvedLeaveDays.js';

// ROSTER-REEVAL-01 — schedule windows resolve from the live WorkSchedule
// table, not only from the published release snapshot. The snapshot stays the
// source of truth for policy, deductions, grace, approvals and calendars;
// only the roster itself goes live, so an HR shift update takes effect in
// evaluation as soon as it is saved. Set ATTENDANCE_LIVE_ROSTERS=false to
// restore snapshot-only resolution without a redeploy.
const liveRostersEnabled = (override) =>
  override !== undefined
    ? override
    : process.env.ATTENDANCE_LIVE_ROSTERS !== 'false';

// Holidays are read live, like rosters: a holiday added, changed or removed by an approved HOLIDAY_CHANGE (and an
// employee's approved exemption) applies to past, present and future days without a new setup release.
// Set ATTENDANCE_LIVE_HOLIDAYS=false to restore snapshot-only holidays without a redeploy.
const liveHolidaysEnabled = () => process.env.ATTENDANCE_LIVE_HOLIDAYS !== 'false';

export async function loadAttendanceRuntime({
  tenantId,
  from,
  to,
  db = prisma,
  ignoreLeaves = false,
  liveRosters,
}) {
  if (!tenantId) throw badSetup('Tenant is required', 403);
  const first = dateOnly(from),
    last = dateOnly(to);
  const [releases, assignments, leaveDays, callIns, liveRosterRows, liveCalendars, liveHolidays, exemptions, livePeriodRows] = await Promise.all([
    db.attendanceSetupRelease.findMany({
      where: { tenantId, effectiveFrom: { lte: last } },
      orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }],
    }),
    db.shiftAssignment.findMany({
      where: { tenantId, date: { gte: first, lte: last } },
      orderBy: { id: 'desc' },
    }),
    // Approved leave per day (HR-LEAVE-PARTIAL-01): a day Management rejected inside an approved request is not
    // leave, and the request's legacy Leave mirror (which still spans start..end) is not read as leave either.
    approvedLeaveDays(db, { tenantId, from: first, to: last, includeLegacyLeave: true, includeSuspensions: true }),
    db.attendanceCallIn.findMany({
      where: { tenantId, date: { gte: first, lte: last } },
    }),
    // Rosters in force for ANY day of the window, across the tenant's whole
    // version history: historical rows are never deleted (only future ones),
    // so for every day inside the window the live table holds the same rows
    // the snapshot was built from — possibly corrected in place.
    liveRostersEnabled(liveRosters) && db.workSchedule
      ? db.workSchedule.findMany({
          where: {
            tenantId,
            effective_start_date: { lte: last },
            OR: [
              { effective_end_date: null },
              { effective_end_date: { gte: first } },
            ],
          },
        })
      : Promise.resolve([]),
    liveHolidaysEnabled() && db.holidayCalendar
      ? db.holidayCalendar.findMany({ where: { tenantId } })
      : Promise.resolve(null),
    liveHolidaysEnabled() && db.holiday
      ? db.holiday.findMany({ where: { tenantId, date: { gte: first, lte: last } } })
      : Promise.resolve(null),
    liveHolidaysEnabled() && db.holidayExemption
      ? db.holidayExemption.findMany({ where: { tenantId } })
      : Promise.resolve([]),
    db.employmentPeriod
      ? db.employmentPeriod.findMany({ where: { tenantId }, orderBy: [{ startDate: 'asc' }, { id: 'asc' }] })
      : Promise.resolve([]),
  ]);
  const liveCalendarIds = new Set((liveCalendars || []).map((c) => c.id));
  const exemptKeys = new Set((exemptions || []).map((e) => `${e.employeeId}:${e.holidayId}`));
  const liveRostersByEmployee = new Map();
  for (const row of liveRosterRows || []) {
    if (!liveRostersByEmployee.has(row.employeeId))
      liveRostersByEmployee.set(row.employeeId, []);
    liveRostersByEmployee.get(row.employeeId).push(row);
  }
  const configOn = (day) => {
    // An expired latest release is a setup exception, never a fall-back to an older one.
    const release = releases.find(
      (r) => dateKey(r.effectiveFrom) <= dateKey(day),
    );
    return release && dateKey(release.coverageThrough) >= dateKey(day)
      ? release.config
      : null;
  };
  const indexed = new Map();
  for (const row of assignments) {
    const key = `${row.employeeId}:${dateKey(row.date)}`;
    if (!indexed.has(key)) indexed.set(key, []);
    indexed.get(key).push(row);
  }
  // EMPLOYMENT-STATUS-01 — employment periods are live, like rosters: an approved resignation, termination or departure
  // ends the period at once, with no new setup release. An employee with live rows uses them instead of the snapshot's.
  const livePeriods = new Map();
  for (const row of livePeriodRows || []) {
    if (!livePeriods.has(row.employeeId)) livePeriods.set(row.employeeId, []);
    livePeriods.get(row.employeeId).push(row);
  }
  const allLeaves = leaveDays.map((r) => ({
    employeeId: r.employeeId,
    start_date: r.date,
    end_date: r.date,
    ...(r.span ? { span: true } : {}),
  }));
  const leavesByEmployee = new Map(),
    callsByEmployee = new Map();
  for (const row of allLeaves) {
    if (!leavesByEmployee.has(row.employeeId))
      leavesByEmployee.set(row.employeeId, []);
    leavesByEmployee.get(row.employeeId).push(row);
  }
  for (const row of callIns) {
    if (!callsByEmployee.has(row.employeeId))
      callsByEmployee.set(row.employeeId, []);
    callsByEmployee.get(row.employeeId).push(row);
  }
  const employeesByVersion = new Map(),
    configByEmployee = new Map();
  for (const release of releases)
    employeesByVersion.set(
      release.version,
      new Map((release.config.employees || []).map((e) => [e.id, e])),
    );
  return {
    configOn,
    employeeIds: [
      ...new Set(
        releases.flatMap((r) => (r.config.employees || []).map((e) => e.id)),
      ),
    ],
    resolve(employeeId, day, anchor) {
      const config = configOn(day),
        employee = employeesByVersion.get(config?.version)?.get(employeeId);
      if (!config || !employee)
        return {
          date: dateOnly(day),
          working: null,
          reason: config ? 'EMPLOYEE_NOT_PUBLISHED' : 'SETUP_NOT_PUBLISHED',
          setupVersion: config?.version ?? null,
        };
      const cacheKey = `${config.version}:${employeeId}`;
      if (!configByEmployee.has(cacheKey)) {
        const own = liveRostersByEmployee.get(employeeId);
        configByEmployee.set(cacheKey, {
          ...config,
          periods: livePeriods.get(employeeId) ?? config.periods.filter((r) => r.employeeId === employeeId),
          // ROSTER-REEVAL-01 — the live roster version chain replaces the
          // snapshot's rows for this employee wholesale. Rows are never
          // deleted (only future ones), so for every day the live table
          // carries the snapshot rows, corrected or versioned in place.
          schedules: own?.length
            ? [
                ...config.schedules.filter((r) => r.employeeId !== employeeId),
                ...own,
              ]
            : config.schedules.filter((r) => r.employeeId === employeeId),
          rosterSource: own?.length ? 'live' : undefined,
          calendarAssignments: config.calendarAssignments.filter(
            (r) => r.employeeId === employeeId,
          ),
          // Live holidays are authoritative for every calendar that still exists; a calendar deleted after the
          // release keeps its snapshot holidays so history still evaluates. The employee's own exemptions remove a
          // holiday for them only.
          ...(liveHolidays && liveCalendars
            ? {
                calendars: [
                  ...config.calendars.filter((c) => !liveCalendarIds.has(c.id)),
                  ...liveCalendars,
                ],
                holidays: [
                  ...config.holidays.filter((h) => !liveCalendarIds.has(h.holidayCalendarId)),
                  ...liveHolidays,
                ].filter((h) => !exemptKeys.has(`${employeeId}:${h.id}`)),
                holidaySource: 'live',
              }
            : {}),
        });
      }
      const employeeConfig = configByEmployee.get(cacheKey);
      const info = resolveEmployeeDay(employeeConfig, employee, day, {
        anchor,
        forLeave: ignoreLeaves,
        assignments: indexed.get(`${employeeId}:${dateKey(day)}`) || [],
        leaves: ignoreLeaves ? [] : leavesByEmployee.get(employeeId) || [],
        callIns: callsByEmployee.get(employeeId) || [],
      });
      if (employeeConfig.rosterSource === 'live') info.rosterSource = 'live';
      return info;
    },
  };
}
