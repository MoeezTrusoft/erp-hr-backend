// HR-ROSTER-06 — crossesMidnight must agree with the shift's own hours.
//
// A day-shift roster request was filed as 10:00-20:00 with
// crossesMidnight:true. Shift windows are built from from/to, so the flag is
// ignored by the evaluator — but anything else reading it (the request mirror,
// the roster UI) gets a night shift that does not exist. None of the 127 stored
// rosters that carry the flag contradicts its hours, so refusing at write is safe.
import { describe, it, expect } from '@jest/globals';
import { settleCrossesMidnight, validateSchedulePattern } from '../../src/lib/schedulePattern.js';

const errors = (pattern) => validateSchedulePattern({ type: 'weekly', offDays: [6, 7], ...pattern }).errors;

describe('HR-ROSTER-06 crossesMidnight', () => {
  it('refuses a day shift flagged as crossing midnight', () => {
    expect(errors({ shift: { from: '10:00', to: '20:00' }, crossesMidnight: true }))
      .toEqual([expect.stringMatching(/^crossesMidnight:/)]);
  });
  it('refuses a night shift flagged as not crossing midnight', () => {
    expect(errors({ shift: { from: '22:00', to: '08:00' }, crossesMidnight: false }))
      .toEqual([expect.stringMatching(/^crossesMidnight:/)]);
  });
  it('accepts consistent flags and an absent flag', () => {
    expect(errors({ shift: { from: '22:00', to: '08:00' }, crossesMidnight: true })).toEqual([]);
    expect(errors({ shift: { from: '10:00', to: '20:00' }, crossesMidnight: false })).toEqual([]);
    expect(errors({ shift: { from: '10:00', to: '20:00' } })).toEqual([]);
  });
  it('refuses a flag that is not a boolean', () => {
    expect(errors({ shift: { from: '10:00', to: '20:00' }, crossesMidnight: 'yes' }))
      .toEqual([expect.stringMatching(/^crossesMidnight:/)]);
  });

  it('corrects a stale flag on the write path instead of refusing the roster', () => {
    const stale = { type: 'weekly', offDays: [6, 7], shift: { from: '10:00', to: '20:00' }, crossesMidnight: true };
    const settled = settleCrossesMidnight(stale);
    expect(settled.crossesMidnight).toBe(false);
    expect(validateSchedulePattern(settled).errors).toEqual([]);
    expect(stale.crossesMidnight).toBe(true);
    const night = { ...stale, shift: { from: '22:00', to: '08:00' }, crossesMidnight: false };
    expect(settleCrossesMidnight(night).crossesMidnight).toBe(true);
    const fine = { ...stale, crossesMidnight: false };
    expect(settleCrossesMidnight(fine)).toBe(fine);
    const absent = { type: 'weekly', shift: { from: '10:00', to: '20:00' } };
    expect(settleCrossesMidnight(absent)).toBe(absent);
  });
});
