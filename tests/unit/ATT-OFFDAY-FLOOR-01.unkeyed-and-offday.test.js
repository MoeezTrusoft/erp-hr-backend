// ATT-OFFDAY-FLOOR-01 — off-day work is paid only for real time on site.
// ATT-UNKEYED-DEVICE-01 — devices that do not record IN/OUT are read by position.
//
// Off day: a 12-second IN/OUT on an employee's Saturday off earned a full day credit;
// so did a single scan on the 9 Nov holiday at Dalmia.
// Unkeyed: since the week of 9 Nov the Dalmia device stamps every scan 0 (check-in) and
// the Johar device has always stamped 1, so a trusted key made one employee's Saturday
// 13:22/14:36 visit a repeated check-in and the day MISSING_CHECKOUT.
import { describe, it, expect } from '@jest/globals';
import { offDayWorkCredited, unkeyedDevices, sessioniseByRoster } from '../../src/lib/attendanceReplay.js';

describe('ATT-OFFDAY-FLOOR-01 offDayWorkCredited', () => {
  it('refuses a 0-minute off-day session', () => {
    expect(offDayWorkCredited({ presenceMinutes: 0, workedMinutes: 0 }, { minSessionMinutes: 5 })).toBe(false);
  });
  it('refuses a session shorter than the policy floor', () => {
    expect(offDayWorkCredited({ presenceMinutes: 4 }, { minSessionMinutes: 5 })).toBe(false);
  });
  it('pays real off-day work, even outside the rostered window', () => {
    expect(offDayWorkCredited({ presenceMinutes: 304, workedMinutes: 0 }, { minSessionMinutes: 5 })).toBe(true);
  });
  it('uses a 5-minute floor when the policy has none, and never less than a minute', () => {
    expect(offDayWorkCredited({ presenceMinutes: 4 }, {})).toBe(false);
    expect(offDayWorkCredited({ presenceMinutes: 0 }, { minSessionMinutes: 0 })).toBe(false);
    expect(offDayWorkCredited({ presenceMinutes: 1 }, { minSessionMinutes: 0 })).toBe(true);
  });
});

describe('ATT-UNKEYED-DEVICE-01', () => {
  it('reads the device list from HR_ATTENDANCE_UNKEYED_DEVICES', () => {
    expect([...unkeyedDevices({ HR_ATTENDANCE_UNKEYED_DEVICES: ' A8LN181960262, EUF7243800353 ,' })])
      .toEqual(['A8LN181960262', 'EUF7243800353']);
    expect(unkeyedDevices({}).size).toBe(0);
  });

  it('pairs same-key Saturday scans by position', () => {
    const scan = (hhmm) => ({ punchedAt: new Date(`2026-11-14T${hhmm}:00.000Z`), status: 0, sn: 'A8LN181960262', trustDirection: false, unkeyed: true });
    const [s] = sessioniseByRoster([scan('13:22'), scan('14:36')],
      { type: 'weekly', offDays: [7], shift: { from: '15:30', to: '17:00' }, shiftByDay: { 6: { from: '13:30', to: '14:30' } } });
    expect(s.punches.map((p) => p.type)).toEqual(['IN', 'OUT']);
    // The device never offered a direction, so there is nothing to "correct".
    expect(s.corrections).toEqual([]);
  });
});
