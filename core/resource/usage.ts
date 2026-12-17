// Resource usage: time-phased actual/remaining units and availability per resource (Resource Usage Profile/Spreadsheet).
import { indexBy, rows, type Db, type Row } from '../db.ts';
import { MIN_PER_DAY, formatP6Date, parseP6Date } from '../dates.ts';
import { DataError } from '../notes.ts';
import { calendarResolver } from '../schedule/cpm.ts';
import type { WorkCalendar } from '../calendar/calendar.ts';
import { curveOf, shareBetween, type Curve } from './curve.ts';

export type UsageBucket = 'day' | 'week' | 'month';

export interface UsageRow { rsrcId: string; actual: number[]; remaining: number[]; capacity: number[] }
export interface UsageResult { buckets: number[]; rows: UsageRow[] }

/** Start of the bucket containing t (weeks start Monday, months are calendar months). */
export function bucketStart(t: number, bucket: UsageBucket): number {
  const day = Math.floor(t / MIN_PER_DAY);
  if (bucket === 'day') return day * MIN_PER_DAY;
  if (bucket === 'week') {
    const dow = (day + 4) % 7; // 0 = Sunday
    return (day - ((dow + 6) % 7)) * MIN_PER_DAY;
  }
  const d = new Date(day * MIN_PER_DAY * 60000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 60000;
}

/** Start of the bucket after the one starting at t. */
export function nextBucket(t: number, bucket: UsageBucket): number {
  if (bucket === 'day') return t + MIN_PER_DAY;
  if (bucket === 'week') return t + 7 * MIN_PER_DAY;
  const d = new Date(t * 60000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 60000;
}

const num = (s: string | undefined) => Number(s || 0) || 0;

/**
 * Spread assignment units (hours) of the given projects into time buckets.
 * Remaining units go linearly over the work time of the activity calendar between remaining start and finish;
 * actual units between actual start and actual finish (or the data date while in progress).
 * Capacity = max units/hour x work hours of the resource calendar in the bucket (0 for material resources).
 */
// AGREED LIMIT (owner, 2026-11-28): 20,000 periods — a resource usage spread (run_report "Resource Usage by Month", the desktop's usage profile by day; 55
// years of days) — refused in words naming the dates, never cut — why: item 26 rule 5 (classified in item 76) — necessary because every period is a slot
// of every resource's rows, and one date centuries out (a mistyped year) would make the spread take memory without end.
export const USAGE_PERIODS = 20000;
/** A chart over more periods than its bound: the refusal, naming the dates and the bound (never a chart cut at the bound). `instead`: the caller's way to a shorter span. */
/** Where each end of a span came from: an activity's date (its Activity ID) or the call's own from / to (null). */
export interface SpanEnds { from: string | null; to: string | null }
export function tooManyPeriods(from: number, to: number, bucket: UsageBucket, bound: number, instead: string, ends?: SpanEnds): DataError {
  const day = (t: number) => formatP6Date(t).slice(0, 10);
  // (item 76, review: the hint said "that activity" without naming it, and blamed an activity when the call's own from / to made the span)
  const whose = (code: string | null | undefined, t: number, side: string) => (code === null ? `the ${side} you passed (${day(t)})` : code ? `activity ${code}'s (${day(t)})` : day(t));
  const named = ends ? `The earliest date is ${whose(ends.from, from, 'from')}, the latest ${whose(ends.to, to, 'to')}. ` : '';
  const yours = ends && ends.from === null && ends.to === null;
  const fix = yours ? 'pass a from and to closer together' : `a date that far out is most likely a mistyped year: correct that activity's date (edit)${instead ? `, or ${instead}` : ''}`;
  return new DataError('dates_out_of_range', `The dates run from ${day(from)} to ${day(to)}: more than ${bound.toLocaleString('en-US')} ${bucket}s to chart.`, `${named}${fix[0].toUpperCase()}${fix.slice(1)}.`);
}
export function spreadUsage(db: Db, projIds: string[], opts: { start: number; end: number; bucket: UsageBucket; rsrcId?: string; ends?: SpanEnds }): UsageResult {
  const buckets: number[] = [];
  if (Number.isFinite(opts.start) && Number.isFinite(opts.end) && opts.end > opts.start) {
    for (let t = bucketStart(opts.start, opts.bucket); t < opts.end; t = nextBucket(t, opts.bucket)) {
      if (buckets.length >= USAGE_PERIODS) throw tooManyPeriods(opts.start, opts.end, opts.bucket, USAGE_PERIODS, '', opts.ends);
      buckets.push(t);
    }
  }
  const ends = buckets.map((b) => nextBucket(b, opts.bucket));
  const n = buckets.length;

  const cals = calendarResolver(db, []);
  const projects = indexBy(rows(db, 'PROJECT'), 'proj_id');
  const tasks = indexBy(rows(db, 'TASK'), 'task_id');
  const rsrcs = indexBy(rows(db, 'RSRC'), 'rsrc_id');
  const projSet = new Set(projIds);
  const out = new Map<string, UsageRow>();
  const rowFor = (id: string): UsageRow => {
    let r = out.get(id);
    if (!r) out.set(id, (r = { rsrcId: id, actual: new Array<number>(n).fill(0), remaining: new Array<number>(n).fill(0), capacity: new Array<number>(n).fill(0) }));
    return r;
  };
  if (opts.rsrcId) rowFor(opts.rsrcId);

  // first bucket whose end is after t
  const firstBucket = (t: number) => {
    let lo = 0, hi = n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ends[m] <= t) lo = m + 1; else hi = m; }
    return lo;
  };
  const curves = new Map(rows(db, 'RSRCCURVDATA').map((c) => [c.curv_id, curveOf(c)]));
  // Spread qty over the work time [a, b]: linearly, or along a P6 resource curve when one is given.
  const spread = (into: number[], qty: number, a: number, b: number, cal: WorkCalendar, curve: Curve | null = null) => {
    if (!(qty > 0) || !n) return;
    const total = b > a ? cal.workBetween(a, b) : 0;
    if (total <= 0) {
      const i = firstBucket(a);
      if (i < n && a >= buckets[0]) into[i] += qty;
      return;
    }
    let done = 0; // work minutes from a to the start of the current bucket
    for (let i = firstBucket(a); i < n && buckets[i] < b; i++) {
      const w = cal.workBetween(Math.max(a, buckets[i]), Math.min(b, ends[i]));
      if (w > 0 || (curve && buckets[i] <= a)) into[i] += qty * shareBetween(curve, done === 0 && buckets[i] <= a ? 0 : done / total, (done + w) / total);
      done += w;
    }
  };

  for (const a of rows(db, 'TASKRSRC')) {
    if (!projSet.has(a.proj_id) && !projSet.has(tasks.get(a.task_id)?.proj_id ?? '')) continue;
    if (opts.rsrcId && a.rsrc_id !== opts.rsrcId) continue;
    if (!a.rsrc_id) continue;
    const t: Row | undefined = tasks.get(a.task_id);
    const proj = projects.get(a.proj_id || t?.proj_id || '');
    const cal = (t && cals.get(t.clndr_id)) || cals.fallback(proj?.clndr_id);
    const r = rowFor(a.rsrc_id);

    const act = num(a.act_reg_qty) + num(a.act_ot_qty);
    if (act > 0) {
      const as = parseP6Date(a.act_start_date || t?.act_start_date);
      const finished = a.act_end_date || t?.act_end_date;
      let ae = parseP6Date(finished) ?? parseP6Date(proj?.last_recalc_date);
      if (as != null) {
        if (ae == null || ae < as) ae = as;
        spread(r.actual, act, as, ae, cal);
      }
    }
    const rem = num(a.remain_qty);
    if (rem > 0) {
      const rs = parseP6Date(a.restart_date || t?.restart_date || t?.early_start_date);
      let re = parseP6Date(a.reend_date || t?.reend_date || t?.early_end_date);
      if (rs != null) {
        if (re == null || re < rs) re = rs;
        spread(r.remaining, rem, rs, re, cal, a.curv_id ? curves.get(a.curv_id) ?? null : null);
      }
    }
  }

  // capacity
  const rates = new Map<string, Row[]>();
  for (const rr of rows(db, 'RSRCRATE')) {
    let l = rates.get(rr.rsrc_id);
    if (!l) rates.set(rr.rsrc_id, (l = []));
    l.push(rr);
  }
  for (const l of rates.values()) l.sort((x, y) => (x.start_date || '').localeCompare(y.start_date || ''));
  for (const r of out.values()) {
    const rsrc = rsrcs.get(r.rsrcId);
    if (rsrc?.rsrc_type === 'RT_Mat') continue;
    const cal = cals.get(rsrc?.clndr_id) ?? cals.fallback();
    const rl = (rates.get(r.rsrcId) ?? []).map((x) => ({ at: parseP6Date(x.start_date) ?? -Infinity, max: x.max_qty_per_hr }));
    for (let i = 0; i < n; i++) {
      let maxStr: string | undefined;
      for (const x of rl) if (x.at <= buckets[i] && x.max !== '' && x.max != null) maxStr = x.max;
      maxStr ??= rl.find((x) => x.max !== '' && x.max != null)?.max;
      const perHr = maxStr != null ? Number(maxStr) : rsrc?.max_qty_per_hr ? Number(rsrc.max_qty_per_hr) : 1;
      r.capacity[i] = ((Number.isFinite(perHr) ? perHr : 1) * cal.workBetween(buckets[i], ends[i])) / 60;
    }
  }

  const name = (id: string) => rsrcs.get(id)?.rsrc_short_name ?? id;
  return { buckets, rows: [...out.values()].sort((x, y) => name(x.rsrcId).localeCompare(name(y.rsrcId), undefined, { numeric: true })) };
}

/** The resources that have a limit set (Max Units/Time above 0, on the resource or on a price row of it): the ONE predicate for "has no limit". A resource with no limit set is not judged for over-allocation by
 *  resource_histogram and level_resources alike. The limit of each, in units per hour (the latest price row that has one wins over the resource's own). */
export function resourceLimits(db: Db): Map<string, number> {
  const cap = new Map<string, number>();
  const rates = new Map<string, Row[]>();
  for (const rr of rows(db, 'RSRCRATE')) if (rr.max_qty_per_hr !== '' && rr.max_qty_per_hr != null) { let l = rates.get(rr.rsrc_id); if (!l) rates.set(rr.rsrc_id, (l = [])); l.push(rr); }
  for (const r of rows(db, 'RSRC')) {
    if (r.rsrc_type === 'RT_Mat') continue; // a material has no capacity (the usage profile skips it; level_resources never levels it)
    // the price rows that state a Max Units/Time decide (as the usage profile reads them: even a 0 there is "no limit"); else the resource's own
    const own = rates.get(r.rsrc_id);
    const vals = own ? own.map((x) => Number(x.max_qty_per_hr)).filter((v) => Number.isFinite(v)) : [Number(r.max_qty_per_hr)];
    const best = [...vals].reverse().find((v) => v > 0);
    if (best != null) cap.set(r.rsrc_id, best);
  }
  return cap;
}

/** Of the given resources (internal ids), the ones that are not judged for over-allocation, each with its reason: a Material resource (a quantity, not a crew), and a Labor / Nonlabor resource whose Max Units/Time is 0 or blank.
 *  The ONE predicate for the two tools (resource_histogram, level_resources); the lists are Resource IDs, sorted. */
export function notJudged(db: Db, ids: Iterable<string>): { material: string[]; noLimit: string[] } {
  const limits = resourceLimits(db), R = indexBy(rows(db, 'RSRC'), 'rsrc_id');
  const material: string[] = [], noLimit: string[] = [];
  for (const id of new Set(ids)) {
    const name = R.get(id)?.rsrc_short_name ?? id;
    if (R.get(id)?.rsrc_type === 'RT_Mat') material.push(name); else if (!limits.has(id)) noLimit.push(name);
  }
  return { material: material.sort(), noLimit: noLimit.sort() };
}

/** The limit of a resource (Max Units/Time, units per hour) in force at a time, read as the usage profile (spreadUsage) reads it: the price row in force then
 *  that states one (the first such row before any is in force), else the resource's own limit. `changes`: the dated limits of a resource, in date order. Only resources that have a limit (resourceLimits) are judged. */
export function limitsOverTime(db: Db, cap: Map<string, number> = resourceLimits(db)): ((rsrcId: string, t: number) => number) & { changes: (rsrcId: string) => { at: number; perHour: number }[] } {
  const dated = new Map<string, { at: number; perHour: number }[]>();
  for (const rr of rows(db, 'RSRCRATE')) {
    // (the rows that state a limit, as the usage profile reads them: a row that states 0 from a date is no capacity from that date)
    const v = Number(rr.max_qty_per_hr);
    if (rr.max_qty_per_hr === '' || rr.max_qty_per_hr == null || !Number.isFinite(v)) continue;
    let l = dated.get(rr.rsrc_id);
    if (!l) dated.set(rr.rsrc_id, (l = []));
    l.push({ at: parseP6Date(rr.start_date) ?? -Infinity, perHour: v });
  }
  for (const l of dated.values()) l.sort((x, y) => x.at - y.at);
  const at = (rsrcId: string, t: number): number => {
    const l = dated.get(rsrcId);
    if (!l) return cap.get(rsrcId) ?? 0;
    let v = l[0].perHour;
    for (const x of l) if (x.at <= t) v = x.perHour;
    return v;
  };
  return Object.assign(at, { changes: (rsrcId: string) => dated.get(rsrcId) ?? [] });
}
