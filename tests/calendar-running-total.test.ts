// The calendar's working time read from a running total (item 29.7: a leveled schedule's float spans years, and counting it day by day was
// most of a leveling's time) gives the same minutes as counting day by day: checked here against the day-by-day count written out in this
// file, on calendars with split shifts, a six-day week, a 24-hour week, holidays and long shutdowns, over spans from minutes to 30 years.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkCalendar } from '../core/calendar/calendar.ts';
import { MIN_PER_DAY } from '../core/dates.ts';
import type { CalendarDef, Shift } from '../core/calendar/clndr-data.ts';

const OLE = 25569;
const shifts = (...p: [number, number][]): Shift[] => p.map(([s, e]) => ({ start: s * 60, end: e * 60 }));
const day8 = shifts([8, 12], [13, 17]);
function cal(week: Shift[][], off: number[] = [], extra: [number, Shift[]][] = []): WorkCalendar {
  const ex = new Map<number, Shift[]>(); for (const d of off) ex.set(d + OLE, []); for (const [d, s] of extra) ex.set(d + OLE, s);
  return new WorkCalendar({ week, exceptions: ex } as CalendarDef);
}
const d2026 = Math.floor(Date.UTC(2026, 0, 1) / 86400000);
const CALS: [string, WorkCalendar][] = [
  ['5-day 8 h, split shift', cal([[], day8, day8, day8, day8, day8, []])],
  ['6-day with holidays and a 3-month shutdown', cal([[], day8, day8, day8, day8, day8, shifts([8, 13])], [d2026 + 3, d2026 + 40, d2026 + 41, ...Array.from({ length: 92 }, (_, i) => d2026 + 400 + i)], [[d2026 + 10, shifts([18, 22])]])],
  ['24 hours, 7 days', WorkCalendar.continuous()],
  ['night shift 22-24 and 0-6', cal(Array.from({ length: 7 }, () => shifts([0, 6], [22, 24])))],
];

// the day-by-day count, as the calendar counted before (the reference)
function refBetween(c: WorkCalendar, a: number, b: number): number {
  if (b < a) return -refBetween(c, b, a);
  let total = 0;
  for (let day = Math.floor(a / MIN_PER_DAY); day <= Math.floor(b / MIN_PER_DAY); day++) for (const x of c.shiftsOn(day)) { const s = Math.max(day * MIN_PER_DAY + x.start, a), e = Math.min(day * MIN_PER_DAY + x.end, b); if (e > s) total += e - s; }
  return total;
}
function refAdd(c: WorkCalendar, t: number, minutes: number): number {
  let cur = c.nextWorkStart(t), left = minutes;
  for (;;) { const day = Math.floor(cur / MIN_PER_DAY), m = cur - day * MIN_PER_DAY; const sh = c.shiftsOn(day).find((x) => m >= x.start && m < x.end)!; const avail = sh.end - m; if (left <= avail) return cur + left; left -= avail; cur = c.nextWorkStart(day * MIN_PER_DAY + sh.end); }
}
function refSub(c: WorkCalendar, t: number, minutes: number): number {
  let cur = c.prevWorkEnd(t), left = minutes;
  for (;;) { let day = Math.floor(cur / MIN_PER_DAY), m = cur - day * MIN_PER_DAY; if (m === 0) { day--; m = MIN_PER_DAY; } const sh = c.shiftsOn(day).find((x) => m > x.start && m <= x.end)!; const avail = m - sh.start; if (left <= avail) return day * MIN_PER_DAY + m - left; left -= avail; cur = c.prevWorkEnd(day * MIN_PER_DAY + sh.start); }
}
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
const span = () => [30, 600, 3 * MIN_PER_DAY, 90 * MIN_PER_DAY, 4 * 365 * MIN_PER_DAY, 30 * 365 * MIN_PER_DAY][Math.floor(rnd() * 6)] * rnd();

test('workBetween, addWork and subWork give exactly the day-by-day minutes and dates, from minutes to 30 years, both ways', () => {
  for (const [name, c0] of CALS) {
    for (let i = 0; i < 600; i++) {
      // a fresh calendar now and then: the running total is made, then reached beyond on both sides
      const c = i % 50 === 0 ? new WorkCalendar(c0.def) : c0;
      const a = Math.round((d2026 - 365 + rnd() * 3 * 365) * MIN_PER_DAY + rnd() * MIN_PER_DAY), b = Math.round(a + (rnd() < 0.5 ? -1 : 1) * span());
      assert.equal(c.workBetween(a, b), refBetween(c, a, b), `${name}: workBetween(${a}, ${b})`);
      const w = Math.max(1, Math.round(rnd() < 0.3 ? rnd() * 600 : rnd() * 3 * 365 * 8 * 60));
      assert.equal(c.addWork(a, w), refAdd(c, a, w), `${name}: addWork(${a}, ${w})`);
      assert.equal(c.subWork(a, w), refSub(c, a, w), `${name}: subWork(${a}, ${w})`);
    }
  }
});

test('a period used up exactly lands at its end going forward, at its start going back (as before)', () => {
  const c = CALS[0][1], mon = (d2026 + 4) * MIN_PER_DAY; // 2026-01-05, a Monday
  assert.equal(c.addWork(mon + 8 * 60, 4 * 60), mon + 12 * 60);
  assert.equal(c.subWork(mon + 17 * 60, 4 * 60), mon + 13 * 60);
  assert.equal(c.addWork(mon + 8 * 60, 5 * 8 * 60), mon + 4 * MIN_PER_DAY + 17 * 60, 'a week of work ends on Friday at 17:00');
});
