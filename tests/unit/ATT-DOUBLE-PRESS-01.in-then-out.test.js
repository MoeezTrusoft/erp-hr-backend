// ATT-DOUBLE-PRESS-01 — a check-in pressed seconds before a check-out is ONE check-out.
//
// An employee (15:00-00:00, Sat/Sun off) worked Fri 20 Nov from 17:12 and
// left Sat 21 Nov at 11:57, pressing IN (11:57:37) then OUT (11:57:49). The stray IN
// opened a Saturday shift, the OUT closed it 12 seconds later: Friday stayed
// MISSING_CHECKOUT and his day off was paid as a 0-hour PRESENT. Same on PECHS for
// two more employees (1 Oct; 23 Nov and 2 Dec).
import { describe, it, expect } from '@jest/globals';
import { sessioniseByRoster } from '../../src/lib/attendanceReplay.js';

const EVENING = { type: 'weekly', offDays: [6, 7], shift: { from: '15:00', to: '00:00' } };
const NIGHT = { type: 'weekly', offDays: [], shift: { from: '22:00', to: '10:00' } };
const scan = (iso, status, sn = 'TTQ') => ({ punchedAt: new Date(`${iso}.000Z`), status, sn, trustDirection: true });
const dayOf = (s) => s.day.toISOString().slice(0, 10);
const shape = (s) => s.punches.map((p) => `${p.timestamp.toISOString().slice(5, 19)} ${p.type}`);

describe('ATT-DOUBLE-PRESS-01 IN then OUT within seconds', () => {
  it('closes the Friday shift with the 11:57 check-out and leaves Saturday empty', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-20T17:12:56', 0), scan('2026-11-21T11:57:37', 0), scan('2026-11-21T11:57:49', 1),
    ], EVENING);
    expect(sessions.map(dayOf)).toEqual(['2026-11-20']);
    expect(shape(sessions[0])).toEqual(['11-20T17:12:56 IN', '11-21T11:57:49 OUT']);
    expect(sessions[0].corrections).toEqual([expect.objectContaining({ recordedAs: 'IN', resolvedTo: 'OUT' })]);
  });

  it('folds IN, OUT, OUT taps into the night shift\'s one check-out', () => {
    const sessions = sessioniseByRoster([
      scan('2026-09-30T22:03:10', 0), scan('2026-09-30T22:03:17', 0),
      scan('2026-10-01T10:10:18', 0), scan('2026-10-01T10:10:28', 1), scan('2026-10-01T10:10:36', 1),
    ], NIGHT);
    expect(sessions.map(dayOf)).toEqual(['2026-09-30']);
    expect(shape(sessions[0])).toEqual(['09-30T22:03:10 IN', '10-01T10:10:28 OUT']);
  });

  it('keeps an IN and OUT that are minutes apart', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-20T15:00:00', 0), scan('2026-11-20T15:06:00', 0), scan('2026-11-20T15:10:00', 1),
    ], EVENING);
    expect(shape(sessions[0])).toEqual(['11-20T15:00:00 IN', '11-20T15:06:00 IN', '11-20T15:10:00 OUT']);
  });

  it('keeps OUT then IN (a back-to-back shift hand-over)', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-19T22:00:00', 0), scan('2026-11-20T10:00:00', 1), scan('2026-11-20T10:00:40', 0),
    ], { type: 'weekly', offDays: [], shifts: [{ from: '22:00', to: '10:00' }, { from: '10:00', to: '22:00' }] });
    const all = sessions.flatMap(shape);
    expect(all).toEqual(expect.arrayContaining(['11-20T10:00:00 OUT', '11-20T10:00:40 IN']));
  });

  it('does not fold presses on different devices', () => {
    const sessions = sessioniseByRoster([
      scan('2026-11-20T17:12:56', 0), scan('2026-11-21T11:57:37', 0, 'OTHER'), scan('2026-11-21T11:57:49', 1),
    ], EVENING);
    expect(sessions.flatMap(shape)).toContain('11-21T11:57:37 IN');
  });

  it('leaves untrusted device keys to position, as before', () => {
    const untrusted = [scan('2026-11-20T17:12:56', 0), scan('2026-11-20T23:57:37', 0), scan('2026-11-20T23:57:49', 1)]
      .map((p) => ({ ...p, trustDirection: false }));
    const sessions = sessioniseByRoster(untrusted, EVENING);
    expect(sessions.flatMap((s) => s.punches)).toHaveLength(3);
  });
});
