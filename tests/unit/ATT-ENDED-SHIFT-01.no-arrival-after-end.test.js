// ATT-ENDED-SHIFT-01 — a check-in cannot arrive into a shift that has already ended.
//
// An employee (PECHS) is rostered 22:00-08:00 but has worked days since 23 Nov. His
// 10:49 check-in fell inside the previous night's checkout leniency (end + 4h), so it
// was read as a 13-hour-late arrival for that night: every day moved back one — his
// Sunday off came out PRESENT with Monday's hours and Monday came out ABSENT.
// A keyed check-in after the shift's end now goes to review instead of to the
// previous day.
import { describe, it, expect } from '@jest/globals';
import { sessioniseByRoster } from '../../src/lib/attendanceReplay.js';

const NIGHT = { type: 'weekly', offDays: [6, 7], shift: { from: '22:00', to: '08:00' } };
const scan = (iso, status, trustDirection = true) => ({ punchedAt: new Date(`${iso}:00.000Z`), status, sn: 'TTQ', trustDirection });
const dayOf = (s) => s.day.toISOString().slice(0, 10);

describe('ATT-ENDED-SHIFT-01', () => {
  const nightToDay = [scan('2026-11-20T19:16', 0), scan('2026-11-21T08:02', 1), scan('2026-11-23T10:49', 0), scan('2026-11-23T21:05', 1)];

  it('does not credit Sunday with Monday\'s day-shift scans', () => {
    const sessions = sessioniseByRoster(nightToDay, NIGHT);
    const sunday = sessions.filter((s) => dayOf(s) === '2026-11-22');
    expect(sunday).toEqual([]);
  });

  it('holds the 10:49 check-in for review rather than moving it', () => {
    const sessions = sessioniseByRoster(nightToDay, NIGHT);
    const arrival = sessions.find((s) => s.punches.some((p) => p.timestamp.toISOString().startsWith('2026-11-23T10:49')));
    expect(arrival.unassigned).toBe(true);
  });

  it('still pairs the real night shift before it', () => {
    const sessions = sessioniseByRoster(nightToDay, NIGHT);
    const friday = sessions.find((s) => dayOf(s) === '2026-11-20');
    expect(friday.punches.map((p) => p.type)).toEqual(['IN', 'OUT']);
  });

  it('still accepts a late arrival before the shift ends', () => {
    const sessions = sessioniseByRoster([scan('2026-11-24T03:30', 0), scan('2026-11-24T08:01', 1)], NIGHT);
    expect(sessions.map(dayOf)).toEqual(['2026-11-23']);
    expect(sessions[0].unassigned).toBe(false);
  });

  it('leaves a lone unkeyed scan after the end as that shift\'s departure', () => {
    // A lone scan on the Dalmia device, which does not record direction.
    const sessions = sessioniseByRoster([scan('2026-11-20T17:04', 0, false)],
      { type: 'weekly', offDays: [7], shift: { from: '16:00', to: '16:30' } });
    expect(sessions.map(dayOf)).toEqual(['2026-11-20']);
    expect(sessions[0].unassigned).toBe(false);
    expect(sessions[0].punches[0].type).toBe('OUT');
  });
});
