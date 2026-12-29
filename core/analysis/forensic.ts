// The figures the Bellator Schedule Intelligence analyses stand on, worked out on ScheduleCraft's own tables (the analyses are ScheduleCraft's own,
// like DCMA): per-activity variance with the slip classes, the reference pairs it is measured against, logic loops, the BEI and a series of
// updates (the float, logic, progress and grade figures no tool read went to removed/core/analysis/forensicFigures.ts, item 30). Each is ported from the function named in its comment (our TypeScript copy of the benchmark,
// "Bellatorsi API/src/..."), reading the real thing: P6's stored total float and critical flag (no second CPM), working days on each
// activity's calendar, the project's baselines, actual dates and data date. Every number carried over from the source says where it is
// (file:line); none is a choice of ScheduleCraft. Where the source falls back to an invented value (no data date -> the earliest start,
// a ratio of 1 for an empty population, a divisor of 1 for no activities) the helper answers `not_assessed` with the reason instead.
import { rows, type Db, type Row } from '../db.ts';
import { loopNote, noDataDateNotAssessed, projectsText } from '../notes.ts';
import { formatP6Date, parseP6Date } from '../dates.ts';
import { findLoops } from '../xer/validate.ts';
import { baselineOf, noBaselineReason, baselineFinish, forecastFinish, isDone, isLoe, isMilestone, isWbs, type Offender, type Scope } from './common.ts';
import { matchActivities, type Update } from './delay.ts';
import { logicRelationships } from '../progress/snapshots.ts';

/** What a figure answers: its numbers, or that it could not be worked out and why (the reason, in a few words, with no full stop: the notes say "<part> not assessed: <reason>."). */
export type Assessed<T> = ({ result: 'assessed' } & T) | { result: 'not_assessed'; note: string };
const notAssessed = (note: string): { result: 'not_assessed'; note: string } => ({ result: 'not_assessed', note });
const r3 = (v: number) => Math.round(v * 1000) / 1000;

// ---------------------------------------------------------------------------------------------------------------------------------
// Per-activity variance and the slip classes (source core/variance.ts)

export type SlipClass = 'ahead' | 'on_time' | 'minor_slip' | 'moderate_slip' | 'major_slip' | 'severe_slip';
/** A finish variance in working days, positive = late: < 0 ahead, 0 on time, up to 5 minor, up to 15 moderate, up to 30 major, more severe. variance.ts:19-26. */
// AGREED LIMIT (owner, 2026-11-28): 5 / 15 / 30 working days — the slip classes minor, moderate, major, severe (the answers count per class; the descriptions
// give the bounds) — why: item 26 rule 7, analysis thresholds agreed as long as visible (the platform's variance.ts) — arbitrary by agreement.
export const slipClassOf = (days: number): SlipClass => (days < 0 ? 'ahead' : days === 0 ? 'on_time' : days <= 5 ? 'minor_slip' : days <= 15 ? 'moderate_slip' : days <= 30 ? 'major_slip' : 'severe_slip');

export interface ActivityVariance {
  id: string; name: string; project?: string;
  reference_start: string | null; reference_finish: string | null; current_start: string | null; current_finish: string | null;
  /** working days on the activity's calendar, positive = later / longer than the reference; null when either date is missing or the activity has no counterpart */
  start_variance_days: number | null; finish_variance_days: number | null; duration_variance_days: number | null;
  slip_class: SlipClass | null;
}

const stamp = (m: number | null) => (m == null ? null : formatP6Date(m));
/** The activity's current start: actual, else forecast (early), else planned (variance.ts:45 currentStart). */
export const currentStart = (t: Row) => parseP6Date(t.act_start_date || t.restart_date || t.early_start_date || t.target_start_date);
/** A reference (baseline or as-planned) activity's start: its actual start, else early, else planned (the start counterpart of common.ts baselineFinish). */
export const referenceStart = (b: Row | undefined) => (b ? parseP6Date(b.act_start_date || b.restart_date || b.early_start_date || b.target_start_date) : null);

/** The exact variance of one activity against its reference: working MINUTES of the activity's calendar (positive = later / longer), null when a date is missing; `day` is the minutes of one working day of that calendar. Nothing is rounded here. */
export interface ExactVariance { start: number | null; finish: number | null; duration: number | null; day: number }
/** The working time from a to b on the activity's calendar in minutes, signed (b before a: negative), exact. */
const workMinutes = (s: Scope, t: Row, a: number | null, b: number | null): number | null => (a == null || b == null ? null : (a <= b ? 1 : -1) * s.cal(t).workBetween(Math.min(a, b), Math.max(a, b)));

/** One activity against its reference counterpart, ScheduleCraft's ONE variance (activity variance of baseline_variance, change in schedule_index's baseline drift): start, finish and duration variance in working time of the activity's
 *  calendar (variance.ts:50-76 computeTaskVariance, in calendar days there), worked out exactly in minutes; the slip class is judged on the exact finish variance, and only the days shown are rounded (two decimals). Current = actual,
 *  else forecast (forecastFinish), else planned; reference = baselineFinish and referenceStart. Duration = start to finish in working time on both sides. */
export function varianceOf(s: Scope, t: Row, ref: Row | undefined): { row: ActivityVariance; exact: ExactVariance } {
  const base = { id: t.task_code, name: t.task_name, ...(s.projs.length > 1 ? { project: s.ctx.proj.get(t.proj_id)?.proj_short_name } : {}) };
  const rs = referenceStart(ref), rf = ref ? baselineFinish(ref) : null, cs = currentStart(t), cf = forecastFinish(t);
  const start = workMinutes(s, t, rs, cs), finish = workMinutes(s, t, rf, cf), rd = workMinutes(s, t, rs, rf), cd = workMinutes(s, t, cs, cf);
  const day = (s.cal(t).hoursPerDay() || s.hpd) * 60, days = (m: number | null) => (m == null ? null : Math.round((m / day) * 100) / 100);
  const duration = rd != null && cd != null ? cd - rd : null;
  return {
    exact: { start, finish, duration, day },
    row: { ...base, reference_start: stamp(rs), reference_finish: stamp(rf), current_start: stamp(cs), current_finish: stamp(cf), start_variance_days: days(start), finish_variance_days: days(finish), duration_variance_days: days(duration), slip_class: finish != null ? slipClassOf(finish / day) : null },
  };
}

export interface ReferencePairs {
  /** what the activities are compared with */
  name: string; how: string;
  /** every activity in scope but WBS summaries, with its counterpart (undefined: not in the reference: an activity added since) */
  pairs: Map<Row, Row | undefined>;
  /** projects that have no such reference (their activities have no counterpart) */
  projects_without: string[];
}

/** The activities paired with their baseline's (project baseline, bl1-bl3 or a saved baseline's name; by Activity ID, as dcma_14 pairs them). Not assessed when no project has it. */
export function baselinePairs(s: Scope, which = 'project'): Assessed<ReferencePairs> {
  const bls = new Map(s.projs.map((p) => [p.proj_id, baselineOf(s.db, p, which)]));
  const first = [...bls.values()].find(Boolean);
  if (!first) return notAssessed(noBaselineReason(s.db, s.projs, true, which));
  const pairs = new Map<Row, Row | undefined>(s.tasks.filter((t) => !isWbs(t)).map((t) => [t, bls.get(t.proj_id)?.tasks.get(t.task_code)]));
  return { result: 'assessed', name: first.name, how: first.how, pairs, projects_without: s.projs.filter((p) => !bls.get(p.proj_id)).map((p) => p.proj_short_name) };
}

/** The activities paired with another schedule's (an as-planned schedule, an earlier update): by Activity ID, then by a name unique on both sides (delay.ts matchActivities). */
export function schedulePairs(s: Scope, other: { name: string; db: Scope['db']; projId: string }): Assessed<ReferencePairs> {
  const theirs = (other.db.tables.TASK?.rows ?? []).filter((t) => t.proj_id === other.projId && !isWbs(t));
  if (!theirs.length) return notAssessed(`${other.name} has no activity`);
  const mine = s.tasks.filter((t) => !isWbs(t));
  const m = matchActivities(mine, theirs);
  return { result: 'assessed', name: other.name, how: 'a schedule of its own, matched by Activity ID, then by a unique name', pairs: new Map(mine.map((t) => [t, m.get(t)])), projects_without: [] };
}

/** The variance of every paired activity, exact and as shown (in the order of the pairs; the activity and its counterpart beside each). */
export const varianceDetail = (s: Scope, ref: ReferencePairs) => [...ref.pairs].map(([t, b]) => ({ task: t, ref: b, ...varianceOf(s, t, b) }));

// ---------------------------------------------------------------------------------------------------------------------------------
// Loops, and ScheduleCraft's one BEI (shared by schedule_index, decm and planning_horizon)

/** The loops in the logic of the scope: the groups of two or more activities that lead back to themselves, found as the scheduler finds them (cpm.ts loopsOf: relationships between activities that are neither WBS summary
 *  nor level of effort), each as the Activity IDs in it. A schedule with a loop has no valid float and cannot be calculated (P6: "Circular relationship (loop) detected"). */
export function logicLoops(s: Scope): string[][] {
  const main = new Set(s.tasks.filter((t) => !isWbs(t) && !isLoe(t)).map((t) => t.task_id));
  const succ = new Map<string, string[]>();
  for (const r of s.rels) if (main.has(r.pred_task_id) && main.has(r.task_id)) (succ.get(r.pred_task_id) ?? succ.set(r.pred_task_id, []).get(r.pred_task_id)!).push(r.task_id);
  return findLoops(succ).map((l) => l.map((id) => s.ctx.taskById.get(id)?.task_code ?? id));
}
/** A loop as the scheduler words it (cpm.ts): a set of activities, not a path. */
export const loopMessage = (loop: string[]): string => loopNote(loop);

export interface BeiFigures { value: number; /** value before rounding: what a threshold is judged on */ exact: number; completed: number; due: number; not_completed: Offender[] }
export type BeiResult = ({ result: 'assessed' } & BeiFigures) | { result: 'not_assessed'; /** why: no baseline, no data date, or nothing baselined to finish by the date */ reason: 'no_baseline' | 'no_data_date' | 'none_due'; note: string; /** the tasks completed, counted all the same */ completed?: number };
/** The Baseline Execution Index, ScheduleCraft's ONE definition (dcma_14 check 14, check_schedule's bei, schedule_index, decm, baseline_variance): tasks (not WBS summary, level of effort or milestones) completed, early ones included,
 *  over the tasks baselined to finish by the data date; completed is every completed task, except with `matched` (the other side is another schedule, as_planned): then only the tasks that have a counterpart in it. Not assessed when no project has the baseline, or nothing was due (never 1). `value` is shown (three decimals), `exact` is what a threshold is judged on.
 *  `before`: a task baselined to finish ON the data date is not yet due (check_schedule's rule, "before the data date"); default: due on or before it (dcma_14's rule). */
export function beiFigures(s: Scope, bls: Map<string, ReturnType<typeof baselineOf>>, which = 'project', o: { before?: boolean; matched?: boolean } = {}): BeiResult {
  if (![...bls.values()].some(Boolean)) return { result: 'not_assessed', reason: 'no_baseline', note: noBaselineReason(s.db, s.projs, true, which) };
  const ok = (t: Row) => !isWbs(t) && !isLoe(t) && !isMilestone(t);
  // completed: every completed task of the population, as always (a baseline). With `matched` (the other side is another schedule, as_planned) only the tasks that have a counterpart there are counted, so completed and due are over the
  // same activities: an as-planned schedule that holds 18 of 453 activities counts 18, not every completed task of the open project.
  const completed = s.tasks.filter((t) => ok(t) && isDone(t) && (!o.matched || bls.get(t.proj_id)?.tasks.has(t.task_code))).length;
  const dueList: Offender[] = []; let due = 0;
  for (const p of s.projs) {
    const b = bls.get(p.proj_id), dd = s.dataDate(p.proj_id);
    if (!b || dd == null) continue;
    const cur = new Map(s.tasks.filter((t) => t.proj_id === p.proj_id).map((t) => [t.task_code, t]));
    for (const bt of b.tasks.values()) {
      const f = baselineFinish(bt) ?? Infinity;
      if (ok(bt) && (o.before ? f < dd : f <= dd)) { due++; const c = cur.get(bt.task_code); if (!c || !isDone(c)) dueList.push({ id: bt.task_code, name: bt.task_name, value: c ? 'not completed' : 'not in the current schedule' }); }
    }
  }
  if (!due) { const none = s.projs.every((p) => s.dataDate(p.proj_id) == null); return { result: 'not_assessed', reason: none ? 'no_data_date' : 'none_due', note: none ? noDataDateNotAssessed(projectsText(s.projs.map((p) => p.proj_short_name))).replace(/^Not assessed: /, '').replace(/\.$/, '') : 'no task was baselined to finish by the data date', completed }; }
  return { result: 'assessed', value: r3(completed / due), exact: completed / due, completed, due, not_completed: dueList };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// A series of updates (decm, change_tracking)

/** The data date of an update's project (else its planned start). */
export const updateDate = (u: Update) => { const p = rows(u.db, 'PROJECT').find((x) => x.proj_id === u.projId); return parseP6Date(p?.last_recalc_date || p?.plan_start_date) ?? null; };
/** An update as a database of its one project, as compareSchedules reads a file (a baseline copy held in the same database as the project is such an update: its rows are shown as a project of their own). */
export function updateView(u: Update): Db {
  const main = rows(u.db, 'PROJECT').filter((p) => !p._baseline_of);
  if (main.length === 1 && main[0].proj_id === u.projId) return u.db;
  const p = rows(u.db, 'PROJECT').find((x) => x.proj_id === u.projId)!;
  const { _baseline_of: _b, ...row } = p;
  const tasks = rows(u.db, 'TASK').filter((t) => t.proj_id === u.projId), ids = new Set(tasks.map((t) => t.task_id));
  const T = u.db.tables;
  return { tables: { ...T, PROJECT: { ...T.PROJECT, rows: [row] }, TASK: { ...T.TASK, rows: tasks }, TASKPRED: { ...T.TASKPRED, rows: logicRelationships(u.db).filter((r) => ids.has(r.task_id)) }, TASKRSRC: { ...T.TASKRSRC, rows: rows(u.db, 'TASKRSRC').filter((r) => ids.has(r.task_id)) }, PROJWBS: { ...T.PROJWBS, rows: rows(u.db, 'PROJWBS').filter((w) => w.proj_id === u.projId) } } as Db['tables'] };
}

