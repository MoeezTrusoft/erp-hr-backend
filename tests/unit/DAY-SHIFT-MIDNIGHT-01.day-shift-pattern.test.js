// DAY-SHIFT-MIDNIGHT-01 — a one-day shift is checked with its own crosses-midnight flag, not the roster's.
import { dayShiftPattern } from "../../src/services/dayShiftChangeRequest.service.js";
import { validateSchedulePattern } from "../../src/lib/schedulePattern.js";

const night = { type: "weekly", shift: { from: "22:00", to: "08:00" }, offDays: [6, 7], shiftHours: 10, crossesMidnight: true };
const day = { type: "weekly", shift: { from: "09:00", to: "17:00" }, offDays: [], crossesMidnight: false };

describe("DAY-SHIFT-MIDNIGHT-01 one-day shift pattern", () => {
  test("a night-crew employee can be given a day shift", () => {
    const p = dayShiftPattern(night, "11:00", "21:00");
    expect(p.crossesMidnight).toBe(false);
    expect(validateSchedulePattern(p).errors).toEqual([]);
  });
  test("a day-shift employee can be given a night shift", () => {
    const p = dayShiftPattern(day, "22:00", "06:00");
    expect(p.crossesMidnight).toBe(true);
    expect(validateSchedulePattern(p)).toMatchObject({ valid: true });
  });
  test("the day's shift replaces the roster's shifts and off days", () => {
    const p = dayShiftPattern({ ...night, shiftByDay: { 1: { from: "08:00", to: "16:00" } } }, "11:00", "21:00");
    expect(p.shift).toEqual({ from: "11:00", to: "21:00" });
    expect(p.shiftByDay).toBeUndefined();
    expect(p.offDays).toEqual([]);
  });
});
