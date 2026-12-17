// HR-REC-INVITE — automated interview invitations.
//
// 1. HR picks the interviewers, a length and a date range.
// 2. findSlots reads everyone's real calendar — shift assignments, work
//    schedules, approved leave, holidays, interviews already booked and slots
//    held by other open invitations — and lists the times all of them (and the
//    candidate) are free. The AI picks the best few and says why; without AI a
//    rule-based pick does the same job.
// 3. sendInvite stores the offered slots, emails the candidate a private link
//    (through Communication) and returns the link to HR as well.
// 4. The candidate opens the link (public MCP tool, no ERP account), sees the
//    slots that are still free and books one: the interview is created with
//    the existing scheduling code and everyone gets a confirmation email.
//
// The existing interview screens and scheduling code are not changed; booking
// calls scheduleInterview() exactly as the Interviews page does.
import crypto from "node:crypto";
import prisma from "../lib/prisma.js";
import logger from "../lib/logger.js";
import { mcpCtx } from "../mcp/context.js";
import { tenantTransaction } from "../lib/rlsTenant.js";
import { approvedLeaveDays } from "../lib/approvedLeaveDays.js";
import {
  ZONE,
  eachDay,
  localDay,
  localTime,
  zonedTime,
  workWindows,
  subtract,
  intersect,
  slotsIn,
  clashes,
} from "../lib/interviewAvailability.js";
import { askJson } from "./jdMatching.service.js";
import { scheduleInterview } from "./interview.service.js";
import { assertInterviewGate } from "./preInterviewTest.service.js";
import { sendSystemEmail } from "./commMail.client.js";

const fail = (message, status = 409, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

export const BUFFER_MIN = 15; // gap kept around other interviews
export const LEAD_HOURS = 2; // never offer a slot sooner than this
export const MAX_RANGE_DAYS = 21;
export const MAX_INTERVIEWERS = 6;
export const MAX_OFFER = 5;
export const DEFAULT_OFFER = 4;
export const DEFAULT_EXPIRY_DAYS = 5;
export const INTERVIEW_TYPES = ["PHONE_SCREEN", "TECHNICAL", "BEHAVIORAL", "PANEL", "FINAL", "ONSITE", "VIDEO"];
const TYPE_LABEL = {
  PHONE_SCREEN: "Phone screen",
  TECHNICAL: "Technical interview",
  BEHAVIORAL: "Behavioural interview",
  PANEL: "Panel interview",
  FINAL: "Final interview",
  ONSITE: "On-site interview",
  VIDEO: "Video interview",
};
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
const CLOSED_STAGES = new Set(["hired", "rejected"]);
const INVALID_LINK = "This invitation link isn't valid. Please use the link from your email, or contact the recruiter.";

const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const ids = (list) => [...new Set((Array.isArray(list) ? list : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
const personName = (e) =>
  (e?.employee_name || [e?.first_name, e?.last_name].filter(Boolean).join(" ")).trim() || `Employee ${e?.id}`;
const candidateName = (c) => [c?.firstName, c?.lastName].filter(Boolean).join(" ").trim() || "Candidate";

// ─── token ──────────────────────────────────────────────────────────────────

function inviteSecret() {
  const secret = process.env.HR_KIOSK_CREDENTIAL_SECRET || process.env.INTERNAL_SERVICE_SECRET;
  if (!secret) throw fail("Interview invitations are not configured on this server", 500);
  return secret;
}
const newToken = () => crypto.randomBytes(24).toString("base64url");
export const hashInviteToken = (token) =>
  crypto.createHmac("sha256", inviteSecret()).update(`interview-invite:${String(token || "").trim()}`).digest("hex");

// The link the candidate opens. HR's own page sends its origin; it is used only
// when it is one this server serves (or a loopback address in development).
export function inviteOrigin(appOrigin, env = process.env) {
  if (env.HR_INVITE_BASE_URL) return env.HR_INVITE_BASE_URL.replace(/\/+$/, "");
  let url = null;
  try {
    url = appOrigin ? new URL(appOrigin) : null;
  } catch {
    url = null;
  }
  const allowed = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (url && /^https?:$/.test(url.protocol)) {
    if (allowed.includes(url.origin)) return url.origin;
    if (env.NODE_ENV !== "production" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.origin;
  }
  return allowed[0] || "http://127.0.0.1:5173";
}
export const inviteLink = (origin, token) => `${origin}/interview/pick/${token}`;

// ─── loading ────────────────────────────────────────────────────────────────

async function loadApplication(tenantId, applicationId) {
  const app = await prisma.application.findFirst({
    where: { id: Number(applicationId), tenantId },
    select: {
      id: true,
      stage: true,
      status: true,
      candidate: { select: { id: true, firstName: true, lastName: true, email: true } },
      jobRequisition: { select: { id: true, title: true, status: true } },
    },
  });
  if (!app) throw fail("Application not found", 404);
  return app;
}

async function loadInterviewers(tenantId, employeeIds) {
  const list = ids(employeeIds);
  if (!list.length) throw fail("Choose at least one interviewer", 400);
  if (list.length > MAX_INTERVIEWERS) throw fail(`Choose up to ${MAX_INTERVIEWERS} interviewers`, 400);
  const rows = await prisma.employee.findMany({
    where: { id: { in: list }, tenant_id: tenantId },
    select: { id: true, employee_name: true, first_name: true, last_name: true, job_title: true, work_email: true, email: true },
  });
  if (rows.length !== list.length) throw fail("One of the interviewers was not found", 404);
  return list.map((id) => rows.find((r) => r.id === id));
}

/**
 * Everyone's calendar between two civil days: per interviewer per day the
 * working windows, why they are off, and what is already booked; plus the
 * candidate's own booked interviews.
 */
export async function loadCalendars({ tenantId, employeeIds, fromDay, toDay, applicationId = null, excludeInviteIds = [], now = new Date() }) {
  const days = eachDay(fromDay, toDay);
  const firstDate = new Date(`${fromDay}T00:00:00Z`);
  const lastDate = new Date(`${toDay}T00:00:00Z`);
  const rangeStart = new Date(zonedTime(fromDay, "00:00").getTime() - DAY_MS);
  const rangeEnd = new Date(zonedTime(toDay, "00:00").getTime() + 2 * DAY_MS);

  // Sequential reads: the HR pool is small (5) and shared with background
  // workers, so parallel transactions here starve other requests.
  const assignments = await prisma.shiftAssignment.findMany({
      where: { tenantId, employeeId: { in: employeeIds }, date: { gte: firstDate, lte: lastDate } },
      select: { employeeId: true, date: true, status: true, fromTime: true, toTime: true },
    });
  const schedules = await prisma.workSchedule.findMany({
      where: {
        tenantId,
        employeeId: { in: employeeIds },
        effective_start_date: { lte: lastDate },
        OR: [{ effective_end_date: null }, { effective_end_date: { gte: firstDate } }],
      },
      select: { employeeId: true, effective_start_date: true, effective_end_date: true, schedule_pattern: true },
      orderBy: { effective_start_date: "desc" },
    });
  const leave = await approvedLeaveDays(prisma, { tenantId, employeeIds, from: firstDate, to: lastDate });
  const links = await prisma.employeeHolidayCalendar.findMany({
      where: { tenantId, employeeId: { in: employeeIds } },
      select: { employeeId: true, holidayCalendarId: true, effectiveFrom: true, effectiveTo: true },
    });
  const interviews = await prisma.interview.findMany({
      where: {
        tenantId,
        status: "SCHEDULED",
        scheduledAt: { gte: rangeStart, lte: rangeEnd },
        OR: [
          { interviewers: { some: { employeeId: { in: employeeIds } } } },
          ...(applicationId ? [{ applicationId: Number(applicationId) }] : []),
        ],
      },
      select: { id: true, applicationId: true, scheduledAt: true, durationMinutes: true, interviewers: { select: { employeeId: true } } },
    });
  const holds = await prisma.interviewInvite.findMany({
      where: {
        tenantId,
        status: "SENT",
        expiresAt: { gt: now },
        interviewerIds: { hasSome: employeeIds },
        ...(excludeInviteIds.length ? { id: { notIn: excludeInviteIds } } : {}),
      },
      select: { id: true, slots: true, interviewerIds: true, durationMinutes: true },
    });
  const holidays = links.length
    ? await prisma.holiday.findMany({
        where: { tenantId, holidayCalendarId: { in: [...new Set(links.map((l) => l.holidayCalendarId))] }, date: { gte: firstDate, lte: lastDate } },
        select: { holidayCalendarId: true, date: true, name: true, fullDay: true, startTime: true, endTime: true },
      })
    : [];

  const key = (emp, day) => `${emp}|${day}`;
  const assignmentBy = new Map(assignments.map((a) => [key(a.employeeId, a.date.toISOString().slice(0, 10)), a]));
  const leaveBy = new Set(leave.map((l) => key(l.employeeId, l.date)));

  const busyOf = new Map(employeeIds.map((id) => [id, []]));
  const candidateBusy = [];
  for (const iv of interviews) {
    const slot = { start: iv.scheduledAt, end: new Date(iv.scheduledAt.getTime() + (iv.durationMinutes || 60) * MIN_MS), kind: "interview" };
    for (const { employeeId } of iv.interviewers) busyOf.get(employeeId)?.push(slot);
    if (applicationId && iv.applicationId === Number(applicationId)) candidateBusy.push(slot);
  }
  for (const h of holds) {
    for (const s of Array.isArray(h.slots) ? h.slots : []) {
      const start = new Date(s.start);
      if (Number.isNaN(start.getTime())) continue;
      const slot = { start, end: new Date(start.getTime() + h.durationMinutes * MIN_MS), kind: "hold" };
      for (const emp of h.interviewerIds) busyOf.get(emp)?.push(slot);
    }
  }

  const people = new Map();
  for (const emp of employeeIds) {
    const perDay = [];
    for (const day of days) {
      const dayDate = new Date(`${day}T00:00:00Z`);
      const schedule = schedules.find(
        (s) => s.employeeId === emp && s.effective_start_date <= dayDate && (!s.effective_end_date || s.effective_end_date >= dayDate),
      );
      let { windows, source, off } = workWindows({ day, assignment: assignmentBy.get(key(emp, day)), schedule });
      const busy = [...busyOf.get(emp)];
      if (leaveBy.has(key(emp, day))) {
        windows = [];
        off = "On leave";
      }
      for (const link of links.filter((l) => l.employeeId === emp)) {
        if (link.effectiveFrom > new Date(dayDate.getTime() + DAY_MS) || (link.effectiveTo && link.effectiveTo < dayDate)) continue;
        for (const h of holidays.filter((x) => x.holidayCalendarId === link.holidayCalendarId && x.date.toISOString().slice(0, 10) === day)) {
          if (h.fullDay || !h.startTime || !h.endTime) {
            windows = [];
            off = `Holiday: ${h.name}`;
          } else {
            busy.push({ start: zonedTime(day, h.startTime), end: zonedTime(day, h.endTime), kind: "holiday" });
          }
        }
      }
      const dayStart = zonedTime(day, "00:00");
      const dayEnd = new Date(dayStart.getTime() + DAY_MS);
      const meetings = busyOf.get(emp).filter((b) => b.kind === "interview" && b.start >= dayStart && b.start < dayEnd).length;
      perDay.push({ day, source, off: windows.length ? null : off || "Not working", work: windows, free: subtract(windows, busy, BUFFER_MIN), meetings });
    }
    people.set(emp, perDay);
  }
  return { days, people, candidateBusy };
}

// ─── slot finding ───────────────────────────────────────────────────────────

function readRange({ from, to }, now = new Date()) {
  const today = localDay(now);
  const fromDay = isDay(from) ? from : addDays(today, 1);
  const toDay = isDay(to) ? to : addDays(fromDay, 13);
  if (fromDay < today) throw fail("The date range can't start in the past", 400);
  if (toDay < fromDay) throw fail("The end date must be on or after the start date", 400);
  if (eachDay(fromDay, toDay).length > MAX_RANGE_DAYS) throw fail(`Search up to ${MAX_RANGE_DAYS} days at a time`, 400);
  return { fromDay, toDay };
}

function readDuration(value) {
  const n = Number(value ?? 60);
  if (!Number.isInteger(n) || n < 15 || n > 240) throw fail("Interview length must be between 15 and 240 minutes", 400);
  return n;
}

/** Every slot on the grid when all interviewers and the candidate are free. */
export function commonSlots({ calendars, employeeIds, durationMinutes, now = new Date() }) {
  const notBefore = new Date(now.getTime() + LEAD_HOURS * 3_600_000);
  const out = [];
  calendars.days.forEach((day, dayIndex) => {
    let common = null;
    const load = [];
    for (const emp of employeeIds) {
      const entry = calendars.people.get(emp)[dayIndex];
      common = common === null ? entry.free : intersect(common, entry.free);
      load.push({ employeeId: emp, meetings: entry.meetings });
      if (!common.length) break;
    }
    if (!common?.length) return;
    common = subtract(common, calendars.candidateBusy, BUFFER_MIN);
    for (const s of slotsIn(common, { durationMin: durationMinutes, notBefore })) {
      out.push({ ...s, day, dayIndex, time: localTime(s.start), load });
    }
  });
  return out;
}

const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Rule-based preference: comfortable hours, light days, sooner rather than later. */
export function ruleScore(slot) {
  const m = minutesOf(slot.time);
  let score = 0;
  if (m >= 600 && m <= 900) score += 2; // 10:00–15:00
  else if (m >= 540 && m <= 960) score += 1; // 09:00–16:00
  if (m >= 780 && m < 840) score -= 1; // starts in the usual lunch hour
  score -= 0.5 * slot.load.reduce((sum, l) => sum + l.meetings, 0);
  score -= 0.1 * slot.dayIndex;
  return score;
}

function ruleReason(slot, names) {
  const parts = [slot.load.length > 1 ? `All ${slot.load.length} interviewers are free` : `${names[0] || "The interviewer"} is free`];
  const busiest = slot.load.filter((l) => l.meetings > 0);
  parts.push(
    busiest.length
      ? `${busiest.map((l) => `${names[slot.load.indexOf(l)]} has ${l.meetings} other interview${l.meetings === 1 ? "" : "s"}`).join(", ")} that day`
      : "no other interviews that day",
  );
  const m = minutesOf(slot.time);
  parts.push(m < 720 ? "a morning slot" : m < 960 ? "an afternoon slot" : "a late slot");
  return `${parts[0]}; ${parts.slice(1).join(", ")}.`;
}

/** Best `count` slots by rule, at most one a day while other days have room. */
export function pickByRules(slots, count) {
  const ranked = [...slots].sort((a, b) => ruleScore(b) - ruleScore(a) || a.start - b.start);
  const picked = [];
  for (const perDay of [1, 2, Infinity]) {
    for (const s of ranked) {
      if (picked.length >= count) break;
      if (picked.includes(s)) continue;
      if (picked.filter((p) => p.day === s.day).length >= perDay) continue;
      // Not two picks that overlap.
      if (picked.some((p) => s.start < p.end && s.end > p.start)) continue;
      picked.push(s);
    }
  }
  return picked.sort((a, b) => a.start - b.start);
}

const WEEKDAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });

export function slotPickPrompt({ slots, count, names, durationMinutes, interviewType }) {
  const lines = slots.map(
    (s, i) =>
      `${i}: ${WEEKDAY.format(new Date(`${s.day}T00:00:00Z`))} ${s.day} ${s.time} — other interviews that day: ${s.load
        .map((l, j) => `${names[j]} ${l.meetings}`)
        .join(", ")}`,
  );
  return `You schedule job interviews. Every option below is a time when all interviewers (${names.join(", ")}) and the candidate are free for a ${durationMinutes}-minute ${TYPE_LABEL[interviewType] || "interview"} (times are local, ${ZONE}).

Pick the ${count} best options to offer the candidate. Prefer:
- comfortable hours (mid-morning or early afternoon), not the lunch hour or the very end of the day;
- days when the interviewers have fewer other interviews;
- a spread across different days so the candidate has real choice;
- sooner dates over later ones when otherwise equal.
Never pick two options that overlap.

Options:
${lines.join("\n")}

Reply as JSON: {"picks":[{"index":<option number>,"reason":"<one short sentence for HR on why this slot is good>"}]}`;
}

async function pickByAi({ slots, count, names, durationMinutes, interviewType }) {
  // Keep the prompt small: the best-ranked 40 by rule are plenty to choose from.
  const pool = [...slots].sort((a, b) => ruleScore(b) - ruleScore(a)).slice(0, 40).sort((a, b) => a.start - b.start);
  const raw = await askJson(slotPickPrompt({ slots: pool, count, names, durationMinutes, interviewType }), 800);
  const picks = [];
  for (const p of Array.isArray(raw?.picks) ? raw.picks : []) {
    const s = pool[Number(p?.index)];
    if (!s || picks.some((x) => x.slot === s || (s.start < x.slot.end && s.end > x.slot.start))) continue;
    picks.push({ slot: s, reason: String(p?.reason || "").trim().slice(0, 240) });
    if (picks.length >= count) break;
  }
  if (!picks.length) throw new Error("AI returned no usable picks");
  return picks.sort((a, b) => a.slot.start - b.slot.start);
}

const slotOut = (s, reason) => ({ start: s.start.toISOString(), end: s.end.toISOString(), day: s.day, time: s.time, reason });

export async function findSlots({ tenantId, applicationId, interviewerIds, durationMinutes, interviewType = "PANEL", from, to, count, now = new Date() }) {
  const app = await loadApplication(tenantId, applicationId);
  if (CLOSED_STAGES.has(app.stage)) throw fail(`This application is ${app.stage}; there is no interview to schedule.`);
  const people = await loadInterviewers(tenantId, interviewerIds);
  const employeeIds = people.map((p) => p.id);
  const names = people.map(personName);
  const duration = readDuration(durationMinutes);
  const want = Math.min(MAX_OFFER, Math.max(1, Number(count) || DEFAULT_OFFER));
  const { fromDay, toDay } = readRange({ from, to }, now);

  // This candidate's own open invitation would be replaced, so its held slots stay offerable.
  const own = await prisma.interviewInvite.findMany({ where: { tenantId, applicationId: app.id, status: "SENT" }, select: { id: true } });
  const calendars = await loadCalendars({ tenantId, employeeIds, fromDay, toDay, applicationId: app.id, excludeInviteIds: own.map((o) => o.id), now });
  const all = commonSlots({ calendars, employeeIds, durationMinutes: duration, now });

  let slots = [];
  let aiUsed = false;
  let aiNote = null;
  if (all.length) {
    if (process.env.OPENAI_API_KEY && all.length > want) {
      try {
        const picks = await pickByAi({ slots: all, count: want, names, durationMinutes: duration, interviewType });
        slots = picks.map((p) => slotOut(p.slot, p.reason || ruleReason(p.slot, names)));
        aiUsed = true;
      } catch (err) {
        logger.warn({ err: err?.message }, "invite: AI slot pick failed; using rules");
        aiNote = "AI suggestions are unavailable right now, so the best slots were picked by rule.";
      }
    }
    if (!aiUsed) slots = pickByRules(all, want).map((s) => slotOut(s, ruleReason(s, names)));
  }

  const freeDays = new Set(all.map((s) => s.day));
  return {
    application: { id: app.id, candidate: candidateName(app.candidate), email: app.candidate?.email || null, requisition: app.jobRequisition },
    range: { from: fromDay, to: toDay, zone: ZONE },
    durationMinutes: duration,
    slots,
    totalFree: all.length,
    aiUsed,
    note: all.length ? aiNote : "No time in this range suits everyone. Try a wider date range, a shorter interview or fewer interviewers.",
    interviewers: people.map((p, i) => ({
      id: p.id,
      name: names[i],
      jobTitle: p.job_title || null,
      days: calendars.people.get(p.id).map((d) => ({
        day: d.day,
        off: d.off,
        source: d.source,
        meetings: d.meetings,
        work: d.work.map((w) => ({ from: localTime(w.start), to: localTime(w.end) })),
        freeMinutes: Math.round(d.free.reduce((sum, w) => sum + (w.end - w.start), 0) / MIN_MS),
      })),
    })),
    days: calendars.days.map((day) => ({ day, freeSlots: all.filter((s) => s.day === day).length, everyoneFree: freeDays.has(day) })),
  };
}

/** True when `slot` sits inside everyone's free time (re-checked before sending and booking). */
function stillFree(calendars, employeeIds, slot) {
  const day = localDay(slot.start);
  const index = calendars.days.indexOf(day);
  if (index < 0) return false;
  for (const emp of employeeIds) {
    const free = calendars.people.get(emp)[index].free;
    if (!free.some((w) => w.start <= slot.start && w.end >= slot.end)) return false;
  }
  return !clashes(slot, calendars.candidateBusy, BUFFER_MIN);
}

function readSlots(slots, duration, now) {
  const list = (Array.isArray(slots) ? slots : [])
    .map((s) => new Date(typeof s === "string" ? s : s?.start))
    .filter((d) => !Number.isNaN(d.getTime()))
    .sort((a, b) => a - b);
  const unique = list.filter((d, i) => i === 0 || d.getTime() !== list[i - 1].getTime());
  if (!unique.length) throw fail("Choose at least one slot to offer", 400);
  if (unique.length > MAX_OFFER) throw fail(`Offer up to ${MAX_OFFER} slots`, 400);
  if (unique[0] < new Date(now.getTime() + LEAD_HOURS * 3_600_000 - 5 * MIN_MS))
    throw fail("One of the slots is too soon. Find slots again.", 409, "HR-INVITE-SLOT-TAKEN");
  return unique.map((start) => ({ start, end: new Date(start.getTime() + duration * MIN_MS) }));
}

// ─── emails ─────────────────────────────────────────────────────────────────

const fmtDateTime = (d) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const zoneLabel = `${ZONE.replace(/_/g, " ")} time`;

export function inviteEmail({ candidate, jobTitle, interviewType, roundName = null, durationMinutes, location, slots, link, expiresAt, message }) {
  const what = `${roundName ? `${roundName} – ` : ""}${TYPE_LABEL[interviewType] || "Interview"} for ${jobTitle}`;
  const list = slots.map((s) => `• ${fmtDateTime(s.start)}`).join("\n");
  const text = `Dear ${candidate},

Thank you for applying for ${jobTitle}. We would like to invite you to a ${durationMinutes}-minute ${(TYPE_LABEL[interviewType] || "interview").toLowerCase()}${location ? ` (${location})` : ""}.
${message ? `\n${message}\n` : ""}
Please choose the time that suits you best (${zoneLabel}):
${list}

Pick your slot here: ${link}

This link is personal to you and stays open until ${fmtDateTime(expiresAt)}.

Kind regards,
The recruitment team`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937;line-height:1.55;max-width:560px">
<p>Dear ${esc(candidate)},</p>
<p>Thank you for applying for <strong>${esc(jobTitle)}</strong>. We would like to invite you to a ${durationMinutes}-minute ${esc((TYPE_LABEL[interviewType] || "interview").toLowerCase())}${location ? ` (${esc(location)})` : ""}.</p>
${message ? `<p>${esc(message).replace(/\n/g, "<br>")}</p>` : ""}
<p>Please choose the time that suits you best (${esc(zoneLabel)}):</p>
<ul>${slots.map((s) => `<li>${esc(fmtDateTime(s.start))}</li>`).join("")}</ul>
<p><a href="${esc(link)}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">Choose my interview time</a></p>
<p style="color:#6b7280;font-size:12px">This link is personal to you and stays open until ${esc(fmtDateTime(expiresAt))}.</p>
<p>Kind regards,<br>The recruitment team</p></div>`;
  return { subject: `Interview invitation: ${what}`, text, html };
}

function confirmationEmail({ to, name, jobTitle, interviewType, start, durationMinutes, location, forCandidate, candidate }) {
  const what = TYPE_LABEL[interviewType] || "Interview";
  const when = `${fmtDateTime(start)} (${zoneLabel}), ${durationMinutes} minutes`;
  const intro = forCandidate
    ? `Your ${what.toLowerCase()} for ${jobTitle} is booked.`
    : `${candidate} booked a ${what.toLowerCase()} for ${jobTitle}. You are on the interview panel.`;
  const text = `Dear ${name},

${intro}

When: ${when}${location ? `\nWhere: ${location}` : ""}

Kind regards,
The recruitment team`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937;line-height:1.55;max-width:560px">
<p>Dear ${esc(name)},</p><p>${esc(intro)}</p>
<p><strong>When:</strong> ${esc(when)}${location ? `<br><strong>Where:</strong> ${esc(location)}` : ""}</p>
<p>Kind regards,<br>The recruitment team</p></div>`;
  return { to, subject: `${forCandidate ? "Interview confirmed" : "Interview booked"}: ${what} for ${jobTitle}`, text, html };
}

async function trySend(tenantId, mail) {
  try {
    await sendSystemEmail({ tenantId, ...mail });
    return { emailStatus: "SENT", emailError: null };
  } catch (err) {
    return { emailStatus: "FAILED", emailError: err?.message || "The email could not be sent." };
  }
}

// ─── HR: send / list / resend / cancel ──────────────────────────────────────

// `now` is the caller's clock (tests and send/resend pass theirs), so the
// EXPIRED label agrees with the expiry the same call just computed.
function inviteView(invite, names = new Map(), extra = {}, now = new Date()) {
  const app = invite.application;
  return {
    id: invite.id,
    applicationId: invite.applicationId,
    candidate: app ? candidateName(app.candidate) : null,
    email: app?.candidate?.email || null,
    requisition: app?.jobRequisition ? { id: app.jobRequisition.id, title: app.jobRequisition.title } : null,
    interviewType: invite.interviewType,
    durationMinutes: invite.durationMinutes,
    location: invite.location,
    message: invite.message,
    interviewers: invite.interviewerIds.map((id) => ({ id, name: names.get(id) || `Employee ${id}` })),
    slots: (Array.isArray(invite.slots) ? invite.slots : []).map((s) => ({ start: s.start, end: s.end, reason: s.reason || null })),
    status: invite.status === "SENT" && invite.expiresAt <= now ? "EXPIRED" : invite.status,
    emailStatus: invite.emailStatus,
    emailError: invite.emailError,
    expiresAt: invite.expiresAt,
    bookedStart: invite.bookedStart,
    bookedAt: invite.bookedAt,
    interviewId: invite.interviewId,
    roundId: invite.roundId ?? null,
    round: invite.round?.name ?? null,
    createdAt: invite.createdAt,
    ...extra,
  };
}

const INVITE_INCLUDE = {
  application: {
    select: {
      id: true,
      candidate: { select: { firstName: true, lastName: true, email: true } },
      jobRequisition: { select: { id: true, title: true } },
    },
  },
  round: { select: { name: true } },
};

async function namesFor(tenantId, invites) {
  const all = [...new Set(invites.flatMap((i) => i.interviewerIds))];
  if (!all.length) return new Map();
  const rows = await prisma.employee.findMany({
    where: { id: { in: all }, tenant_id: tenantId },
    select: { id: true, employee_name: true, first_name: true, last_name: true },
  });
  return new Map(rows.map((r) => [r.id, personName(r)]));
}

export async function sendInvite({
  tenantId,
  userId = null,
  applicationId,
  interviewerIds,
  durationMinutes,
  interviewType = "PANEL",
  location = null,
  slots,
  reasons = null,
  message = null,
  expiresInDays = DEFAULT_EXPIRY_DAYS,
  appOrigin = null,
  roundId = null,
  now = new Date(),
}) {
  const app = await loadApplication(tenantId, applicationId);
  if (CLOSED_STAGES.has(app.stage)) throw fail(`This application is ${app.stage}; there is no interview to schedule.`);
  // HR-REC-ROUNDS: the round must be part of this requisition's plan.
  let round = null;
  if (roundId != null && roundId !== "") {
    round = await prisma.interviewRound.findFirst({
      where: { tenantId, id: Number(roundId), jobRequisitionId: app.jobRequisition?.id ?? -1, isActive: true },
      select: { id: true, name: true },
    });
    if (!round) throw fail("That interview round is not part of this job's plan.", 400);
  }
  if (!app.candidate?.email) throw fail("This candidate has no email address. Add one to their profile first.", 400);
  if (!INTERVIEW_TYPES.includes(interviewType)) throw fail("Unknown interview type", 400);
  const people = await loadInterviewers(tenantId, interviewerIds);
  const employeeIds = people.map((p) => p.id);
  const duration = readDuration(durationMinutes);
  const offered = readSlots(slots, duration, now);
  const days = Math.min(14, Math.max(1, Number(expiresInDays) || DEFAULT_EXPIRY_DAYS));

  // A cleared pre-interview test is required before an interview, as on the Interviews page.
  await tenantTransaction(prisma, async (tx) => assertInterviewGate(tx, tenantId, app.id));

  // Re-check every slot against the live calendars (ignoring this
  // application's own open invite, which this one replaces).
  const previous = await prisma.interviewInvite.findMany({
    where: { tenantId, applicationId: app.id, status: "SENT" },
    select: { id: true },
  });
  const calendars = await loadCalendars({
    tenantId,
    employeeIds,
    fromDay: localDay(offered[0].start),
    toDay: localDay(offered[offered.length - 1].start),
    applicationId: app.id,
    excludeInviteIds: previous.map((p) => p.id),
    now,
  });
  const taken = offered.filter((s) => !stillFree(calendars, employeeIds, s));
  if (taken.length) {
    throw fail(
      `${taken.length === 1 ? "A slot is" : `${taken.length} slots are`} no longer free for everyone (${taken.map((s) => fmtDateTime(s.start)).join("; ")}). Find slots again.`,
      409,
      "HR-INVITE-SLOT-TAKEN",
    );
  }

  const lastStart = offered[offered.length - 1].start;
  const expiresAt = new Date(Math.min(now.getTime() + days * DAY_MS, lastStart.getTime() - LEAD_HOURS * 3_600_000));
  const reasonList = Array.isArray(reasons) ? reasons : Array.isArray(slots) ? slots : [];
  const reasonOf = (start) => {
    const r = reasonList.length ? reasonList.find((x) => new Date(x?.start).getTime() === start.getTime()) : null;
    return r?.reason ? String(r.reason).slice(0, 240) : null;
  };

  // One open invitation per application: a new one replaces the old.
  if (previous.length) {
    await prisma.interviewInvite.updateMany({ where: { tenantId, id: { in: previous.map((p) => p.id) }, status: "SENT" }, data: { status: "CANCELLED" } });
  }

  const token = newToken();
  const invite = await prisma.interviewInvite.create({
    data: {
      tenantId,
      applicationId: app.id,
      tokenHash: hashInviteToken(token),
      interviewType,
      durationMinutes: duration,
      location: location ? String(location).slice(0, 300) : null,
      interviewerIds: employeeIds,
      slots: offered.map((s) => ({ start: s.start.toISOString(), end: s.end.toISOString(), reason: reasonOf(s.start) })),
      message: message ? String(message).slice(0, 2000) : null,
      expiresAt,
      roundId: round?.id ?? null,
      createdById: userId ? Number(userId) || null : null,
    },
  });

  const link = inviteLink(inviteOrigin(appOrigin), token);
  const mail = inviteEmail({
    candidate: candidateName(app.candidate),
    jobTitle: app.jobRequisition?.title || "the role",
    interviewType,
    roundName: round?.name ?? null,
    durationMinutes: duration,
    location: invite.location,
    slots: offered,
    link,
    expiresAt,
    message: invite.message,
  });
  const sent = await trySend(tenantId, { to: [app.candidate.email], ...mail });
  const saved = await prisma.interviewInvite.update({ where: { id: invite.id }, data: sent, include: INVITE_INCLUDE });
  return inviteView(saved, new Map(people.map((p) => [p.id, personName(p)])), { link, replaced: previous.length }, now);
}

/** New link (the old one stops working) and the email again. */
export async function resendInvite({ tenantId, inviteId, appOrigin = null, now = new Date() }) {
  const invite = await prisma.interviewInvite.findFirst({ where: { id: Number(inviteId), tenantId }, include: INVITE_INCLUDE });
  if (!invite) throw fail("Invitation not found", 404);
  if (invite.status !== "SENT" || invite.expiresAt <= now) throw fail("Only an open invitation can be sent again. Send a new one instead.");
  const token = newToken();
  const link = inviteLink(inviteOrigin(appOrigin), token);
  const app = invite.application;
  const mail = inviteEmail({
    candidate: candidateName(app.candidate),
    jobTitle: app.jobRequisition?.title || "the role",
    interviewType: invite.interviewType,
    durationMinutes: invite.durationMinutes,
    location: invite.location,
    slots: invite.slots.map((s) => ({ start: new Date(s.start) })),
    link,
    expiresAt: invite.expiresAt,
    message: invite.message,
  });
  await prisma.interviewInvite.update({ where: { id: invite.id }, data: { tokenHash: hashInviteToken(token) } });
  const sent = app.candidate?.email ? await trySend(tenantId, { to: [app.candidate.email], ...mail }) : { emailStatus: "FAILED", emailError: "No email address" };
  const saved = await prisma.interviewInvite.update({ where: { id: invite.id }, data: sent, include: INVITE_INCLUDE });
  return inviteView(saved, await namesFor(tenantId, [saved]), { link }, now);
}

export async function cancelInvite({ tenantId, inviteId }) {
  const invite = await prisma.interviewInvite.findFirst({ where: { id: Number(inviteId), tenantId }, select: { id: true, status: true } });
  if (!invite) throw fail("Invitation not found", 404);
  if (invite.status !== "SENT") throw fail(`This invitation is already ${invite.status.toLowerCase()}.`);
  await prisma.interviewInvite.updateMany({ where: { id: invite.id, tenantId, status: "SENT" }, data: { status: "CANCELLED" } });
  const saved = await prisma.interviewInvite.findFirst({ where: { id: invite.id, tenantId }, include: INVITE_INCLUDE });
  return inviteView(saved, await namesFor(tenantId, [saved]));
}

export async function listInvites({ tenantId, applicationId, jobRequisitionId, status }) {
  const where = { tenantId };
  if (applicationId) where.applicationId = Number(applicationId);
  if (jobRequisitionId) where.application = { jobRequisitionId: Number(jobRequisitionId) };
  if (status === "OPEN") Object.assign(where, { status: "SENT", expiresAt: { gt: new Date() } });
  else if (status === "EXPIRED") where.OR = [{ status: "EXPIRED" }, { status: "SENT", expiresAt: { lte: new Date() } }];
  else if (status) where.status = String(status);
  const rows = await prisma.interviewInvite.findMany({ where, include: INVITE_INCLUDE, orderBy: { createdAt: "desc" }, take: 200 });
  const names = await namesFor(tenantId, rows);
  return { items: rows.map((r) => inviteView(r, names)) };
}

// ─── HR: interview calendar (the copy of the Leave calendar reads this) ─────

export async function interviewCalendar({ tenantId, from, to, employeeId }) {
  if (!isDay(from) || !isDay(to) || to < from) throw fail("Give a valid date range", 400);
  if (eachDay(from, to).length > 62) throw fail("Show up to 62 days at a time", 400);
  const start = zonedTime(from, "00:00");
  const end = new Date(zonedTime(to, "00:00").getTime() + DAY_MS);
  const emp = employeeId ? Number(employeeId) : null;

  const interviews = await prisma.interview.findMany({
    where: {
      tenantId,
      scheduledAt: { gte: start, lt: end },
      status: { in: ["SCHEDULED", "COMPLETED", "NO_SHOW"] },
      ...(emp ? { interviewers: { some: { employeeId: emp } } } : {}),
    },
    select: {
      id: true,
      scheduledAt: true,
      durationMinutes: true,
      interviewType: true,
      location: true,
      status: true,
      decision: true,
      round: { select: { name: true } },
      application: {
        select: { id: true, candidate: { select: { firstName: true, lastName: true } }, jobRequisition: { select: { id: true, title: true } } },
      },
      interviewers: { select: { employee: { select: { id: true, employee_name: true, first_name: true, last_name: true } } } },
    },
    orderBy: { scheduledAt: "asc" },
  });
  const invites = await prisma.interviewInvite.findMany({
    where: { tenantId, status: "SENT", expiresAt: { gt: new Date() }, ...(emp ? { interviewerIds: { has: emp } } : {}) },
    include: INVITE_INCLUDE,
  });
  const names = await namesFor(tenantId, invites);
  const leave = await approvedLeaveDays(prisma, {
    tenantId,
    employeeIds: emp ? [emp] : undefined,
    from: new Date(`${from}T00:00:00Z`),
    to: new Date(`${to}T00:00:00Z`),
  });
  const leaveIds = [...new Set(leave.map((l) => l.employeeId))];
  const leaveNames = leaveIds.length
    ? new Map(
        (
          await prisma.employee.findMany({
            where: { id: { in: leaveIds }, tenant_id: tenantId },
            select: { id: true, employee_name: true, first_name: true, last_name: true },
          })
        ).map((e) => [e.id, personName(e)]),
      )
    : new Map();

  const events = [
    ...interviews.map((iv) => ({
      kind: "interview",
      id: `iv-${iv.id}`,
      interviewId: iv.id,
      applicationId: iv.application?.id ?? null,
      requisitionId: iv.application?.jobRequisition?.id ?? null,
      start: iv.scheduledAt.toISOString(),
      end: new Date(iv.scheduledAt.getTime() + (iv.durationMinutes || 60) * MIN_MS).toISOString(),
      day: localDay(iv.scheduledAt),
      title: candidateName(iv.application?.candidate),
      subtitle: iv.application?.jobRequisition?.title || null,
      round: iv.round?.name ?? null,
      decision: iv.decision ?? null,
      interviewType: iv.interviewType,
      location: iv.location,
      status: iv.status,
      people: iv.interviewers.map((x) => personName(x.employee)),
    })),
    ...invites.flatMap((inv) =>
      (inv.slots || [])
        .map((s) => ({ s, at: new Date(s.start) }))
        .filter(({ at }) => at >= start && at < end)
        .map(({ s, at }) => ({
          kind: "offered",
          id: `inv-${inv.id}-${s.start}`,
          inviteId: inv.id,
          applicationId: inv.applicationId,
          requisitionId: inv.application?.jobRequisition?.id ?? null,
          start: s.start,
          end: s.end,
          day: localDay(at),
          title: candidateName(inv.application?.candidate),
          subtitle: inv.application?.jobRequisition?.title || null,
          round: inv.round?.name ?? null,
          interviewType: inv.interviewType,
          location: inv.location,
          status: "OFFERED",
          people: inv.interviewerIds.map((id) => names.get(id) || `Employee ${id}`),
        })),
    ),
    ...leave
      .filter((l, i, all) => all.findIndex((x) => x.employeeId === l.employeeId && x.date === l.date) === i)
      .map((l) => ({
        kind: "leave",
        id: `lv-${l.employeeId}-${l.date}`,
        day: l.date,
        title: leaveNames.get(l.employeeId) || `Employee ${l.employeeId}`,
        subtitle: "On leave",
        people: [],
      })),
  ];
  return { zone: ZONE, from, to, events };
}

// ─── candidate (public tools) ───────────────────────────────────────────────

// Resolve the link token to its invitation, then run `fn` inside that
// company. The lookup is the only SYSTEM read: by the unique token hash.
async function withInviteToken(credential, fn) {
  const token = String(credential || "").trim();
  if (token.length < 20 || token.length > 200) throw fail(INVALID_LINK, 403);
  const hash = hashInviteToken(token);
  const found = await mcpCtx.run({ system: true }, async () =>
    await prisma.interviewInvite.findUnique({ where: { tokenHash: hash }, select: { id: true, tenantId: true } }),
  );
  if (!found?.tenantId) throw fail(INVALID_LINK, 403);
  const ctx = { user: { tenantId: found.tenantId, userId: null, isAdmin: false }, permissions: [], publicInvite: true };
  return mcpCtx.run(ctx, async () => fn(found.id, found.tenantId));
}

async function candidateView(inviteId, tenantId, now = new Date()) {
  const invite = await prisma.interviewInvite.findFirst({ where: { id: inviteId, tenantId }, include: INVITE_INCLUDE });
  if (!invite) throw fail(INVALID_LINK, 403);
  let status = invite.status;
  if (status === "SENT" && invite.expiresAt <= now) {
    await prisma.interviewInvite.updateMany({ where: { id: invite.id, tenantId, status: "SENT" }, data: { status: "EXPIRED" } });
    status = "EXPIRED";
  }
  const offered = (invite.slots || []).map((s) => ({ start: new Date(s.start), end: new Date(s.end) }));
  let available = offered.map(() => false);
  if (status === "SENT" && offered.length) {
    const calendars = await loadCalendars({
      tenantId,
      employeeIds: invite.interviewerIds,
      fromDay: localDay(offered[0].start),
      toDay: localDay(offered[offered.length - 1].start),
      applicationId: invite.applicationId,
      excludeInviteIds: [invite.id],
      now,
    });
    const soonest = now.getTime() + 30 * MIN_MS;
    available = offered.map((s) => s.start.getTime() > soonest && stillFree(calendars, invite.interviewerIds, s));
  }
  return {
    invite,
    status,
    offered,
    view: {
      status,
      candidate: invite.application?.candidate?.firstName || "there",
      jobTitle: invite.application?.jobRequisition?.title || "the role",
      interviewType: invite.interviewType,
      interviewLabel: TYPE_LABEL[invite.interviewType] || "Interview",
      durationMinutes: invite.durationMinutes,
      location: invite.location,
      message: invite.message,
      zone: ZONE,
      expiresAt: invite.expiresAt,
      bookedStart: invite.bookedStart,
      slots: offered.map((s, i) => ({ start: s.start.toISOString(), end: s.end.toISOString(), available: available[i] })),
    },
  };
}

export async function openInvite({ credential, now = new Date() }) {
  return withInviteToken(credential, async (id, tenantId) => (await candidateView(id, tenantId, now)).view);
}

export async function bookInvite({ credential, start, now = new Date() }) {
  return withInviteToken(credential, async (id, tenantId) => {
    const { invite, status, offered, view } = await candidateView(id, tenantId, now);
    if (status === "BOOKED") throw fail("You have already booked this interview.", 409, "HR-INVITE-BOOKED");
    if (status !== "SENT") throw fail("This invitation is no longer open. Please contact the recruiter for a new one.", 410, "HR-INVITE-CLOSED");
    const at = new Date(start);
    const index = offered.findIndex((s) => s.start.getTime() === at.getTime());
    if (index < 0) throw fail("Please choose one of the offered times.", 400);
    if (!view.slots[index].available)
      throw fail("Sorry, that time was just taken. Please choose another one.", 409, "HR-INVITE-SLOT-TAKEN");

    // Claim the invitation first so two clicks can't book twice.
    const claimed = await prisma.interviewInvite.updateMany({
      where: { id: invite.id, tenantId, status: "SENT" },
      data: { status: "BOOKED", bookedStart: at, bookedAt: now },
    });
    if (!claimed.count) throw fail("You have already booked this interview.", 409, "HR-INVITE-BOOKED");
    let interview;
    try {
      interview = await scheduleInterview({
        applicationId: invite.applicationId,
        interviewType: invite.interviewType,
        scheduledAt: at.toISOString(),
        durationMinutes: invite.durationMinutes,
        location: invite.location,
        interviewerIds: invite.interviewerIds,
        notes: "Booked by the candidate from an interview invitation.",
        tenantId,
      });
    } catch (err) {
      await prisma.interviewInvite.updateMany({ where: { id: invite.id, tenantId, status: "BOOKED" }, data: { status: "SENT", bookedStart: null, bookedAt: null } });
      logger.warn({ err: err?.message, inviteId: invite.id }, "invite: booking failed");
      if (err?.code === "HR-REC-TEST-GATE") throw fail("This interview can't be booked yet. Please contact the recruiter.", 409, err.code);
      throw fail("The interview could not be booked. Please try again.", 500);
    }
    await prisma.interviewInvite.update({ where: { id: invite.id }, data: { interviewId: interview.id } });
    // HR-REC-ROUNDS: the booked interview belongs to the invitation's round.
    if (invite.roundId) await prisma.interview.update({ where: { id: interview.id }, data: { roundId: invite.roundId } });

    // Confirmations: the candidate and every interviewer. Failures don't undo the booking.
    const jobTitle = view.jobTitle;
    const name = candidateName(invite.application?.candidate);
    const base = { jobTitle, interviewType: invite.interviewType, start: at, durationMinutes: invite.durationMinutes, location: invite.location };
    if (invite.application?.candidate?.email) {
      await trySend(tenantId, confirmationEmail({ ...base, to: [invite.application.candidate.email], name, forCandidate: true }));
    }
    for (const row of interview.interviewers || []) {
      const e = await prisma.employee.findFirst({ where: { id: row.employee.id, tenant_id: tenantId }, select: { work_email: true, email: true } });
      const to = e?.work_email || e?.email;
      if (to) await trySend(tenantId, confirmationEmail({ ...base, to: [to], name: personName(row.employee), forCandidate: false, candidate: name }));
    }
    return { status: "BOOKED", bookedStart: at.toISOString(), durationMinutes: invite.durationMinutes, location: invite.location, jobTitle, zone: ZONE };
  });
}
