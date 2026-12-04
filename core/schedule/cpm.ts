// P6-style CPM scheduler (F9). Works on raw TASK/TASKPRED rows and writes dates back.
import { laterInWork } from './constraints.ts';
import { computeFloatPaths, writeFloatPaths } from './floatPaths.ts';
import { addField, rows, table, type Db, type Row } from '../db.ts';
import { formatP6Date, memo, parseP6Date, MIN_PER_DAY } from '../dates.ts';
import type { Finding } from '../findings.ts';
import { WorkCalendar, CalendarHorizonError } from '../calendar/calendar.ts';
import { calendarDefOfRow, hoursPerWeek, inheritExceptions, standardCalendar, type CalendarDef } from '../calendar/clndr-data.ts';
import { inLoopCheck, loopsOfLinks } from '../xer/validate.ts';
import { buildScheduleLog } from './log.ts';
import { actualAfterDataDate, cstrName, daysText, defaultCalendarWeek, loopNote, minutesToDays, namesText, noDataDateUsed, noDateNoStartInstead, noDateNoStartWrong, outOfSequence, plural, refused } from '../notes.ts';
import { logicRelationships } from '../progress/snapshots.ts';

export type LogicMode = 'retained' | 'override' | 'actual';
export type FloatType = 'start' | 'finish' | 'smallest';
export type LagCalendar = 'predecessor' | 'successor' | '24h' | 'project';

export interface SchedOptions {
  /** Override every project's data date (minutes). */
  dataDate?: number;
  logic: LogicMode;
  floatType: FloatType;
  lagCalendar: LagCalendar;
  openEndedCritical: boolean;
  ignoreExternal: boolean;
  useExpectedFinish: boolean;
  criticalBy: 'float' | 'longestPath';
  criticalFloatHrs: number;
  /** P6 6.x builds place milestones one minute inside a work period instead of across a non-work gap. */
  legacyMilestones: boolean;
  /** Written by P6 8.x or later (ERMHDR version): these builds differ in a few placement rules. */
  modernBuild: boolean;
  /** Microsoft Project's rule for a project read from MS Project XML: the remaining work of a started activity goes on
   *  right after the work done (its actual start plus the duration done), not at the data date as in P6 (Project's
   *  "move start of remaining parts after the status date" off, its default). */
  resumeAfterActuals: boolean;
  /** Floats and open ends measured to the latest finish of all projects scheduled together, not each project's own. */
  floatOnOpenedProjects: boolean;
  /** Schedule Options "Calculate start-to-start lag from: Actual Start" (sched_lag_early_start_flag N). P6's default,
   *  Early Start, runs the lag still to run from an in-progress predecessor's remaining start. */
  ssLagFromActualStart: boolean;
  /** Schedule a network with loops: the relationships that close them (back links, in table order) are left out of
   *  this run and returned in ScheduleResult.broken; P6 stops instead. */
  breakLoops?: boolean;
  /** Schedule Options > Advanced > Calculate multiple float paths: F9 fills Float Path and Float Path Order. */
  floatPaths: { enabled: boolean; method: 'total_float' | 'free_float'; count: number; endActivity?: string };
  /** Resource leveling: the earliest start (minutes) the leveler gives an activity not started, or the remaining work of one in progress (by task_id). The calculation dates everything else by its own rules. */
  startFloor?: Map<string, number>;
}

export interface ScheduleStats { activities: number; relationships: number; notStarted: number; inProgress: number; completed: number; finish: number | null; dataDate: number | null }
/** loops: the activities (IDs) of each loop found, when there were any; broken: with breakLoops, the relationships left out. */
export interface ScheduleResult { ok: boolean; log: string; findings: Finding[]; stats: ScheduleStats; projects: Record<string, { finish: number | null; dataDate: number }>; loops?: string[][]; broken?: Row[] }

type RelType = 'FS' | 'SS' | 'FF' | 'SF';
type Status = 'NS' | 'IP' | 'CO';

interface Proj {
  row: Row; id: string; dd: number; floor: number; opts: SchedOptions; cal: WorkCalendar;
  mfb: number | null; finish: number; lateFinish: number;
  /** Finish that floats and open ends are measured to: the project's own, or the latest of all projects scheduled together. */
  floatEnd: number;
}
interface Act {
  row: Row; id: string; code: string; proj: Proj; cal: WorkCalendar; fcal: WorkCalendar; type: string; status: Status;
  as: number | null; af: number | null; dur: number;
  es: number; ef: number; ls: number; lf: number;
  preds: Rel[]; succs: Rel[]; tf: number | null; ff: number | null; driving: boolean; done: boolean;
}
interface Rel { pred: Act | null; succ: Act | null; type: RelType; lag: number; row: Row; slack: number }

const H = 60;
const BIG = Number.MAX_SAFE_INTEGER;

export function optionsFor(db: Db, proj: Row, over: Partial<SchedOptions> = {}): SchedOptions {
  const so = rows(db, 'SCHEDOPTIONS').find((r) => r.proj_id === proj.proj_id) ?? {};
  const base: SchedOptions = {
    logic: so.sched_progress_override === 'Y' ? 'override' : so.sched_retained_logic === 'N' ? 'actual' : 'retained',
    floatType: so.sched_float_type === 'FT_SS' ? 'start' : so.sched_float_type === 'FT_Min' || so.sched_float_type === 'FT_Smallest' ? 'smallest' : 'finish',
    lagCalendar: ({ rcal_Successor: 'successor', rcal_24Hour: '24h', rcal_ProjDefault: 'project' } as Record<string, LagCalendar>)[so.sched_calendar_on_relationship_lag] ?? 'predecessor',
    openEndedCritical: so.sched_open_critical_flag === 'Y',
    ignoreExternal: so.sched_outer_depend_type === 'SD_None',
    useExpectedFinish: so.sched_use_expect_end_flag === 'Y',
    criticalBy: proj.critical_path_type === 'CT_DrivPath' ? 'longestPath' : 'float',
    criticalFloatHrs: Number(proj.critical_drtn_hr_cnt || 0),
    legacyMilestones: proj._legacy_ms != null && proj._legacy_ms !== '' ? proj._legacy_ms === 'Y' : isLegacyLayout(db),
    floatOnOpenedProjects: so.sched_use_project_end_date_for_float === 'N',
    ssLagFromActualStart: so.sched_lag_early_start_flag === 'N',
    modernBuild: Number((proj._p6_ver || db.header?.version || '0').split('.')[0]) >= 8,
    resumeAfterActuals: proj._msp_resume === 'Y',
    floatPaths: {
      enabled: so.enable_multiple_longest_path_calc === 'Y', method: so.use_total_float_multiple_longest_paths === 'Y' ? 'total_float' : 'free_float', count: Number(so.max_multiple_longest_path) || 10,
      ...(so.key_activity_for_multiple_longest_paths ? { endActivity: rows(db, 'TASK').find((t) => t.task_id === so.key_activity_for_multiple_longest_paths)?.task_code } : {}),
    },
  };
  return { ...base, ...over };
}

/** TASK layout written by P6 6.x builds (has the old_* restart fields). */
export function isLegacyLayout(db: Db): boolean {
  return !!db.tables.TASK?.fields.includes('old_restart_date');
}

/** The progress an activity's duration done (_msp_done, from a Microsoft Project file) was read with: actual dates,
 *  remaining duration, % complete. Once any of them is set again (desktop edits, Update Progress, timesheets, MCP
 *  update_activity / update_progress, a spreadsheet import), that value no longer holds and is not used. */
export const progressKey = (t: Row) => [t.act_start_date, t.act_end_date, t.remain_drtn_hr_cnt, t.phys_complete_pct].map((v) => v ?? '').join('|');

/** Number as P6 writes it: up to 6 decimals, no trailing zeros. */
export const p6num = memo((n: number): string => {
  const s = (Math.round(n * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
});

/** The finding for an activity whose actual start or actual finish is later than its project's data date (completed activities included). */
function actualAfterDd(a: Act, dd: string): Finding {
  const f = (t: number | null) => (t != null && t > a.proj.dd ? formatP6Date(t).slice(0, 16) : null);
  const s = f(a.as), e = f(a.af);
  return { severity: 'warning', code: 'ACTUAL_AFTER_DD', key: a.code, message: actualAfterDataDate(a.code, s && e ? 'start and finish' : s ? 'start' : 'finish', [s, e].filter(Boolean).join(' and '), dd), p6: 'Listed in the schedule log under "Actual dates after data date".' };
}

const relType = (s: string): RelType => (s?.slice(3, 5) as RelType) || 'FS';

/** The calendars (by name) whose work week has no work time at all, so nothing can be scheduled on them. */
export function calendarsWithNoWork(db: Db): string[] {
  const out: string[] = [];
  for (const r of rows(db, 'CALENDAR')) {
    try { if (hoursPerWeek(calendarDefOfRow(r)) === 0) out.push(r.clndr_name || r.clndr_id); } catch { /* unreadable: the scheduler's own finding */ }
  }
  return out;
}
/** The sentence for a calendar with no work time: which calendar, the activities on it, and what to do (the same words in every tool; a refusal says nothing was changed). */
export function noWorkTimeText(names: string[], db?: Db): string {
  const used = (name: string) => { const id = db ? rows(db, 'CALENDAR').find((c) => c.clndr_name === name)?.clndr_id : undefined; const ids = id && db ? rows(db, 'TASK').filter((t) => t.clndr_id === id).map((t) => t.task_code) : []; return ids.length ? ` (used by ${namesText(ids)})` : ''; };
  const list = names.length ? names.map((n) => `calendar ${n} has no work time${used(n)}`).join('; ') : 'a calendar has no work time';
  return `${list}; give ${names.length > 1 ? 'them' : 'it'} work hours or move those activities to another calendar`;
}

/** Calendar lookup with P6 fallbacks; records parse problems as findings. */
export function calendarResolver(db: Db, findings: Finding[]) {
  const cache = new Map<string, WorkCalendar>();
  const byId = new Map(rows(db, 'CALENDAR').map((r) => [r.clndr_id, r]));
  const defRow = rows(db, 'CALENDAR').find((r) => r.default_flag === 'Y');
  const std = new WorkCalendar(standardCalendar());
  const defs = new Map<string, CalendarDef | null>();
  // `chain`: the calendars whose base is being read, so a base chain that loops back (P6 does not allow one) stops there and is said, with no count
  const def = (id: string, chain: string[] = []): CalendarDef | null => {
    if (defs.has(id)) return defs.get(id)!;
    const r = byId.get(id);
    if (!r) return null;
    let d: CalendarDef | null = null;
    try {
      d = calendarDefOfRow(r); // no calendar data: the week P6 gives it (its hours per day and week)
      if (!r.clndr_data) findings.push({ severity: 'warning', code: 'SCHED_CAL_DEFAULT', table: 'CALENDAR', key: id, message: defaultCalendarWeek(r.clndr_name), p6: 'P6 creates it with the default work week.' }); // (a default the dates rest on: said by the calculation, as the import check says it)
    } catch (e) {
      findings.push({ severity: 'warning', code: 'SCHED_CAL_INVALID', table: 'CALENDAR', key: id, message: `Calendar ${r.clndr_name} cannot be read (${(e as Error).message}): the standard 5-day calendar was used for ${plural(db.tables.TASK?.rows.filter((t) => t.clndr_id === id).length ?? 0, 'activity', 'activities')}.`, p6: 'P6 cannot use the calendar.' });
    }
    // AGREED LIMIT (owner, 2026-11-28): an unreadable calendar is scheduled on the standard 5-day calendar, said (SCHED_CAL_INVALID / SCHED_CAL_DEFAULT) — why: item 26 rule 6, "Necessary limits - agreed" — necessary because P6 does the same.
    d ??= standardCalendar();
    // Project and resource calendars inherit holidays from their base calendar.
    const loop = r.base_clndr_id ? [...chain, id].indexOf(r.base_clndr_id) : -1;
    if (loop >= 0) findings.push({ severity: 'warning', code: 'SCHED_CAL_BASE_LOOP', table: 'CALENDAR', key: id, message: `The base calendars of ${namesText([...chain, id].slice(loop).map((c) => byId.get(c)?.clndr_name ?? c))} name each other in a loop: calendar ${r.clndr_name} inherits no holidays from its base.`, p6: 'P6 does not let a calendar be its own base, directly or through others.' });
    const base = r.base_clndr_id && loop < 0 ? def(r.base_clndr_id, [...chain, id]) : null;
    if (base) d = inheritExceptions(d, base);
    defs.set(id, d);
    return d;
  };
  const get = (id: string | undefined): WorkCalendar | undefined => {
    if (!id) return undefined;
    if (cache.has(id)) return cache.get(id);
    const d = def(id);
    if (!d) return undefined;
    const cal = new WorkCalendar(d);
    cache.set(id, cal);
    return cal;
  };
  return { get, fallback: (projCal?: string) => get(projCal) ?? get(defRow?.clndr_id) ?? std };
}

/** P6 uses the project's own calendar when it has the same name as the global calendar an activity points to: proj_id|clndr_id -> clndr_id. */
function sameNameProjectCals(db: Db): Map<string, string> {
  const out = new Map<string, string>();
  const calRows = rows(db, 'CALENDAR');
  for (const g of calRows) {
    if (g.proj_id) continue;
    for (const pc of calRows) if (pc.proj_id && pc.clndr_id !== g.clndr_id && (pc.clndr_name || '').trim().toLowerCase() === (g.clndr_name || '').trim().toLowerCase()) out.set(pc.proj_id + '|' + g.clndr_id, pc.clndr_id);
  }
  return out;
}

/** Schedule (F9) and write the dates into the TASK and PROJECT rows. With sink, nothing is written: each activity's
 *  calculated values go to sink instead (a dry run, e.g. to compare with the saved dates without a copy or undo record). */
/** How the schedule reads an activity's remaining work: the calendar it runs on (`cal`), the activity's own calendar (`taskCal`: floats are measured on it, even for a
 *  resource dependent activity) and the remaining hours. A resource dependent activity runs on its longest labor / nonlabor assignment's resource calendar, for
 *  that assignment's remaining units over its units per hour. One rule, read by the scheduler and by the resource leveler. `projCal`: the project's calendar. */
export function activityWork(db: Db, cals: ReturnType<typeof calendarResolver>): (row: Row, projCal: WorkCalendar) => { cal: WorkCalendar; taskCal: WorkCalendar; hrs: number } {
  const rsrcCal = new Map(rows(db, 'RSRC').map((r) => [r.rsrc_id, r.clndr_id]));
  const rsrcType = new Map(rows(db, 'RSRC').map((r) => [r.rsrc_id, r.rsrc_type]));
  const firstRsrc = new Map<string, string>();
  const asgByTask = new Map<string, Row[]>();
  for (const a of rows(db, 'TASKRSRC')) { if (!firstRsrc.has(a.task_id)) firstRsrc.set(a.task_id, a.rsrc_id); let l = asgByTask.get(a.task_id); if (!l) asgByTask.set(a.task_id, (l = [])); l.push(a); }
  const sameNameProjectCal = sameNameProjectCals(db);
  return (row, projCal) => {
    let cal = cals.get(sameNameProjectCal.get(row.proj_id + '|' + row.clndr_id) ?? row.clndr_id) ?? projCal;
    const taskCal = cal; // floats are measured on the activity's own calendar (even for resource dependent)
    let hrs = row.remain_drtn_hr_cnt !== '' && row.remain_drtn_hr_cnt != null ? Number(row.remain_drtn_hr_cnt) : Number(row.target_drtn_hr_cnt || 0);
    if (row.task_type === 'TT_Rsrc') {
      // Resource dependent: the longest labor/nonlabor assignment drives, on its resource's calendar,
      // for remaining units / remaining units per hour.
      let best = -1, bestCal: WorkCalendar | undefined;
      for (const a of asgByTask.get(row.task_id) ?? []) {
        if ((a.rsrc_type || rsrcType.get(a.rsrc_id)) === 'RT_Mat') continue;
        const rate = Number(a.remain_qty_per_hr || 0);
        if (!(rate > 0)) continue;
        const h = Number(a.remain_qty || 0) / rate;
        if (h > best) { best = h; bestCal = cals.get(rsrcCal.get(a.rsrc_id) ?? ''); }
      }
      if (best >= 0) { hrs = best; cal = bestCal ?? cal; }
      else cal = cals.get(rsrcCal.get(firstRsrc.get(row.task_id) ?? '')) ?? cal;
    }
    return { cal, taskCal, hrs };
  };
}

export function scheduleProjects(db: Db, projIds: string[], over: Partial<SchedOptions> = {}, sink?: (row: Row, values: Row) => void): ScheduleResult {
  const findings: Finding[] = [];
  const cals = calendarResolver(db, findings);
  const projects = new Map<string, Proj>();
  const noDate: string[] = [], assumedDd = new Set<string>();
  for (const row of rows(db, 'PROJECT')) {
    if (!projIds.includes(row.proj_id)) continue;
    const opts = optionsFor(db, row, over);
    // the data date: the one given for this run, else the project's own; a file with none uses its planned start, and says so (a project with neither is refused: no date is made up)
    const given = opts.dataDate ?? parseP6Date(row.last_recalc_date);
    const startDate = parseP6Date(row.plan_start_date);
    if (given == null && startDate == null) { noDate.push(row.proj_short_name); continue; }
    const assumed = opts.dataDate == null && (given == null || (row._dd_assumed != null && row._dd_assumed !== '' && row._dd_assumed === row.last_recalc_date));
    const dd = given ?? startDate!;
    if (assumed) findings.push({ severity: 'warning', code: 'NO_DATA_DATE', key: row.proj_short_name, message: noDataDateUsed(row.proj_short_name, formatP6Date(dd).slice(0, 16)), p6: 'P6 schedules from the project planned start when the project has no data date.' });
    // Not-started work cannot start before the data date or the project planned start.
    const ps = parseP6Date(row.plan_start_date);
    if (assumed) assumedDd.add(row.proj_id);
    projects.set(row.proj_id, { row, id: row.proj_id, dd, floor: ps != null && ps > dd ? ps : dd, opts, cal: cals.fallback(row.clndr_id), mfb: parseP6Date(row.plan_end_date), finish: dd, lateFinish: dd, floatEnd: dd });
  }
  const emptyStats: ScheduleStats = { activities: 0, relationships: 0, notStarted: 0, inProgress: 0, completed: 0, finish: null, dataDate: null };
  if (noDate.length) {
    findings.push({ severity: 'error', code: 'SCHED_NO_DATA_DATE', message: refused(noDateNoStartWrong(noDate), noDateNoStartInstead()), p6: 'P6 cannot schedule a project that has no planned start.' });
    return { ok: false, log: '', findings, stats: emptyStats, projects: {} };
  }
  if (!projects.size) {
    findings.push({ severity: 'error', code: 'SCHED_NO_PROJECT', message: 'No project to schedule.', p6: 'Nothing to schedule.' });
    return { ok: false, log: '', findings, stats: emptyStats, projects: {} };
  }

  // Resource calendars for resource-dependent activities
  const rsrcCal = new Map(rows(db, 'RSRC').map((r) => [r.rsrc_id, r.clndr_id]));
  const firstRsrc = new Map<string, string>();
  for (const a of rows(db, 'TASKRSRC')) if (!firstRsrc.has(a.task_id)) firstRsrc.set(a.task_id, a.rsrc_id);
  const sameNameProjectCal = sameNameProjectCals(db);
  const asgByTask = new Map<string, Row[]>();
  for (const a of rows(db, 'TASKRSRC')) { let l = asgByTask.get(a.task_id); if (!l) asgByTask.set(a.task_id, (l = [])); l.push(a); }
  const rsrcType = new Map(rows(db, 'RSRC').map((r) => [r.rsrc_id, r.rsrc_type]));

  const work = activityWork(db, cals);
  const acts = new Map<string, Act>();
  for (const row of rows(db, 'TASK')) {
    const proj = projects.get(row.proj_id);
    if (!proj) continue;
    // (the calendar its remaining work runs on, its own calendar for floats, and the remaining hours: activityWork, read by the leveler too)
    const { cal, taskCal, hrs } = work(row, proj.cal);
    const as = parseP6Date(row.act_start_date), af = parseP6Date(row.act_end_date);
    const status: Status = af != null ? 'CO' : as != null ? 'IP' : 'NS';
    const isMile = row.task_type === 'TT_Mile' || row.task_type === 'TT_FinMile';
    acts.set(row.task_id, {
      row, id: row.task_id, code: row.task_code || row.task_id, proj, cal, fcal: taskCal, type: row.task_type || 'TT_Task', status,
      as: status === 'NS' ? null : (as ?? af), af: status === 'CO' ? af : null,
      dur: isMile || status === 'CO' ? 0 : Math.max(0, Math.round((Number.isFinite(hrs) ? hrs : 0) * H)),
      es: 0, ef: 0, ls: BIG, lf: BIG, preds: [], succs: [], tf: null, ff: null, driving: false, done: false,
    });
  }

  // Relationships
  const rels: Rel[] = [];
  for (const row of logicRelationships(db)) {
    const succ = acts.get(row.task_id) ?? null, pred = acts.get(row.pred_task_id) ?? null;
    if (!succ && !pred) continue;
    if (succ && pred && succ === pred) continue;
    if ((!succ || !pred)) {
      const inSet = (succ ?? pred)!;
      if (inSet.proj.opts.ignoreExternal) continue;
    }
    const r: Rel = { pred, succ, type: relType(row.pred_type), lag: Math.round(Number(row.lag_hr_cnt || 0) * H), row, slack: BIG };
    rels.push(r);
    if (pred) pred.succs.push(r);
    succ?.preds.push(r);
  }

  // the loop rule is the validator's too (inLoopCheck, loopsOfLinks): level of effort and WBS summaries are not part of a loop
  const isMain = (a: Act) => inLoopCheck(a.type);
  const main = [...acts.values()].filter(isMain);
  const loopsOf = () => loopsOfLinks(rels.filter((r) => r.pred && r.succ && isMain(r.pred) && isMain(r.succ)).map((r): [string, string] => [r.pred!.code, r.succ!.code]));
  // break_loops: a depth-first walk in table order; a link back to an activity still on the walk closes a loop
  let loops: string[][] = [];
  const broken: Rel[] = [];
  if (over.breakLoops) {
    const state = new Map<Act, 1 | 2>();
    for (const a0 of main) {
      if (state.has(a0)) continue;
      const work: [Act, number][] = [[a0, 0]];
      state.set(a0, 1);
      while (work.length) {
        const top = work[work.length - 1], [a, i] = top;
        if (i >= a.succs.length) { state.set(a, 2); work.pop(); continue; }
        top[1]++;
        const r = a.succs[i];
        if (!r.succ || !isMain(r.succ)) continue;
        const st = state.get(r.succ);
        if (st === 1) broken.push(r);
        else if (st == null) { state.set(r.succ, 1); work.push([r.succ, 0]); }
      }
    }
    if (broken.length) {
      loops = loopsOf();
      const gone = new Set(broken);
      for (const a of acts.values()) { a.preds = a.preds.filter((r) => !gone.has(r)); a.succs = a.succs.filter((r) => !gone.has(r)); }
      rels.splice(0, rels.length, ...rels.filter((r) => !gone.has(r)));
      for (const r of broken) findings.push({ severity: 'warning', code: 'SCHED_LOOP_BROKEN', message: `${r.pred!.code} ${r.type} ${r.succ!.code}`, p6: 'P6 stops scheduling on a loop; break_loops schedules without the links that close them.' });
    }
  }

  // Topological order of main activities
  const indeg = new Map<Act, number>();
  for (const a of main) indeg.set(a, a.preds.filter((r) => r.pred && isMain(r.pred)).length);
  const order: Act[] = [];
  const queue = main.filter((a) => indeg.get(a) === 0);
  while (queue.length) {
    const a = queue.pop()!;
    order.push(a);
    for (const r of a.succs) {
      if (!r.succ || !isMain(r.succ)) continue;
      const n = indeg.get(r.succ)! - 1;
      indeg.set(r.succ, n);
      if (n === 0) queue.push(r.succ);
    }
  }
  if (order.length < main.length) {
    loops = loopsOf();
    for (const loop of loops) findings.push({ severity: 'error', code: 'SCHED_LOOP', message: loopNote(loop), p6: 'P6 stops scheduling: "Circular relationship (loop) detected".' });
    const log = buildScheduleLog({ projects: [...projects.values()].map((p) => p.row), dataDate: null, opts: [...projects.values()][0].opts, findings, stats: emptyStats, acts: [] });
    return { ok: false, log, findings, stats: emptyStats, projects: {}, loops, broken: [] };
  }

  const allTasks = new Map(rows(db, 'TASK').map((t) => [t.task_id, t]));
  const lagCal = (r: Rel): WorkCalendar => {
    const p = (r.succ ?? r.pred)!.proj;
    switch (p.opts.lagCalendar) {
      case 'successor': return (r.succ ?? r.pred)!.cal;
      case '24h': return WorkCalendar.continuous();
      case 'project': return p.cal;
      default: return (r.pred ?? r.succ)!.cal;
    }
  };
  const lagAdd = (t: number, r: Rel) => (r.lag === 0 ? t : lagCal(r).addWork(t, r.lag));
  const lagSub = (t: number, r: Rel) => (r.lag === 0 ? t : lagCal(r).subWork(t, r.lag));
  // Completed activities behave as zero-length nodes at their computed early date (P6 propagates logic through them).
  const startOf = (a: Act) => (a.status === 'IP' ? a.as! : a.es);
  const finishOf = (a: Act) => a.ef;
  /** Time a relationship releases its successor. Completed predecessors count lags from their actual dates;
   *  a completed activity pushed past the data date by open logic upstream passes that date on. */
  const predTime = (r: Rel): number => {
    const p = r.pred!;
    const fin = r.type === 'FS' || r.type === 'FF';
    if (p.status === 'NS') return lagAdd(fin ? finishOf(p) : startOf(p), r);
    if (p.status === 'IP') {
      if (fin) return lagAdd(finishOf(p), r);
      // Start links from an in-progress predecessor.
      if (p.proj.opts.logic !== 'retained' || p.proj.opts.ssLagFromActualStart) return lagAdd(p.as!, r);
      // Retained Logic: the lag still to run is the lag minus the work time elapsed between the predecessor's
      // actual start and the data date; it runs from the predecessor's remaining (resumed) start.
      const lc = lagCal(r);
      const elapsed = Math.max(0, lc.workBetween(Math.min(p.as!, p.proj.dd), p.proj.dd));
      const left = r.lag - elapsed;
      return left > 0 ? lc.addWork(p.es, left) : p.es;
    }
    // actual dates after the data date do not push successors past what the data date allows
    const act = fin ? p.af! : p.as!;
    // an actual date after the data date releases at the data date without the lag (P6 19.12, SSAC1511)
    const base = act > p.proj.dd ? p.proj.dd : lagAdd(Math.min(act, p.proj.dd), r);
    if (p.ef <= p.proj.dd) return base;
    // completed but pushed past the data date by its own predecessors: logic runs from its propagated date with
    // only the lag still to run (the lag minus the work time elapsed between its actual date and the data date)
    if (r.lag <= 0) return p.as! > p.proj.dd ? Math.max(base, lagAdd(p.ef, r)) : Math.max(base, p.ef);
    const lc = lagCal(r);
    const left = r.lag - Math.max(0, lc.workBetween(Math.min(fin ? p.af! : p.as!, p.proj.dd), p.proj.dd));
    return Math.max(base, left > 0 ? lc.addWork(p.ef, left) : p.ef);
  };
  const extStart = (r: Rel): number | null => {
    // predecessor outside the scheduled set: its stored dates, else the successor's external early start
    const row = allTasks.get(r.row.pred_task_id);
    if (row) {
      const s = parseP6Date(row.act_start_date) ?? parseP6Date(row.early_start_date);
      const f = parseP6Date(row.act_end_date) ?? parseP6Date(row.early_end_date);
      return r.type === 'FS' || r.type === 'FF' ? f : s;
    }
    return parseP6Date(r.succ!.row.external_early_start_date);
  };

  const snapEarly = (a: Act, raw: number, floor: number) => {
    if (a.type === 'TT_FinMile') {
      // A finish can sit inside work time or at a period end. P6 never moves a finish milestone back across
      // a non-work gap: if it lands at a period start (or in a gap) it is placed one minute into the period.
      if (a.proj.opts.legacyMilestones) a.es = a.ef = a.cal.prevWorkEnd(raw) === raw ? raw : a.cal.nextWorkStart(raw) + 1;
      else if (a.cal.prevWorkEnd(raw) === raw || a.cal.nextWorkStart(raw) === raw) a.es = a.ef = raw; // inside work or on a period boundary: stays
      else a.es = a.ef = a.cal.nextWorkStart(raw);
    } else if (a.type === 'TT_Mile') {
      a.es = a.ef = a.cal.nextWorkStart(raw);
    } else {
      a.es = a.cal.nextWorkStart(raw);
      a.ef = a.dur ? a.cal.addWork(a.es, a.dur) : a.es;
    }
  };
  const cstr = (a: Act): [string, number][] => {
    const out: [string, number][] = [];
    const c1 = parseP6Date(a.row.cstr_date), c2 = parseP6Date(a.row.cstr_date2);
    if (a.row.cstr_type && (c1 != null || a.row.cstr_type === 'CS_ALAP')) out.push([a.row.cstr_type, c1 ?? 0]);
    if (a.row.cstr_type2 && (c2 != null || a.row.cstr_type2 === 'CS_ALAP')) out.push([a.row.cstr_type2, c2 ?? 0]);
    return out;
  };

  try {
    // Forward pass
    for (const a of order) {
      if (a.status === 'CO') {
        let raw = a.proj.dd;
        if (a.proj.opts.logic !== 'override') for (const r of a.preds) {
          if (!r.pred || !isMain(r.pred)) continue;
          const t = predTime(r);
          if (t > raw) raw = t;
        }
        a.es = a.ef = raw;
        continue;
      }
      // Microsoft Project's rule (the remaining work after the actual start plus the duration done): the duration done
      // as the file said while the activity's progress is the file's (progressKey), else the original less the
      // remaining. Progress set again since the file (stale _msp_done) is progress as of the data date: P6's rule.
      const resume = a.status === 'IP' && a.proj.opts.resumeAfterActuals && !(a.row._msp_done && a.row._msp_done_of !== progressKey(a.row));
      const done = resume ? Math.max(0, Math.round((a.row._msp_done ? Number(a.row._msp_done) : (Number(a.row.target_drtn_hr_cnt) || 0) - a.dur / H) * H)) : 0;
      let floor = a.status === 'NS' ? a.proj.floor : resume ? a.cal.addWork(a.cal.nextWorkStart(a.as!), done) : a.proj.dd;
      // P6's Suspend / Resume (item 30): the remaining work of a suspended task or resource dependent activity starts no earlier than its Resume date (the time
      // between is non-work time for it); a Suspend date with no Resume date is ignored, as P6 ignores it
      if (a.status === 'IP' && (a.type === 'TT_Task' || a.type === 'TT_Rsrc')) {
        const sus = parseP6Date(a.row.suspend_date), res = parseP6Date(a.row.resume_date);
        if (sus != null && res != null && res > sus && res > floor) floor = res;
      }
      let raw = floor;
      let finDriver: number | null = null; // required finish from an FF/SF link, when it drives
      const applyLogic = a.status === 'NS' || a.proj.opts.logic !== 'override';
      if (applyLogic) {
        for (const r of a.preds) {
          if (r.pred && !isMain(r.pred)) continue;
          // (Retained Logic applies start links to the remaining work of in-progress activities too.)
          let t: number | null;
          if (!r.pred) { t = extStart(r); if (t == null) continue; t = lagAdd(t, r); }
          else t = predTime(r);
          if (r.type === 'FF' || r.type === 'SF') {
            // P6 6.x: a required finish at a period start becomes one minute into that period
            if (a.proj.opts.legacyMilestones && a.dur && a.cal.prevWorkEnd(t) !== t) t = a.cal.nextWorkStart(t) + 1;
            const rf = t;
            t = a.dur ? a.cal.subWork(t, a.dur) : t;
            if (t > raw) { raw = t; finDriver = rf; continue; }
          }
          if (t > raw) { raw = t; finDriver = null; }
        }
        const ext = parseP6Date(a.row.external_early_start_date);
        if (ext != null && !a.proj.opts.ignoreExternal && !a.preds.some((r) => !r.pred) && ext > raw) raw = ext;
      }
      let mand: number | null = null;
      // (a leveling's delay: of an activity not started, or of the remaining work of one in progress)
      const leveled = a.proj.opts.startFloor?.get(a.id);
      if (leveled != null && leveled > raw) raw = leveled;
      if (a.status === 'NS') {
        for (const [ty, c0] of cstr(a)) {
          // P6 6.x: a finish constraint on a period start means one minute into the period
          const c = a.proj.opts.legacyMilestones && /MEO|MANDFIN/.test(ty) && a.dur && a.cal.prevWorkEnd(c0) !== c0 ? a.cal.nextWorkStart(c0) + 1 : c0;
          if (ty === 'CS_MSO' || ty === 'CS_MSOA') raw = Math.max(raw, c);
          else if (ty === 'CS_MEO' || ty === 'CS_MEOA') raw = Math.max(raw, a.dur ? a.cal.subWork(c, a.dur) : c);
          else if (ty === 'CS_MANDSTART') mand = c;
          else if (ty === 'CS_MANDFIN') mand = a.dur ? a.cal.subWork(c, a.dur) : c;
        }
      }
      if (a.proj.opts.useExpectedFinish && a.row.expect_end_date) {
        const exp = parseP6Date(a.row.expect_end_date)!;
        const st = a.cal.nextWorkStart(mand ?? raw);
        // P6 recomputes remaining duration from the expected finish only when the remaining work starts at the
        // data date; otherwise the stored remaining duration (set when progress was last applied) is used.
        if (exp > st && st === a.cal.nextWorkStart(a.proj.dd)) a.dur = a.cal.workBetween(st, exp);
      }
      snapEarly(a, mand ?? raw, floor);
      // A link-required finish in a non-work gap is written as the next period start (same work instant) by P6 5-7
      // builds; P6 8+ does that only when the required finish is that period start, otherwise keeps the period end.
      if (!a.proj.opts.legacyMilestones && finDriver != null && mand == null && a.dur && a.type !== 'TT_FinMile' && finDriver > a.ef && (!a.proj.opts.modernBuild || a.cal.nextWorkStart(finDriver) === finDriver) && a.cal.workBetween(a.ef, finDriver) === 0 && a.fcal.workBetween(a.ef, finDriver) === 0) a.ef = a.cal.nextWorkStart(finDriver);
      if (mand != null) { a.es = mand; a.ef = a.dur ? a.cal.addWork(mand, a.dur) : mand; }
    }

    // Project finish (latest early finish) and late finish (Must Finish By or finish)
    for (const p of projects.values()) {
      let f = p.dd;
      for (const a of main) if (a.proj === p && a.status !== 'CO' && a.ef > f) f = a.ef;
      p.finish = f;
    }
    // P6 option "calculate float based on the finish date of: opened projects" (sched_use_project_end_date_for_float = N)
    let opened = -BIG;
    for (const p of projects.values()) if (p.opts.floatOnOpenedProjects && p.finish > opened) opened = p.finish;
    for (const p of projects.values()) {
      p.floatEnd = p.opts.floatOnOpenedProjects ? opened : p.finish;
      p.lateFinish = p.mfb ?? p.floatEnd;
    }

    // Backward pass
    for (let i = order.length - 1; i >= 0; i--) {
      const a = order[i];
      let raw = a.proj.lateFinish;
      let startBound = BIG; // latest start allowed by start-to-start / start-to-finish successors
      for (const r of a.succs) {
        if (!r.succ) {
          const ext = parseP6Date(a.row.external_late_end_date);
          if (ext != null && ext < raw) raw = ext;
          continue;
        }
        const s = r.succ;
        if (!isMain(s)) continue;
        // an in-progress predecessor has already used up the lag of its start links
        const base = r.type === 'FS' || r.type === 'SS' ? s.ls : s.lf;
        let t: number;
        if (a.status === 'CO') {
          // mirror of the forward pass: a completed activity pushed past the data date keeps the lag still to run
          const lc = lagCal(r), fin = r.type === 'FS' || r.type === 'FF';
          const left = a.ef > a.proj.dd && r.lag > 0 ? r.lag - Math.max(0, lc.workBetween(Math.min(fin ? a.af! : a.as!, a.proj.dd), a.proj.dd)) : 0;
          t = left > 0 ? lc.subWork(base, left) : base;
        }
        else if (a.status === 'IP' && (r.type === 'SS' || r.type === 'SF')) {
          const lc = lagCal(r);
          const left = r.lag - Math.max(0, lc.workBetween(Math.min(a.as!, a.proj.dd), a.proj.dd));
          t = left > 0 ? lc.subWork(base, left) : base;
        } else t = lagSub(base, r);
        if (r.type === 'SS' || r.type === 'SF') { if (t < startBound) startBound = t; t = a.dur ? a.cal.addWork(t, a.dur) : t; }
        if (t < raw) raw = t;
      }
      // links to projects outside the file: P6 stores their limit as the external late finish (often with no link row)
      const extLate = a.proj.opts.ignoreExternal ? null : parseP6Date(a.row.external_late_end_date);
      if (extLate != null && extLate < raw) raw = extLate;
      if (a.status === 'CO') { a.ls = a.lf = raw; continue; }
      let mand: number | null = null;
      if (a.status === 'NS') {
        for (const [ty, c] of cstr(a)) {
          if (ty === 'CS_MSO' || ty === 'CS_MSOB') raw = Math.min(raw, a.dur ? a.cal.addWork(c, a.dur) : c);
          else if (ty === 'CS_MEO' || ty === 'CS_MEOB') raw = Math.min(raw, c);
          else if (ty === 'CS_MANDSTART') mand = a.dur ? a.cal.addWork(c, a.dur) : c;
          else if (ty === 'CS_MANDFIN') mand = c;
        }
      }
      raw = mand ?? raw;
      // Mirror rule: a start milestone's late date at a period end (or in a gap) is one minute before the end.
      if (a.type === 'TT_Mile') a.ls = a.lf = a.proj.opts.legacyMilestones ? (a.cal.nextWorkStart(raw) === raw ? raw : a.cal.prevWorkEnd(raw) - 1) : a.cal.nextWorkStart(raw) === raw ? raw : a.cal.prevWorkEnd(raw);
      else if (a.type === 'TT_FinMile') a.ls = a.lf = a.cal.prevWorkEnd(raw);
      else {
        a.lf = mand ?? a.cal.prevWorkEnd(raw);
        a.ls = a.dur ? a.cal.subWork(a.lf, a.dur) : a.lf;
        // a start link's limit at the end of a workday is kept as written (same work instant as the next start)
        if (a.dur && startBound < a.ls && a.cal.workBetween(startBound, a.ls) === 0) a.ls = startBound;
        // P6: a task-dependent activity starts late no later than its longest assignment, and an assignment with
        // no units rate keeps the duration of its stored dates (it does not follow the activity's).
        if (a.type === 'TT_Task' && a.status === 'NS') for (const asg of asgByTask.get(a.row.task_id) ?? []) {
          if (Number(asg.remain_qty_per_hr || 0) > 0 || Number(asg.relag_drtn_hr_cnt || 0)) continue;
          const s0 = parseP6Date(asg.restart_date), f0 = parseP6Date(asg.reend_date);
          const d = asg.remain_drtn_hr_cnt ? Number(asg.remain_drtn_hr_cnt) * H : s0 != null && f0 != null ? a.cal.workBetween(s0, f0) : 0;
          if (d > a.dur) a.ls = Math.min(a.ls, a.cal.subWork(a.lf, d));
        }
      }
    }

    // Relationship slack, floats, ALAP
    const relSlack = (r: Rel): number => {
      const a = r.pred!, s = r.succ!;
      const from = predTime(r);
      const to = r.type === 'FS' || r.type === 'SS' ? (s.status === 'NS' ? s.es : s.es) : s.ef;
      const w = a.fcal.workBetween(from, to);
      return w < 0 ? s.cal.workBetween(from, to) : w; // a successor is late only by its own work time
    };
    for (const a of order) {
      if (a.status === 'CO') continue;
      const ef = a.proj.opts.floatType;
      const fin = a.fcal.workBetween(a.ef, a.lf), st = a.fcal.workBetween(a.es, a.ls);
      a.tf = ef === 'finish' ? fin : ef === 'start' ? st : Math.min(fin, st);
      let ff = BIG;
      for (const r of a.succs) {
        if (!r.succ || !isMain(r.succ)) continue; // completed successors count too (zero-length at their date)
        r.slack = relSlack(r);
        if (r.slack < ff) ff = r.slack;
      }
      // open end: free float to the project finish; P6 6.x builds stop at the end of the Must Finish By day if earlier
      const openEnd = a.proj.opts.legacyMilestones && a.proj.mfb != null ? Math.min(a.proj.floatEnd, a.cal.prevWorkEnd(Math.floor(a.proj.mfb / MIN_PER_DAY + 1) * MIN_PER_DAY)) : a.proj.floatEnd;
      a.ff = ff === BIG ? a.cal.workBetween(a.ef, openEnd) : ff;
      if (a.proj.opts.useExpectedFinish && a.row.expect_end_date) a.ff = 0; // P6: an expected finish pins the activity (no free float)
    }
    // As Late As Possible: from the end of the network backwards, finish at the latest time that does not delay
    // any successor's early dates (successors already final), never past the activity's own late finish.
    for (let i = order.length - 1; i >= 0; i--) {
      const a = order[i];
      // (not in a leveling: P6 ignores the constraint when it levels)
      if (a.proj.opts.startFloor || a.status === 'CO' || a.type === 'TT_LOE' || !cstr(a).some(([t]) => t === 'CS_ALAP')) continue;
      let ef = BIG; // successors limit it, not the late finish (negative float stays negative)
      for (const r of a.succs) {
        if (!r.succ || !isMain(r.succ)) continue; // completed successors count with their propagated dates
        const s = r.succ;
        let t = lagSub(r.type === 'FS' || r.type === 'SS' ? s.es : s.ef, r);
        if (r.type === 'SS' || r.type === 'SF') t = a.dur ? a.cal.addWork(t, a.dur) : t;
        if (t < ef) ef = t;
      }
      if (ef === BIG) ef = Math.min(a.lf, a.proj.floatEnd); // no successors: as late as the project's finish
      a.ff = 0; // ALAP uses up all free float
      if (ef <= a.ef || a.cal.workBetween(a.ef, ef) <= 0) continue;
      a.ef = ef = a.dur || a.type === 'TT_FinMile' ? a.cal.prevWorkEnd(ef) : ef; // a finish sits at the end of the last work period
      a.es = a.dur ? a.cal.subWork(ef, a.dur) : ef;
      a.ff = 0;
      const fin = a.fcal.workBetween(a.ef, a.lf), st = a.fcal.workBetween(a.es, a.ls);
      a.tf = a.proj.opts.floatType === 'finish' ? fin : a.proj.opts.floatType === 'start' ? st : Math.min(fin, st);
      for (const r of a.preds) {
        if (!r.pred || !isMain(r.pred) || r.pred.status === 'CO') continue;
        r.slack = relSlack(r);
        const p = r.pred;
        if (cstr(p).some(([t]) => t === 'CS_ALAP') || (p.proj.opts.useExpectedFinish && p.row.expect_end_date)) continue;
        let ff = BIG;
        for (const q of p.succs) if (q.succ && isMain(q.succ)) ff = Math.min(ff, q.slack === BIG ? relSlack(q) : q.slack);
        if (ff !== BIG) p.ff = ff;
      }
    }

    // Longest path: back from the latest-finishing activities along driving relationships
    for (const p of projects.values()) {
      const stack = main.filter((a) => a.proj === p && a.status !== 'CO' && a.ef === p.finish);
      while (stack.length) {
        const a = stack.pop()!;
        if (a.driving) continue;
        a.driving = true;
        for (const r of a.preds) if (r.pred && isMain(r.pred) && r.pred.status !== 'CO' && r.slack === 0) stack.push(r.pred);
      }
    }

    // Level of effort: spans from its predecessors to its successors. Two passes, so an LOE whose successor is another
    // LOE sees that LOE's dates.
    const loeDur = new Map<Act, number>(), loeDone = new Set<Act>();
    for (let pass = 0; pass < 2; pass++) for (const a of acts.values()) {
      if (!isMain(a) && a.status === 'CO') { a.es = a.ef = a.ls = a.lf = a.proj.dd; continue; }
      if (a.type !== 'TT_LOE' || a.status === 'CO') continue;
      let es = BIG, ef = -BIG, ls = BIG, lf = -BIG;
      const dur0 = loeDur.get(a) ?? a.dur; loeDur.set(a, dur0);
      for (const r of a.preds) {
        if (!r.pred || r.pred.type === 'TT_LOE' || r.pred.type === 'TT_WBS') continue;
        const p = r.pred;
        const e = lagAdd(r.type === 'FS' || r.type === 'FF' ? finishOf(p) : startOf(p), r);
        const l = lagAdd(r.type === 'FS' || r.type === 'FF' ? (p.status === 'CO' ? p.af! : p.lf) : (p.status === 'NS' ? p.ls : p.as!), r);
        if (r.type === 'SS' || r.type === 'FS') { es = Math.min(es, e); ls = Math.min(ls, l); } else { ef = Math.max(ef, e); lf = Math.max(lf, l); }
      }
      for (const r of a.succs) {
        if (!r.succ || r.succ.type === 'TT_WBS' || (r.succ.type === 'TT_LOE' && !loeDone.has(r.succ))) continue;
        const s = r.succ;
        const e = lagSub(r.type === 'FS' || r.type === 'SS' ? startOf(s) : finishOf(s), r);
        const l = lagSub(r.type === 'FS' || r.type === 'SS' ? (s.status === 'NS' ? s.ls : s.as!) : (s.status === 'CO' ? s.af! : s.lf), r);
        if (r.type === 'FF' || r.type === 'FS') { ef = Math.max(ef, e); lf = Math.max(lf, l); } else { es = Math.min(es, e); ls = Math.min(ls, l); }
      }
      const floor = a.proj.dd;
      if (es === BIG) { es = floor; ls = floor; }
      es = a.cal.nextWorkStart(Math.max(es, floor));
      ls = a.cal.nextWorkStart(Math.max(ls, floor));
      if (ef === -BIG) { ef = dur0 ? a.cal.addWork(es, dur0) : es; lf = dur0 ? a.cal.addWork(ls, dur0) : ls; }
      ef = a.cal.prevWorkEnd(ef);
      if (ef <= es) ef = dur0 ? a.cal.addWork(es, dur0) : es; // successors finishing before it starts: P6 keeps its own duration
      lf = a.cal.prevWorkEnd(lf);
      if (ls > lf) ls = lf; // a late start past the successor-driven late finish is pulled back to it
      if (a.status === 'IP') ls = a.cal.nextWorkStart(a.as!); // P6 reports an in-progress LOE's late start as its actual start (at work time)
      Object.assign(a, { es, ef, ls, lf });
      a.dur = a.cal.workBetween(es, ef);
      a.tf = a.cal.workBetween(ef, lf);
      a.ff = 0;
      loeDone.add(a);
    }

    // WBS summary activities span their WBS subtree
    const wbsParent = new Map(rows(db, 'PROJWBS').map((w) => [w.wbs_id, w.parent_wbs_id]));
    // open non-summary activities filed under each WBS node (at any depth), built once instead of per summary activity
    const byWbs = new Map<string, Act[]>();
    if ([...acts.values()].some((a) => a.type === 'TT_WBS')) for (const b of acts.values()) {
      if (b.type === 'TT_WBS' || b.status === 'CO') continue;
      // up the WBS to its root; a parent chain that loops back (P6 does not allow one) stops at the first node seen again, with no count
      for (let w: string | undefined = b.row.wbs_id, seen = new Set<string>(); w && !seen.has(w); seen.add(w), w = wbsParent.get(w)) { let l = byWbs.get(w); if (!l) byWbs.set(w, (l = [])); l.push(b); }
    }
    for (const a of acts.values()) {
      if (a.type !== 'TT_WBS') continue;
      const kids = (byWbs.get(a.row.wbs_id) ?? []).filter((b) => b !== a && b.proj === a.proj);
      const openEnd = a.proj.floatEnd;
      if (!kids.length) { a.es = a.ef = a.ls = a.lf = a.cal.nextWorkStart(a.proj.dd); a.dur = 0; a.tf = 0; }
      else {
        a.es = kids.reduce((x, k) => Math.min(x, k.es), BIG); a.ef = kids.reduce((x, k) => Math.max(x, k.ef), -BIG);
        a.ls = kids.reduce((x, k) => Math.min(x, k.ls), BIG); a.lf = kids.reduce((x, k) => Math.max(x, k.lf), -BIG);
        a.dur = a.cal.workBetween(a.es, a.ef);
        a.tf = a.cal.workBetween(a.ef, a.lf);
      }
      // free float from its own successors, else open-end rule, like any other activity
      let wff = BIG;
      for (const r of a.succs) if (r.succ && isMain(r.succ)) {
        const w = a.cal.workBetween(lagAdd(r.type === 'FS' || r.type === 'FF' ? a.ef : a.es, r), r.type === 'FS' || r.type === 'SS' ? r.succ.es : r.succ.ef);
        if (w > 0) wff = Math.min(wff, w); // P6 skips links the summary's own span already reaches or overruns
      }
      a.ff = wff === BIG ? a.cal.workBetween(a.ef, a.proj.opts.legacyMilestones && a.proj.mfb != null && !kids.length ? a.cal.prevWorkEnd(Math.floor(a.proj.mfb / MIN_PER_DAY + 1) * MIN_PER_DAY) : openEnd) : wff;
      if (a.status === 'CO') a.status = 'IP';
    }

  } catch (e) {
    if (!(e instanceof CalendarHorizonError)) throw e;
    findings.push({ severity: 'error', code: 'SCHED_CALENDAR', message: `Not scheduled: ${noWorkTimeText(calendarsWithNoWork(db), db)}. Nothing was changed.`, p6: 'P6 cannot schedule activities on a calendar without work time.' });
    return { ok: false, log: '', findings, stats: emptyStats, projects: {} };
  }

  // Write back (every change the scheduler makes to the database is in this block; a dry run skips it all)
  const put = sink ?? ((r: Row, v: Row) => { Object.assign(r, v); });
  if (!sink) {
    const T = table(db, 'TASK');
    for (const f of ['early_start_date', 'early_end_date', 'late_start_date', 'late_end_date', 'restart_date', 'reend_date', 'rem_late_start_date', 'rem_late_end_date', 'total_float_hr_cnt', 'free_float_hr_cnt', 'driving_path_flag', 'target_start_date', 'target_end_date', 'remain_drtn_hr_cnt']) addField(T, f);
  }
  const stats: ScheduleStats = { activities: acts.size, relationships: rels.length, notStarted: 0, inProgress: 0, completed: 0, finish: null, dataDate: null };
  for (const a of acts.values()) {
    const r = a.row;
    if (a.status === 'CO') {
      stats.completed++;
      put(r, {
        early_start_date: formatP6Date(a.es), early_end_date: formatP6Date(a.ef),
        late_start_date: formatP6Date(a.ls), late_end_date: formatP6Date(a.lf),
        restart_date: '', reend_date: '', rem_late_start_date: '', rem_late_end_date: '',
        total_float_hr_cnt: '', free_float_hr_cnt: '', driving_path_flag: 'N',
      });
      continue;
    }
    a.status === 'NS' ? stats.notStarted++ : stats.inProgress++;
    const es = formatP6Date(a.es), ef = formatP6Date(a.ef), ls = formatP6Date(a.ls), lf = formatP6Date(a.lf);
    put(r, {
      early_start_date: es, early_end_date: ef, late_start_date: ls, late_end_date: lf,
      restart_date: es, reend_date: ef, rem_late_start_date: ls, rem_late_end_date: lf,
      total_float_hr_cnt: a.tf == null ? '' : p6num(a.tf / H), free_float_hr_cnt: a.ff == null ? '' : p6num(a.ff / H),
      driving_path_flag: a.driving ? 'Y' : 'N',
    });
    if (a.status === 'NS') put(r, { target_start_date: es, target_end_date: ef });
    if (a.type === 'TT_LOE' || a.type === 'TT_WBS') {
      put(r, { remain_drtn_hr_cnt: p6num(a.dur / H) });
      if (a.status === 'NS') put(r, { target_drtn_hr_cnt: p6num(a.dur / H) });
    }
  }
  const P = table(db, 'PROJECT');
  if (!sink) { addField(P, 'scd_end_date'); addField(P, 'last_recalc_date'); }
  const out: ScheduleResult['projects'] = {};
  for (const p of projects.values()) {
    if (!sink) {
      p.row.scd_end_date = formatP6Date(p.finish);
      p.row.last_recalc_date = formatP6Date(p.dd);
      if (assumedDd.has(p.id)) { addField(P, '_dd_assumed'); p.row._dd_assumed = p.row.last_recalc_date; } else if (p.row._dd_assumed) p.row._dd_assumed = ''; // (the planned start stood in for the data date: said by every tool until a data date is given)
    }
    out[p.id] = { finish: p.finish, dataDate: p.dd };
    stats.finish = Math.max(stats.finish ?? 0, p.finish);
    stats.dataDate = stats.dataDate == null ? p.dd : Math.min(stats.dataDate, p.dd);
  }

  // Schedule log warnings (like SCHEDLOG)
  const ddText = (a: Act) => formatP6Date(a.proj.dd).slice(0, 16);
  for (const a of order) {
    if (a.status === 'CO') {
      // an actual date later than the data date is reported for completed activities too
      if (a.as != null && a.as > a.proj.dd || a.af != null && a.af > a.proj.dd) findings.push(actualAfterDd(a, ddText(a)));
      continue;
    }
    if (!a.preds.length) findings.push({ severity: 'info', code: 'OPEN_START', key: a.code, message: `${a.code} has no predecessors.`, p6: 'Listed in the schedule log under "Activities without predecessors".' });
    if (!a.succs.length) findings.push({ severity: 'info', code: 'OPEN_FINISH', key: a.code, message: `${a.code} has no successors.`, p6: 'Listed in the schedule log under "Activities without successors".' });
    if (a.status === 'IP') for (const r of a.preds) if (r.pred && r.type === 'FS' && r.pred.status !== 'CO') findings.push({ severity: 'warning', code: 'OUT_OF_SEQUENCE', key: a.code, message: outOfSequence(a.code, r.pred.code), p6: 'Listed in the schedule log under "Out of sequence activities".' });
    if (a.tf != null && a.tf < 0) { const d = minutesToDays(a.tf, a.fcal.hoursPerDay()); findings.push({ severity: 'info', code: 'NEGATIVE_FLOAT', key: a.code, message: `${a.code} has ${d === 0 ? 'negative total float of less than 0.01 day' : `${daysText(d)} of total float`}.`, p6: 'P6 schedules it with negative float (constraint or Must Finish By violated).' }); }
    for (const [ty, c] of cstr(a)) {
      if ((ty === 'CS_MSO' || ty === 'CS_MSOB') && laterInWork(a.cal, a.es, c)) findings.push({ severity: 'warning', code: 'CONSTRAINT_VIOLATED', key: a.code, message: `${a.code}: ${cstrName(ty)} ${formatP6Date(c).slice(0, 16)} is not met (scheduled start ${formatP6Date(a.es).slice(0, 16)}).`, p6: 'Listed in the schedule log under "Constraints violated".' });
      if ((ty === 'CS_MEO' || ty === 'CS_MEOB') && laterInWork(a.cal, a.ef, c)) findings.push({ severity: 'warning', code: 'CONSTRAINT_VIOLATED', key: a.code, message: `${a.code}: ${cstrName(ty)} ${formatP6Date(c).slice(0, 16)} is not met (scheduled finish ${formatP6Date(a.ef).slice(0, 16)}).`, p6: 'Listed in the schedule log under "Constraints violated".' });
    }
    if (a.as != null && a.as > a.proj.dd || a.af != null && a.af > a.proj.dd) findings.push(actualAfterDd(a, ddText(a)));
  }

  // multiple float paths, for the projects with the option on (written after the dates they are read from)
  if (!sink) for (const p of projects.values()) if (p.opts.floatPaths?.enabled) writeFloatPaths(db, [p.id], computeFloatPaths(db, [p.id], p.opts.floatPaths).assign);

  const first = [...projects.values()][0];
  const log = buildScheduleLog({ projects: [...projects.values()].map((p) => p.row), dataDate: first.dd, opts: first.opts, findings, stats, acts: order.map((a) => ({ code: a.code, name: a.row.task_name })) });
  return { ok: true, log, findings, stats, projects: out, loops, broken: broken.map((r) => r.row) };
}

/**
 * Relationship free float in work minutes, judged from the stored dates (no rescheduling): the successor's early date
 * less the predecessor's date plus lag (lag on the project's relationship-lag calendar, slack on the predecessor's
 * calendar like the scheduler; resource calendars of resource dependent activities are not considered). 0 = driving; within a minute counts as 0 (P6 stores some milestones at hh:01).
 * null when it cannot be judged: an activity unscheduled, or the successor end it ties to has already happened.
 */
export function relationshipFloat(db: Db, ctx: { taskById: Map<string, Row>; proj: Map<string, Row> }): (r: Row) => number | null {
  const cals = calendarResolver(db, []), sameName = sameNameProjectCals(db);
  const calOf = (t: Row) => cals.get(sameName.get(t.proj_id + '|' + t.clndr_id) ?? t.clndr_id) ?? cals.fallback(ctx.proj.get(t.proj_id)?.clndr_id);
  const lagKind = new Map<string, LagCalendar>();
  return (r) => {
    const a = ctx.taskById.get(r.pred_task_id), b = ctx.taskById.get(r.task_id);
    const toFinish = r.pred_type === 'PR_FF' || r.pred_type === 'PR_SF';
    if (!a || !b || b.act_end_date || (!toFinish && b.act_start_date)) return null;
    const from = parseP6Date(r.pred_type === 'PR_SS' || r.pred_type === 'PR_SF' ? a.act_start_date || a.early_start_date : a.act_end_date || a.early_end_date);
    const to = parseP6Date(toFinish ? b.early_end_date : b.early_start_date || b.restart_date);
    if (from == null || to == null) return null;
    const proj = ctx.proj.get(b.proj_id);
    let kind = lagKind.get(b.proj_id);
    if (!kind) lagKind.set(b.proj_id, (kind = proj ? optionsFor(db, proj).lagCalendar : 'predecessor'));
    const lagCal = kind === 'successor' ? calOf(b) : kind === '24h' ? WorkCalendar.continuous() : kind === 'project' ? cals.fallback(proj?.clndr_id) : calOf(a);
    const lag = Number(r.lag_hr_cnt || 0) * 60;
    const ff = calOf(a).workBetween(lag ? lagCal.addWork(from, lag) : from, to);
    return Math.abs(ff) <= 1 ? 0 : ff;
  };
}
