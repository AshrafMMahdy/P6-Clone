// DCMA 14-Point Schedule Assessment (DCMA-EA PAM 200.1 metrics), with threshold profiles and per-check overrides.
// Populations follow DCMA: "tasks" are incomplete activities that are not WBS summary, LOE or milestones; leads, lags
// and relationship types count relationships. Durations and float are in working days of each activity's calendar.
// The Critical Path Test runs on a scratch copy (a journal that is rolled back); CPLI and BEI use a chosen baseline.
import { maxOf, minOf } from '../arrays.ts';
import { baselineReason, cstrName, namesText, noCriticalPathLeft, noDataDateReason, projectsText, baselineWord } from '../notes.ts';
import { type Db, type Row } from '../db.ts';
import { formatP6Date, parseP6Date } from '../dates.ts';
import { record, rollback } from '../journal.ts';
import { isCritical } from '../project/ctx.ts';
import { p6num, scheduleProjects } from '../schedule/cpm.ts';
import { drivingPath } from './delay.ts';
import { beiFigures } from './forensic.ts';
import {
  baselineOf, baselineFinish, constraintsOf, DCMA_HARD, forecastFinish, isDone, isLoe, isMilestone, isWbs, dateFields, checkNotes, makeScope, notAssessed,
  exactPct, offender, passes, pct, percentCheck, relOffender, type CheckResult, type Offender, type Scope, type Threshold,
  noBaselineReason,
} from './common.ts';

type Key = 'logic' | 'leads' | 'lags' | 'relationship_types' | 'hard_constraints' | 'high_float' | 'negative_float' | 'high_duration' | 'invalid_dates' | 'resources' | 'missed_tasks' | 'critical_path_test' | 'cpli' | 'bei';
type Profile = Record<Key, number | null>;

/** PAM 200.1 thresholds (percent of the population; FS share is a minimum; CPLI and BEI are ratios). */
// AGREED LIMIT (owner, 2026-11-28): DCMA PAM 200.1 (and the GAO / AACE / NASA profiles below); each check names its source — why: item 26 rule 7, "Analysis thresholds - agreed as long as it is visible" — necessary because they are the published values.
const PAM: Profile = { logic: 5, leads: 0, lags: 5, relationship_types: 90, hard_constraints: 5, high_float: 5, negative_float: 0, high_duration: 5, invalid_dates: 0, resources: 0, missed_tasks: 5, critical_path_test: null, cpli: 0.95, bei: 0.95 };
export const DCMA_PROFILES: Record<string, { label: string; t: Profile }> = {
  pam200: { label: 'DCMA PAM 200.1 (default)', t: PAM },
  strict: { label: 'Strict', t: { ...PAM, logic: 2, lags: 3, hard_constraints: 2, high_float: 2, high_duration: 3, cpli: 1.05, bei: 0.98 } },
  relaxed: { label: 'Relaxed', t: { ...PAM, logic: 10, lags: 10, hard_constraints: 10, high_float: 10, high_duration: 10, bei: 0.85 } },
  gao: { label: 'GAO-16-89G', t: { ...PAM, logic: 0, relationship_types: 85 } },
  aace: { label: 'AACE RP 92R-19', t: { ...PAM, high_float: 10, resources: 15 } },
  nasa: { label: 'NASA NPR 7120', t: { ...PAM, logic: 2, hard_constraints: 3 } },
};
const NAMES: Record<Key, string> = {
  logic: '1. Logic', leads: '2. Leads', lags: '3. Lags', relationship_types: '4. Relationship types', hard_constraints: '5. Hard constraints',
  high_float: '6. High float', negative_float: '7. Negative float', high_duration: '8. High duration', invalid_dates: '9. Invalid dates',
  resources: '10. Resources', missed_tasks: '11. Missed tasks', critical_path_test: '12. Critical path test', cpli: '13. Critical path length index (CPLI)', bei: '14. Baseline execution index (BEI)',
};
const OPS: Record<Key, Threshold['op']> = { logic: '<=', leads: '<=', lags: '<=', relationship_types: '>=', hard_constraints: '<=', high_float: '<=', negative_float: '<=', high_duration: '<=', invalid_dates: '<=', resources: '<=', missed_tasks: '<=', critical_path_test: '=', cpli: '>=', bei: '>=' };

/** The working days dcma_14's critical path test (check 12) adds to the activity it delays when cptSlipDays is not given; decm's 06A401a runs the same test with the same value. */
// AGREED LIMIT (owner, 2026-11-28): 600 working days — the critical path test delays one critical activity by this and checks the finish moves by it; cpt_slip_days overrides it — why: item 26 rule 7, "Analysis thresholds - agreed as long as it is visible" — arbitrary by agreement.
export const CPT_SLIP_DAYS = 600;

export interface DcmaOptions {
  projIds?: string[]; hoursPerDay?: number;
  profile?: string;
  /** threshold overrides by check id */
  thresholds?: Partial<Record<Key, number>>;
  /** project, bl1-bl3, or any saved baseline's name */
  baseline?: string;
  /** status date (default: each project's data date) */
  statusDate?: number | null;
  /** contract finish for CPLI (default: the project's Must Finish By date) */
  targetFinish?: number | null;
  /** days added in the critical path test (default 600) */
  cptSlipDays?: number;
  /** the activity the critical path test delays (default: the earliest critical activity) */
  cptActivity?: string;
  /** high float / high duration limit in working days (default 44); dynamic: max(20, 10% of the project's length) */
  limitDays?: number | 'dynamic';
  /** activities listed per check (default and 0: all) */
  maxIds?: number;
  /** activity IDs exempt from the logic check (e.g. the project start and finish) */
  exempt?: string[];
}

export interface DcmaReport {
  report: 'DCMA 14-Point Assessment';
  profile: string; status_date: string | null;
  baseline: { which: string; name: string; how: string } | null;
  limit_days: number; tasks: number; relationships: number;
  summary: { passed: number; failed: number; not_assessed: number };
  checks: CheckResult[];
  /** every sentence the checks and the data dates have to say, once (the check `note`s are the desktop screens'; an agent's answer drops them) */
  notes: string[];
}

export function dcma14(db: Db, o: DcmaOptions = {}): DcmaReport {
  const s = makeScope(db, { projIds: o.projIds, hoursPerDay: o.hoursPerDay, statusDate: o.statusDate, calendarDays: true });
  const prof = DCMA_PROFILES[o.profile ?? 'pam200'] ?? DCMA_PROFILES.pam200;
  const profName = DCMA_PROFILES[o.profile ?? 'pam200'] ? (o.profile ?? 'pam200') : 'pam200';
  const th = (k: Key): Threshold | null => {
    const ov = o.thresholds?.[k];
    if (ov != null) return { op: OPS[k], value: ov, source: 'override' };
    const v = prof.t[k];
    return v == null ? null : { op: OPS[k], value: v, source: prof.label };
  };
  const maxIds = o.maxIds ?? 0;
  const days = (t: Row, h: string | undefined) => (h === '' || h == null ? null : Number(h) / s.dh.task(t));
  const which = o.baseline ?? 'project';
  const bls = new Map(s.projs.map((p) => [p.proj_id, baselineOf(db, p, which)]));
  const bl = (t: Row) => bls.get(t.proj_id)?.tasks.get(t.task_code);
  const anyBl = [...bls.values()].some(Boolean);

  const { T, L } = dcmaPopulations(s);

  // high float / high duration limit
  const projLen = (() => {
    const p = s.projs[0]; if (!p) return 0;
    const st = minOf(s.tasks.map((t) => parseP6Date(t.act_start_date || t.restart_date || t.early_start_date || t.target_start_date) ?? Infinity));
    const fi = maxOf(s.tasks.map((t) => forecastFinish(t) ?? -Infinity));
    return Number.isFinite(st) && Number.isFinite(fi) ? s.workDays(s.projCal(p), st, fi) : 0;
  })();
  // AGREED LIMIT (owner, 2026-11-28): 44 working days, or with limit_days "dynamic" the larger of 20 and 10 % of the project's length — the high float and high
  // duration limit (the answer's limit_days gives the one used) — why: item 26 rule 7, analysis thresholds agreed as long as visible (DCMA's published 44
  // days; the dynamic rule classified in item 76) — arbitrary by agreement.
  const limit = o.limitDays === 'dynamic' ? Math.max(20, Math.ceil(0.1 * projLen)) : o.limitDays ?? 44;

  const out: CheckResult[] = [];
  const lag = (r: Row) => Number(r.lag_hr_cnt || 0);
  out.push(logicCheck(s, T, th('logic')!, maxIds, new Set(o.exempt ?? [])));
  out.push(percentCheck('leads', NAMES.leads, L.filter((r) => lag(r) < 0).map((r) => relOffender(r, s)), L.length, th('leads')!, maxIds));
  out.push(lagsCheck(s, L, th('lags')!, maxIds));
  {
    const fs = L.filter((r) => (r.pred_type || 'PR_FS') === 'PR_FS').length, t = th('relationship_types')!;
    const metric = L.length ? pct(fs, L.length) : null;
    const other = L.filter((r) => (r.pred_type || 'PR_FS') !== 'PR_FS').map((r) => relOffender(r, s));
    out.push({ id: 'relationship_types', name: NAMES.relationship_types, unit: '%', metric, threshold: t, numerator: fs, denominator: L.length, result: !L.length || passes(exactPct(fs, L.length), t) ? 'pass' : 'fail', activities: maxIds ? other.slice(0, maxIds) : other, total_activities: other.length });
  }
  out.push(hardConstraintsCheck(s, T, th('hard_constraints')!, maxIds));
  out.push(percentCheck('high_float', NAMES.high_float, T.filter((t) => (days(t, t.total_float_hr_cnt) ?? -Infinity) > limit).map((t) => offender(t, s, `${Math.round(days(t, t.total_float_hr_cnt)! * 10) / 10} d`)), T.length, th('high_float')!, maxIds));
  out.push(percentCheck('negative_float', NAMES.negative_float, T.filter((t) => (days(t, t.total_float_hr_cnt) ?? 0) < 0).map((t) => offender(t, s, `${Math.round(days(t, t.total_float_hr_cnt)! * 10) / 10} d`)), T.length, th('negative_float')!, maxIds));
  {
    // baseline duration where the activity is in the baseline, else its original duration
    const dur = (t: Row) => { const b = bl(t); return b ? days(b, b.target_drtn_hr_cnt) : days(t, t.target_drtn_hr_cnt); };
    out.push(percentCheck('high_duration', NAMES.high_duration, T.filter((t) => (dur(t) ?? 0) > limit).map((t) => offender(t, s, `${Math.round(dur(t)! * 10) / 10} d`)), T.length, th('high_duration')!, maxIds));
  }
  {
    // actual dates after the status date, or forecast dates before it (invalidDateFlags: the one rule, decm's 06A506a / b split it in two)
    const { activities, flagged } = invalidDateFlags(s);
    const bad = flagged.map((f) => offender(f.task, s, f.actual_start_after || f.actual_finish_after ? 'actual date after the status date' : 'forecast date before the status date'));
    out.push(percentCheck('invalid_dates', NAMES.invalid_dates, bad, activities.length, th('invalid_dates')!, maxIds));
  }
  {
    const loaded = new Set([...s.db.tables.TASKRSRC?.rows ?? [], ...s.db.tables.PROJCOST?.rows ?? []].map((a) => a.task_id));
    out.push(percentCheck('resources', NAMES.resources, T.filter((t) => !loaded.has(t.task_id)).map((t) => offender(t, s)), T.length, th('resources')!, maxIds));
  }
  // missed tasks: of the tasks baselined to finish by the status date, those finishing (actually or forecast) after their baseline finish
  if (!anyBl) out.push(notAssessed('missed_tasks', NAMES.missed_tasks, '%', th('missed_tasks'), noBaselineReason(s.db, s.projs, true, which)));
  else {
    const due = s.tasks.filter((t) => { const b = bl(t), dd = s.dataDate(t.proj_id); return b && !isWbs(t) && !isLoe(t) && !isMilestone(t) && dd != null && (baselineFinish(b) ?? Infinity) <= dd; });
    const missed = due.filter((t) => (forecastFinish(t) ?? -Infinity) > (baselineFinish(bl(t)) ?? Infinity)).map((t) => offender(t, s, `baseline ${formatP6Date(baselineFinish(bl(t))!).slice(0, 10)}`));
    out.push(due.length ? percentCheck('missed_tasks', NAMES.missed_tasks, missed, due.length, th('missed_tasks')!, maxIds) : notAssessed('missed_tasks', NAMES.missed_tasks, '%', th('missed_tasks'), 'no task was baselined to finish by the status date'));
  }
  out.push(criticalPathTest(s, T, o.cptSlipDays ?? CPT_SLIP_DAYS, o.cptActivity));
  out.push(cpli(s, o.targetFinish ?? null, bls, which, th('cpli')));
  // BEI: tasks completed over tasks baselined to finish by the status date (forensic.ts beiFigures, ScheduleCraft's one definition; judged on the exact ratio)
  {
    const t = th('bei')!, bei = beiFigures(s, bls, which);
    if (bei.result === 'not_assessed') out.push(bei.reason === 'no_baseline' ? notAssessed('bei', NAMES.bei, 'ratio', th('bei'), noBaselineReason(s.db, s.projs, true, which)) : { ...notAssessed('bei', NAMES.bei, 'ratio', t, 'no task was baselined to finish by the status date'), numerator: bei.completed!, denominator: 0 });
    else out.push({ id: 'bei', name: NAMES.bei, unit: 'ratio', metric: bei.value, threshold: t, numerator: bei.completed, denominator: bei.due, result: passes(bei.exact, t) ? 'pass' : 'fail', activities: maxIds ? bei.not_completed.slice(0, maxIds) : bei.not_completed, total_activities: bei.not_completed.length });
  }

  const dd = s.projs.map((p) => s.dataDate(p.proj_id)).find((x) => x != null) ?? null;
  const first = [...bls.values()].find(Boolean);
  return {
    report: 'DCMA 14-Point Assessment', profile: profName, status_date: dd != null ? formatP6Date(dd) : null, ...dateFields(s),
    baseline: first ? { which, name: first.name, how: first.how } : null, limit_days: limit, tasks: T.length, relationships: L.length,
    summary: { passed: out.filter((c) => c.result === 'pass').length, failed: out.filter((c) => c.result === 'fail').length, not_assessed: out.filter((c) => c.result === 'not_assessed').length },
    checks: out,
    notes: checkNotes(s, out),
  };
}

/** The populations DCMA divides by, the one definition (decm reuses it): the tasks (incomplete, not WBS summary, level of effort or milestone) and the relationships of incomplete tasks (either end is one). */
export function dcmaPopulations(s: Scope): { T: Row[]; L: Row[] } {
  const T = s.tasks.filter((t) => !isDone(t) && !isWbs(t) && !isLoe(t) && !isMilestone(t));
  const inT = new Set(T.map((t) => t.task_id));
  return { T, L: s.rels.filter((r) => inT.has(r.task_id) || inT.has(r.pred_task_id)) };
}
/** DCMA check 1, logic: the tasks missing a predecessor or a successor (exempt: Activity IDs left out). */
export function logicCheck(s: Scope, T: Row[], th: Threshold, maxIds: number, exempt: Set<string> = new Set()): CheckResult {
  const preds = (t: Row) => s.ctx.predsOf.get(t.task_id) ?? [], succs = (t: Row) => s.ctx.succsOf.get(t.task_id) ?? [];
  return percentCheck('logic', NAMES.logic, T.filter((t) => !exempt.has(t.task_code) && (!preds(t).length || !succs(t).length)).map((t) => offender(t, s, !preds(t).length && !succs(t).length ? 'no predecessor, no successor' : !preds(t).length ? 'no predecessor' : 'no successor')), T.length, th, maxIds);
}
/** DCMA check 3, lags: the relationships (of incomplete tasks) with a positive lag. */
export function lagsCheck(s: Scope, L: Row[], th: Threshold, maxIds: number): CheckResult {
  return percentCheck('lags', NAMES.lags, L.filter((r) => Number(r.lag_hr_cnt || 0) > 0).map((r) => relOffender(r, s)), L.length, th, maxIds);
}
/** DCMA check 5, hard constraints: the tasks with Must Start/Finish On or Start/Finish No Later Than. */
export function hardConstraintsCheck(s: Scope, T: Row[], th: Threshold, maxIds: number): CheckResult {
  return percentCheck('hard_constraints', NAMES.hard_constraints, T.filter((t) => constraintsOf(t).some((c) => DCMA_HARD.has(c))).map((t) => offender(t, s, constraintsOf(t).map(cstrName).join(', '))), T.length, th, maxIds);
}

export interface DateFlags { task: Row; actual_start_after: boolean; actual_finish_after: boolean; forecast_before: boolean }
/** DCMA check 9, the one rule (dcma_14's invalid dates; decm's 06A506a / b split it in two): of the activities that are not WBS summaries, those in a project with a data date (the status date) whose
 *  actual start is after it, whose actual finish is after it, or (unfinished) whose forecast date is before it: the forecast start for work not yet started (restart, else early start), the forecast finish
 *  (remaining, else early finish) for any unfinished work. `activities` is the population dcma_14 divides by (every activity that is not a WBS summary, a project with no data date included); `with_data_date`
 *  those that can be judged; `flagged` the ones with at least one flag, in activity order. */
export function invalidDateFlags(s: Scope): { activities: Row[]; with_data_date: Row[]; flagged: DateFlags[] } {
  const activities = s.tasks.filter((t) => !isWbs(t)), dated = activities.filter((t) => s.dataDate(t.proj_id) != null), flagged: DateFlags[] = [];
  for (const t of dated) {
    const dd = s.dataDate(t.proj_id)!;
    const aS = parseP6Date(t.act_start_date), aF = parseP6Date(t.act_end_date);
    const f: DateFlags = { task: t, actual_start_after: aS != null && aS > dd, actual_finish_after: aF != null && aF > dd, forecast_before: false };
    if (!isDone(t)) {
      const fS = t.act_start_date ? null : parseP6Date(t.restart_date || t.early_start_date), fF = parseP6Date(t.reend_date || t.early_end_date);
      f.forecast_before = (fS != null && fS < dd) || (fF != null && fF < dd);
    }
    if (f.actual_start_after || f.actual_finish_after || f.forecast_before) flagged.push(f);
  }
  return { activities, with_data_date: dated, flagged };
}

/** The latest finish (actual, else forecast) of the given rows: by default every row of the projects in scope. */
function projectFinish(s: Scope, tasks: Row[] = s.tasks): number | null {
  const f = maxOf(tasks.map((t) => forecastFinish(t) ?? -Infinity));
  return Number.isFinite(f) ? f : null;
}

/** DCMA check 12: delay one early critical task by a large amount and see the project finish move by exactly that. */
export function criticalPathTest(s: Scope, T: Row[], slipDays: number, pick?: string): CheckResult {
  const name = NAMES.critical_path_test;
  const crit = T.filter((t) => isCritical(t, s.ctx)).sort((a, b) => (parseP6Date(a.restart_date || a.early_start_date) ?? 0) - (parseP6Date(b.restart_date || b.early_start_date) ?? 0));
  // nothing critical by float (a Must Finish By later than the forecast gives every task float): the first task on the
  // longest path, the chain that drives the project finish, is tested instead
  let viaLongest = false, heldBy: string | null = null;
  let test = pick ? T.find((t) => t.task_code === pick) : crit[0];
  if (!test && !pick) {
    const inT = new Set(T.map((t) => t.task_id));
    const end = s.tasks.filter((t) => !t.act_end_date && !isWbs(t) && !isLoe(t)).sort((a, b) => (forecastFinish(b) ?? 0) - (forecastFinish(a) ?? 0))[0];
    test = end ? drivingPath({ name: '', db: s.db, projId: end.proj_id }, end).find((t) => inT.has(t.task_id)) : undefined;
    viaLongest = !!test;
    // no logic drives the finish (a constraint on the last activity sets it): the task with the least float
    if (!test && T.length) { test = [...T].sort((a, b) => Number(a.total_float_hr_cnt || 0) - Number(b.total_float_hr_cnt || 0) || (parseP6Date(a.restart_date || a.early_start_date) ?? 0) - (parseP6Date(b.restart_date || b.early_start_date) ?? 0))[0]; heldBy = end?.cstr_type ? end.task_code : null; }
  }
  if (!test) return notAssessed('critical_path_test', name, 'days', null, pick ? `${pick} is not an incomplete task in scope` : s.tasks.some((t) => t.early_start_date) ? 'there is no incomplete task to test (every activity is complete, a milestone, level of effort or a WBS summary)' : 'the project has no early dates; run schedule first');
  const before = projectFinish(s);
  let after: number | null = null, ok = true, msg = '', noDate = false;
  // the delay in hours of the test activity's calendar; the finish shift is measured in the same working time
  const add = slipDays * s.dh.task(test);
  const j = record(s.db, (d) => {
    const t = d.tables.TASK.rows.find((x) => x.task_id === test.task_id)!;
    t.remain_drtn_hr_cnt = p6num(Number(t.remain_drtn_hr_cnt || 0) + add);
    if (!t.act_start_date) t.target_drtn_hr_cnt = p6num(Number(t.target_drtn_hr_cnt || 0) + add);
    const r = scheduleProjects(d, [...s.projIds], {});
    if (!r.ok) { ok = false; noDate = r.findings.some((f) => f.code === 'SCHED_NO_DATA_DATE'); msg = r.findings.filter((f) => f.severity === 'error').map((f) => f.message.replace(/^Refused: /, '').replace(/\.$/, '')).join('; '); return; }
    after = maxOf(d.tables.TASK.rows.filter((x) => s.projIds.has(x.proj_id)).map((x) => forecastFinish(x) ?? -Infinity));
  });
  rollback(j);
  if (!ok || before == null || after == null) return notAssessed('critical_path_test', name, 'days', null, noDate ? noDataDateReason(projectsText(s.projs.filter((p) => s.dataDate(p.proj_id) == null).map((p) => p.proj_short_name))) : `the test could not be scheduled: ${msg || 'no finish date'}`);
  const movedHours = s.cal(test).workBetween(before, after) / 60;
  const moved = Math.round((movedHours / s.dh.task(test)) * 100) / 100;
  const pass = Math.abs(movedHours - add) <= s.dh.task(test); // within one day
  return {
    id: 'critical_path_test', name, unit: 'days', metric: moved, threshold: { op: '=', value: slipDays, source: 'DCMA (project finish must move by the delay added)' },
    numerator: null, denominator: null, result: pass ? 'pass' : 'fail', activities: [offender(test, s, `+${slipDays} d`)], total_activities: 1,
    ...(viaLongest ? { note: `No incomplete task is critical by total float (milestones are not tested): ${test.task_code}, the first on the longest path, was tested.` } : !crit.length && !pick ? { note: `No incomplete task is critical by total float (milestones are not tested): ${test.task_code}, the one with the least float, was tested.` } : {}),
    detail: { finish_before: formatP6Date(before), finish_after: formatP6Date(after) },
  };
}

/** DCMA check 13. Decision tree: a contract finish (given, or the project's Must Finish By) decides; a baseline
 *  finish is reported beside it, or decides when there is no contract finish; with neither the check is not assessed. */
function cpli(s: Scope, given: number | null, bls: Map<string, ReturnType<typeof baselineOf>>, which: string, th: Threshold | null): CheckResult {
  const name = NAMES.cpli;
  const p = s.projs[0];
  // CPLI is of ONE project (the first in scope): its own activities give its finish and say whether it is complete; said, so it is not read as the figure of all of them
  const mine = p ? s.tasks.filter((t) => t.proj_id === p.proj_id) : [];
  const dd = p ? s.dataDate(p.proj_id) : null, fin = projectFinish(s, mine);
  const whose = p && s.projs.length > 1 ? `CPLI is of ${p.proj_short_name}, the first of ${s.projs.length} projects in scope; pass project to measure another.` : '';
  if (!p || dd == null) return notAssessed('cpli', name, 'ratio', th, noDataDateReason(p ? p.proj_short_name : 'the project'));
  // a part of CPLI that is not assessed says whose it is too, when the scope has several projects (the next step is the same: pass project)
  const na = (reason: string): CheckResult => { const c = notAssessed('cpli', name, 'ratio', th, reason); return whose ? { ...c, note: `${c.note} ${whose}` } : c; };
  const acts = mine.filter((t) => !isWbs(t));
  if (!acts.length) return na(`${p.proj_short_name} has no activities`);
  if (fin == null) return na(`${p.proj_short_name} has no forecast finish; run schedule first`);
  const cal = s.projCal(p);
  const cpl = s.workDays(cal, dd, fin);
  const contract = given ?? parseP6Date(p.plan_end_date) ?? null;
  const b = bls.get(p.proj_id);
  const blFin = b ? maxOf([...b.tasks.values()].map((t) => baselineFinish(t) ?? -Infinity)) : null;
  const one = (target: number) => { const tf = s.workDays(cal, fin, target); return { target: formatP6Date(target), total_float_days: tf, cpli: cpl > 0 ? Math.round(((cpl + tf) / cpl) * 1000) / 1000 : null }; };
  const vsContract = contract != null ? one(contract) : null, vsBaseline = blFin != null && Number.isFinite(blFin) ? one(blFin) : null;
  const primary = vsContract ?? vsBaseline;
  if (!primary) return na(`no contract finish (Must Finish By, or target_finish) and no ${baselineWord(which)} to measure against`);
  // no length to divide by. WHY is read from the activities, never assumed: all complete, or open work whose latest finish is not after the status date
  // (saved dates that were never calculated or are of an earlier data date, or open work with no working time left on the project's calendar)
  if (cpl <= 0 || primary.cpli == null) return na(noCriticalPathLeft(p.proj_short_name, formatP6Date(dd), formatP6Date(fin), acts.filter((t) => !isDone(t)).length));
  return {
    id: 'cpli', name, unit: 'ratio', metric: primary.cpli, threshold: th, numerator: Math.round((cpl + primary.total_float_days) * 100) / 100, denominator: cpl,
    result: th && !passes((cpl + primary.total_float_days) / cpl, th) ? 'fail' : 'pass', activities: [], total_activities: 0,
    ...(given == null || whose ? { note: [given == null ? `CPLI measured against ${vsContract ? 'the Must Finish By date' : `the ${which === 'project' ? 'project' : which.toUpperCase()} baseline finish`} of ${p.proj_short_name}, as no contract finish was passed.` : '', whose].filter(Boolean).join(' ') } : {}),
    detail: { critical_path_length_days: cpl, forecast_finish: formatP6Date(fin), decided_by: vsContract ? 'contract' : 'baseline', against_contract: vsContract, against_baseline: vsBaseline },
  };
}
