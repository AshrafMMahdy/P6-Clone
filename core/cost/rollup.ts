// Activity cost rollups and earned value as P6 calculates it (Admin Preferences > Earned Value defaults):
// BAC = the baseline's budgeted total cost (the current budget when no baseline is assigned); planned value = BAC x
// the share of the baseline dates elapsed at the data date; earned value = BAC x performance % complete (the
// activity % complete); actual cost = actual total cost; ETC = remaining total cost; EAC = AC + ETC.
import { groupBy, rows, type Db, type Row } from '../db.ts';
import { parseP6Date } from '../dates.ts';
import { calendarResolver } from '../schedule/cpm.ts';
import type { WorkCalendar } from '../calendar/calendar.ts';

export interface CostLine { bac: number; budget: number; actual: number; remaining: number; eac: number; pv: number; ev: number; ac: number }

const n = (s: string | undefined) => Number(s || 0) || 0;

/** % complete per the activity's percent complete type (duration % for CP_Drtn, physical, or units). */
export function percentComplete(t: Row, asg: Row[]): number {
  if (t.act_end_date) return 1;
  if (!t.act_start_date) return 0;
  return reportedPercent(t, asg);
}

/** The same % as the file carries it, whether or not the activity has an actual start (percentComplete reads 0 without one): for finding progress recorded on an activity that never started. */
export function reportedPercent(t: Row, asg: Row[]): number {
  if (t.act_end_date) return 1;
  if (t.complete_pct_type === 'CP_Phys') return n(t.phys_complete_pct) / 100;
  if (t.complete_pct_type === 'CP_Units') {
    const bud = asg.reduce((a, x) => a + n(x.target_qty), 0);
    return bud ? asg.reduce((a, x) => a + n(x.act_reg_qty) + n(x.act_ot_qty), 0) / bud : 0;
  }
  const o = n(t.target_drtn_hr_cnt);
  return o ? Math.max(0, Math.min(1, (o - n(t.remain_drtn_hr_cnt)) / o)) : 0;
}

/** The id of the baseline a project names (`which`: project, bl1, bl2, bl3) when the file holds that baseline; '' when none is assigned, and when one is assigned but the file was exported
 *  without it (the project row keeps the pointer, the baseline's rows are not there): P6 then has no baseline to read, and neither has ScheduleCraft. */
export function assignedBaselineId(db: Db, proj: Row | undefined, which = 'project'): string {
  const id = !proj ? '' : which === 'project' ? proj.sum_base_proj_id : /^bl[123]$/.test(which) ? proj[`_${which}`] : '';
  return id && id !== proj!.proj_id && rows(db, 'PROJECT').some((p) => p.proj_id === id) ? id : '';
}
/** A baseline is assigned (`which`) and is not in the file. */
export function baselineNotInFile(db: Db, proj: Row | undefined, which = 'project'): boolean {
  const id = !proj ? '' : which === 'project' ? proj.sum_base_proj_id : /^bl[123]$/.test(which) ? proj[`_${which}`] : '';
  return !!id && id !== proj!.proj_id && !assignedBaselineId(db, proj, which);
}

/** Each project's baseline activities by `${projId}|${Activity ID}` (projects with a project baseline assigned and in the file). */
export function baselineActivities(db: Db, projIds: string[]): Map<string, Row> {
  const projects = new Map(rows(db, 'PROJECT').map((p) => [p.proj_id, p]));
  const bl = new Map<string, Row>();
  for (const pid of projIds) {
    const bid = assignedBaselineId(db, projects.get(pid));
    if (bid) for (const t of rows(db, 'TASK')) if (t.proj_id === bid) bl.set(`${pid}|${t.task_code}`, t);
  }
  return bl;
}

/** P6's Schedule % Complete (planned value / BAC): the share of the activity's baseline (else planned) dates elapsed at its project's data
 *  date, in working time on the activity's calendar, as P6 measures it (not elapsed clock time: a weekend before the data date earns nothing). */
export function plannedShare(t: Row, baseline: Row | undefined, dataDate: number, cal: WorkCalendar): number {
  const b = baseline ?? t;
  const ps = parseP6Date(b.target_start_date || b.early_start_date), pf = parseP6Date(b.target_end_date || b.early_end_date);
  if (ps == null || pf == null) return 0;
  if (dataDate >= pf) return 1;
  if (dataDate <= ps) return 0;
  const total = cal.workBetween(ps, pf);
  // (a span with no working time in it: all of it at its start, as the S-curves spread it)
  return total > 0 ? cal.workBetween(ps, dataDate) / total : 1;
}
/** Each activity's calendar, as the schedule reads it (its own, else its project's). */
export function activityCalendars(db: Db): (t: Row) => WorkCalendar {
  const cals = calendarResolver(db, []);
  const projCal = new Map(rows(db, 'PROJECT').map((p) => [p.proj_id, p.clndr_id]));
  return (t) => cals.get(t.clndr_id) ?? cals.fallback(projCal.get(t.proj_id));
}

/** Cost line per activity. Planned value uses the baseline activity's dates when one is assigned, else planned dates. */
export function activityCosts(db: Db, projIds: string[]): Map<string, CostLine> {
  const asgBy = groupBy(rows(db, 'TASKRSRC'), 'task_id');
  const expBy = groupBy(rows(db, 'PROJCOST'), 'task_id');
  const projects = new Map(rows(db, 'PROJECT').map((p) => [p.proj_id, p]));
  const costOf = (taskId: string) => (asgBy.get(taskId) ?? []).reduce((s, x) => s + n(x.target_cost), 0) + (expBy.get(taskId) ?? []).reduce((s, x) => s + n(x.target_cost), 0);
  const bl = baselineActivities(db, projIds);
  const hasBaseline = new Map(projIds.map((pid) => [pid, !!assignedBaselineId(db, projects.get(pid))]));
  const calOf = activityCalendars(db);
  const out = new Map<string, CostLine>();
  for (const t of rows(db, 'TASK')) {
    if (!projIds.includes(t.proj_id)) continue;
    const a = asgBy.get(t.task_id) ?? [], e = expBy.get(t.task_id) ?? [];
    const budget = a.reduce((s, x) => s + n(x.target_cost), 0) + e.reduce((s, x) => s + n(x.target_cost), 0);
    const blt = bl.get(`${t.proj_id}|${t.task_code}`);
    const hasBl = hasBaseline.get(t.proj_id)!;
    const bac = hasBl ? (blt ? costOf(blt.task_id) : 0) : budget; // an activity added after the baseline has no baseline budget
    const actual = a.reduce((s, x) => s + n(x.act_reg_cost) + n(x.act_ot_cost), 0) + e.reduce((s, x) => s + n(x.act_cost), 0);
    const remaining = a.reduce((s, x) => s + n(x.remain_cost), 0) + e.reduce((s, x) => s + n(x.remain_cost), 0);
    const frac = plannedShare(t, blt, parseP6Date(projects.get(t.proj_id)?.last_recalc_date) ?? 0, calOf(t));
    const ev = bac * percentComplete(t, a);
    out.set(t.task_id, { bac, budget, actual, remaining, eac: actual + remaining, pv: bac * frac, ev, ac: actual });
  }
  return out;
}

export function sumLines(lines: Iterable<CostLine>): CostLine {
  const s: CostLine = { bac: 0, budget: 0, actual: 0, remaining: 0, eac: 0, pv: 0, ev: 0, ac: 0 };
  for (const l of lines) for (const k of Object.keys(s) as (keyof CostLine)[]) s[k] += l[k];
  return s;
}

export const spi = (l: CostLine) => (l.pv ? l.ev / l.pv : 0);
export const cpi = (l: CostLine) => (l.ac ? l.ev / l.ac : 0);

/** The earned value figures P6 shows for a cost line (activity, WBS or project). */
export function earnedValue(l: CostLine) {
  return {
    bac: l.bac, pv: l.pv, ev: l.ev, ac: l.ac, sv: l.ev - l.pv, cv: l.ev - l.ac, spi: spi(l), cpi: cpi(l), etc: l.remaining, eac: l.eac, vac: l.bac - l.eac,
    schedulePct: l.bac ? (l.pv / l.bac) * 100 : 0, performancePct: l.bac ? (l.ev / l.bac) * 100 : 0,
    tcpi: l.bac - l.ac ? (l.bac - l.ev) / (l.bac - l.ac) : 0,
  };
}
export type EarnedValue = ReturnType<typeof earnedValue>;
