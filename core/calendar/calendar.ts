import { MIN_PER_DAY } from '../dates.ts';
import type { CalendarDef, Shift } from './clndr-data.ts';

const OLE_OFFSET = 25569; // OLE serial of day index 0 (1970-01-01)
// AGREED LIMIT (owner, 2026-11-28): 20 years — a calendar with no work time within 20 years stops the calculation, said ("Refused: …") — why: item 26 rule 6, "Necessary limits - agreed" — necessary because the search for work time must end; 20 years arbitrary by agreement.
const HORIZON_DAYS = 366 * 20;

export class CalendarHorizonError extends Error {}

/** Work-time arithmetic on a P6 calendar. Times are minutes (see core/dates.ts). */
export class WorkCalendar {
  readonly def: CalendarDef;

  constructor(def: CalendarDef) {
    this.def = def;
  }

  static continuous(): WorkCalendar {
    const all = [{ start: 0, end: MIN_PER_DAY }];
    return new WorkCalendar({ week: [all, all, all, all, all, all, all], exceptions: new Map() });
  }

  /** Shifts on a day index (days since 1970-01-01). Not cached: a cache is one more map lookup than it saves, and
   *  float spans of years over many calendars filled it with millions of days. */
  shiftsOn(day: number): Shift[] {
    return this.def.exceptions.get(day + OLE_OFFSET) ?? this.def.week[(((day + 4) % 7) + 7) % 7];
  }

  isWorkTime(t: number): boolean {
    const day = Math.floor(t / MIN_PER_DAY), m = t - day * MIN_PER_DAY;
    return this.shiftsOn(day).some((x) => m >= x.start && m < x.end);
  }

  /** t if it is inside work time, else the start of the next work period. */
  nextWorkStart(t: number): number {
    let day = Math.floor(t / MIN_PER_DAY);
    let m = t - day * MIN_PER_DAY;
    for (let n = 0; n < HORIZON_DAYS; n++, day++, m = 0) {
      for (const x of this.shiftsOn(day)) {
        if (m < x.end) return day * MIN_PER_DAY + Math.max(m, x.start);
      }
    }
    throw new CalendarHorizonError('no work time within 20 years');
  }

  /** t if it is inside work time (or at a period end), else the end of the previous work period. */
  prevWorkEnd(t: number): number {
    let day = Math.floor(t / MIN_PER_DAY);
    let m = t - day * MIN_PER_DAY;
    if (m === 0) { day--; m = MIN_PER_DAY; }
    for (let n = 0; n < HORIZON_DAYS; n++, day--, m = MIN_PER_DAY) {
      const ss = this.shiftsOn(day);
      for (let i = ss.length - 1; i >= 0; i--) {
        if (m > ss[i].start) return day * MIN_PER_DAY + Math.min(m, ss[i].end);
      }
    }
    throw new CalendarHorizonError('no work time within 20 years');
  }

  /** Add work minutes. Lands at the end of a period rather than the start of the next. */
  addWork(t: number, minutes: number): number {
    if (minutes < 0) return this.subWork(t, -minutes);
    if (minutes === 0) return t;
    let cur = this.nextWorkStart(t);
    let left = minutes;
    // the whole days after cur's day that the work fills are taken from the running total (item 29.7): the walk below starts on the day it ends in
    const day0 = Math.floor(cur / MIN_PER_DAY), rest = this.workIn(day0, cur, (day0 + 1) * MIN_PER_DAY);
    if (left > rest) {
      const d = this.dayReaching(day0 + 1, left - rest, 1);
      if (d != null && d > day0 + 1) { left -= rest + this.daysWork(day0 + 1, d); cur = this.nextWorkStart(d * MIN_PER_DAY); }
    }
    for (let n = 0; n < HORIZON_DAYS * 4; n++) {
      const day = Math.floor(cur / MIN_PER_DAY), m = cur - day * MIN_PER_DAY;
      const sh = this.shiftsOn(day).find((x) => m >= x.start && m < x.end)!;
      const avail = sh.end - m;
      if (left <= avail) return cur + left;
      left -= avail;
      cur = this.nextWorkStart(day * MIN_PER_DAY + sh.end);
    }
    throw new CalendarHorizonError('duration exceeds calendar horizon');
  }

  /** Subtract work minutes. Lands at the start of a period rather than the end of the previous. */
  subWork(t: number, minutes: number): number {
    if (minutes < 0) return this.addWork(t, -minutes);
    if (minutes === 0) return t;
    let cur = this.prevWorkEnd(t);
    let left = minutes;
    // the whole days before cur's day that the work fills, from the running total (item 29.7); the walk below starts on the day it ends in
    let dayC = Math.floor(cur / MIN_PER_DAY);
    if (cur - dayC * MIN_PER_DAY === 0) dayC--;
    const before = this.workIn(dayC, dayC * MIN_PER_DAY, cur);
    if (left > before) {
      const d = this.dayReaching(dayC - 1, left - before, -1);
      if (d != null && d < dayC - 1) { left -= before + this.daysWork(d + 1, dayC); cur = this.prevWorkEnd((d + 1) * MIN_PER_DAY); }
    }
    for (let n = 0; n < HORIZON_DAYS * 4; n++) {
      let day = Math.floor(cur / MIN_PER_DAY), m = cur - day * MIN_PER_DAY;
      if (m === 0) { day--; m = MIN_PER_DAY; }
      const sh = this.shiftsOn(day).find((x) => m > x.start && m <= x.end)!;
      const avail = m - sh.start;
      if (left <= avail) return day * MIN_PER_DAY + m - left;
      left -= avail;
      cur = this.prevWorkEnd(day * MIN_PER_DAY + sh.start);
    }
    throw new CalendarHorizonError('duration exceeds calendar horizon');
  }

  /** Work minutes in [a, b); negative when b < a. The whole days between a's day and b's are read from a running total (item 29.7: the
   *  float of a leveled schedule spans years, and counting it day by day was most of a leveling's time); the same minutes, exactly. */
  workBetween(a: number, b: number): number {
    if (b < a) return -this.workBetween(b, a);
    const first = Math.floor(a / MIN_PER_DAY), last = Math.floor(b / MIN_PER_DAY);
    if (first === last) return this.workIn(first, a, b);
    return this.workIn(first, a, (first + 1) * MIN_PER_DAY) + this.daysWork(first + 1, last) + this.workIn(last, last * MIN_PER_DAY, b);
  }

  /** Work minutes of one day inside [a, b). */
  private workIn(day: number, a: number, b: number): number {
    const d0 = day * MIN_PER_DAY;
    let total = 0;
    for (const x of this.shiftsOn(day)) {
      const s = Math.max(d0 + x.start, a), e = Math.min(d0 + x.end, b);
      if (e > s) total += e - s;
    }
    return total;
  }

  // the running total of work minutes by day: total[i] = the work in days [from, from + i); made for the days asked, and remade over twice
  // the span when a day outside it is asked (so a calculation that reaches further each time remakes it a few times, not once per day)
  private totalFrom = 0;
  private total: Float64Array | null = null;
  /** Going from day `from` one way (+1 later, -1 earlier), the day on which `minutes` of work are used up: its whole days before it hold less
   *  than `minutes`, with it at least `minutes`. Null when the calendar has no such day within the 20-year horizon (the walk then says so). */
  private dayReaching(from: number, minutes: number, way: 1 | -1): number | null {
    let span = 64; // (where the search starts: it doubles until the work is reached; any start gives the same day)
    for (;;) {
      const far = from + way * span;
      if (Math.abs(far - from) > HORIZON_DAYS * 4) return null;
      const lo = way > 0 ? from : far, hi = way > 0 ? far + 1 : from + 1;
      if (this.daysWork(lo, hi) >= minutes) {
        // the first day (from `from`) where the work counted from `from` reaches `minutes`
        let a = 0, b = span;
        while (a < b) { const m = (a + b) >> 1, d = from + way * m; if ((way > 0 ? this.daysWork(from, d + 1) : this.daysWork(d, from + 1)) >= minutes) b = m; else a = m + 1; }
        return from + way * a;
      }
      span *= 2;
    }
  }

  /** Work minutes in the whole days [d0, d1). */
  private daysWork(d0: number, d1: number): number {
    if (d1 <= d0) return 0;
    const t = this.total, end = this.totalFrom + (t ? t.length - 1 : 0);
    if (!t || d0 < this.totalFrom || d1 > end) {
      const span = t ? end - this.totalFrom : 0, lo = Math.min(d0, t ? this.totalFrom - span : d0), hi = Math.max(d1, t ? end + span : d1);
      const made = new Float64Array(hi - lo + 1);
      for (let i = 1; i < made.length; i++) { let w = 0; for (const x of this.shiftsOn(lo + i - 1)) w += x.end - x.start; made[i] = made[i - 1] + w; }
      this.total = made; this.totalFrom = lo;
    }
    return this.total![d1 - this.totalFrom] - this.total![d0 - this.totalFrom];
  }

  /** Work hours on a typical day (max over the week), used for day conversions. */
  hoursPerDay(): number {
    return Math.max(0, ...this.def.week.map((ss) => ss.reduce((a, x) => a + x.end - x.start, 0))) / 60 || 8;
  }
}
