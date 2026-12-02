// ATT-DOUBLE-PRESS-02 — a check-in pressed seconds AFTER a check-out, with no shift starting, is part of that check-out.
//
// An employee (18:00-04:00, Sat/Sun off) worked Fri 27 Nov from 17:39 and left Sat 28 Nov at
// 04:30:31 with OUT, then pressed IN 15 seconds later. The IN came after the Friday shift had
// ended, so it was not an arrival for it; standing alone it made the Saturday off a
// PUNCH_CONFLICT. A real hand-over (OUT then IN between back-to-back shifts) sits on a rostered
// start and is kept (ATT-DOUBLE-PRESS-01 covers it).
import { describe, it, expect } from '@jest/globals';
import { sessioniseByRoster } from '../../src/lib/attendanceReplay.js';

const LATE = { type: 'weekly', offDays: [6, 7], shift: { from: '18:00', to: '04:00' } };
const scan = (iso, status, sn = 'TTQ') => ({ punchedAt: new Date(`${iso}.000Z`), status, sn, trustDirection: true });
const dayOf = (s) => s.day.toISOString().slice(0, 10);
const shape = (s) => s.punches.map((p) => `${p.timestamp.toISOString().slice(5, 19)} ${p.type}`);

describe('ATT-DOUBLE-PRESS-02 OUT then IN within seconds, no shift starting', () => {
  it('closes Friday with the 04:30 check-out and leaves the Saturday off empty', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-27T17:39:51', 0), scan('2026-11-27T17:40:22', 0),
      scan('2026-11-28T04:30:31', 1), scan('2026-11-28T04:30:46', 0),
    ], LATE);
    expect(sessions.map(dayOf)).toEqual(['2026-11-27']);
    expect(shape(sessions[0])).toEqual(['11-27T17:39:51 IN', '11-28T04:30:31 OUT']);
    expect(sessions[0].corrections).toEqual([
      expect.objectContaining({ recordedAs: 'IN', resolvedTo: 'OUT', at: new Date('2026-11-28T04:30:46.000Z') }),
    ]);
  });

  it('keeps an IN right after an OUT when a rostered shift starts then', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-19T22:00:00', 0), scan('2026-11-20T10:00:00', 1), scan('2026-11-20T10:00:40', 0),
    ], { type: 'weekly', offDays: [], shifts: [{ from: '22:00', to: '10:00' }, { from: '10:00', to: '22:00' }] });
    expect(sessions.flatMap(shape)).toEqual(expect.arrayContaining(['11-20T10:00:00 OUT', '11-20T10:00:40 IN']));
  });

  it('keeps an IN a few minutes after an OUT', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-27T17:39:51', 0), scan('2026-11-28T04:30:31', 1), scan('2026-11-28T04:36:00', 0),
    ], LATE);
    expect(sessions.flatMap(shape)).toContain('11-28T04:36:00 IN');
  });

  it('leaves untrusted device keys to position, as before', () => {
    const untrusted = [scan('2026-11-27T17:39:51', 0), scan('2026-11-28T03:30:31', 1), scan('2026-11-28T03:30:46', 0)]
      .map((p) => ({ ...p, trustDirection: false }));
    expect(sessioniseByRoster(untrusted, LATE).flatMap((s) => s.punches)).toHaveLength(3);
  });

  it('keeps an IN the employee chose through self-service', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-27T17:39:51', 0), scan('2026-11-28T04:30:31', 1),
      { ...scan('2026-11-28T04:30:46', 0), directionVerified: true },
    ], LATE);
    expect(sessions.flatMap(shape)).toContain('11-28T04:30:46 IN');
  });
});
