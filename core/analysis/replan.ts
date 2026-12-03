// A delay event run twice (item 39, owner 2026-12-03): AS PLANNED — the event on the plan, the plan's own order kept, the work waits for
// it — and RE-PLANNED — the event on the plan, then the soft links (the sequencing choices, not the physical needs) among the work not yet
// started released and that work ordered again within its resources and its hard links, as a site team works around a delay ("move the
// crew to the east elevation"). Both runs end with the same last step, so the two finishes compare like for like: before the project
// starts, levelling in the schedule reasoner's order (the plan's order: the reasoner's on the schedule as it stands; the re-plan's: the
// reasoner's again on the disrupted remainder); once it is under way, levelling with the project's own leveling priorities (owner, D4:
// "almost always they stick with baseline and only rework around delays"). Every run is on a copy that is rolled back: nothing is kept.
// evaluate {scenarios, replan} in the MCP server; each scenario is one event (its overrides: edit operations).
import { rows, type Db, type Row } from '../db.ts';
import { formatP6Date, parseP6Date } from '../dates.ts';
import { applyOps } from '../project/ops.ts';
import { realOf, removeWhere } from '../journal.ts';
import { calendarResolver, relationshipFloat, scheduleProjects } from '../schedule/cpm.ts';
import { levelResources } from '../level/level.ts';
import { batchData, onScratch, type KeptScenario, type RowStore, type Scenario } from './batch.ts';
import { buildInstance, decode, reasonerOutput, ReasonerBadAnswer, type HrmInstance, type Infer } from './hrm.ts';
import { reasonerRefusal } from './whiq-fields.ts';
import { isLoe, isWbs, type Tick } from './common.ts';

/** One activity of the chain that drives a run's finish: `after` says what its start waits on — "logic" (a relationship), "crew <resource>"
 *  (the crew it shares with the activity before it in the chain: levelling placed it after that one), "progress" (it has started), or
 *  "start" (the data date, a constraint, or the project's start). Dates as the run ends with them; `*_before` as the plan has them. */
export interface ChainStep { id: string; name: string; start: string | null; finish: string | null; start_before: string | null; finish_before: string | null; after: string }
/** A milestone of the caller's (a sectional completion) in a run: its finish and its slip against the plan. (No slip "once worked around"
 *  for a milestone: each re-plan orders the work for the project's finish, so a section's place can change from one re-plan to the next,
 *  and two re-plans' milestones do not compare like for like.) */
export interface MilestoneRun { id: string; finish: string | null; delta_days: number | null }
export interface ReplanRun { finish: string | null; delta_days: number | null; driving: ChainStep[]; milestones?: MilestoneRun[] }
/** A released link the re-plan went against: the successor starts (or finishes) before the link would let it. */
export interface BrokenLink { pred: string; succ: string; type: string }
export interface ReplanRow {
  name: string; ok: boolean; error?: string;
  as_planned?: ReplanRun;
  /** event_days: the slip the event still causes once worked around — the re-planned finish against the plan re-planned with no event
   *  (so what releasing the soft links gains on its own is not counted as the workaround's) */
  replanned?: ReplanRun & { event_days: number | null; released: number; broken: BrokenLink[]; sequence: Sequence };
  /** the as-planned slip less the event's slip once worked around (event_days), in working days of the project calendar: what the
   *  workaround absorbs (45 days as planned, 5 worked around: 40) */
  recovered_days?: number | null;
}
/** The order the re-plan levelled the work in: the plan's own (the work goes out of sequence only where the crews allow), or a new one —
 *  the schedule reasoner's of the disrupted remainder before the project starts, the project's leveling priorities once under way. The
 *  re-plan is the one of the two that finishes first (the plan's on a tie): a site re-sequences only when it gains by it. */
export type Sequence = 'plan' | 'reasoner' | 'priorities';
export interface ReplanOptions {
  /** is the link from pred to succ (task ids) soft: a sequencing choice the site may change */
  soft: (pred: string, succ: string) => boolean;
  /** the soft links as the caller gave them (for the kept file's fingerprint) */
  spec: unknown;
  /** the milestones to follow besides the project's finish (task ids): each run gives each one's finish and slip */
  milestones?: string[];
  infer: Infer; hoursPerDay?: number; tick?: Tick; store?: RowStore;
  /** each finished scenario row, as it is done */ onRow?: (row: ReplanRow) => void;
}

const OK_MIN = 1; // (minutes: the same "drives" tolerance as relationshipFloat's)
const at = (t: Row) => [t.act_start_date || t.restart_date || t.early_start_date || null, t.act_end_date || t.reend_date || t.early_end_date || null].map((v) => (v ? String(v).slice(0, 16) : null)) as [string | null, string | null];

/** The order the schedule reasoner places the instance's activities in (task ids, first placed first); null when no activity uses a resource
 *  with a Max Units/Time limit (nothing to order: the work runs as early as the logic allows). */
export async function reasonerOrder(inst: HrmInstance, infer: Infer, tick?: Tick): Promise<string[] | null> {
  if (!inst.acts.some((a) => a.crewSize > 0)) return null;
  const out = await reasonerOutput(inst, infer, tick);
  const best = await decode(inst, out, { tick });
  return inst.acts.map((a, i) => [a.task.task_id as string, best.prio[i]] as const).sort((x, y) => y[1] - x[1]).map(([id]) => id);
}

/** The reasoner's instance of a copy, with each activity's row copied (the copy is rolled back while the reasoner reads it). */
const instanceOn = (d: Db, projIds: string[], hpd: number): HrmInstance => { const inst = buildInstance(d, projIds, { hoursPerDay: hpd }); for (const a of inst.acts) a.task = { ...a.task }; return inst; };

/** Delete the soft links whose successor has not started; the deleted rows. */
function release(d: Db, projIds: string[], soft: ReplanOptions['soft']): Row[] {
  const open = new Set(projIds), task = new Map(rows(d, 'TASK').filter((t) => open.has(t.proj_id)).map((t) => [t.task_id, t]));
  const T = d.tables.TASKPRED;
  if (!T) return [];
  const drop = new Set<Row>();
  for (const r of realOf(T.rows)) { const s = task.get(r.task_id); if (s && task.has(r.pred_task_id) && !s.act_start_date && !s.act_end_date && soft(r.pred_task_id, r.task_id)) drop.add(r); }
  // (in place, through the copy's journal, so the rollback puts them back; removeWhere may ask about a row twice)
  if (drop.size) removeWhere(T.rows, (r) => drop.has(r));
  return [...drop].map((r) => ({ ...r }));
}

/** The activities that drive the run's finish: driving relationships walked back from the activity that finishes last, and, where none
 *  drives an activity that levelling held back, the activity whose finish frees its crew. The activities whose dates the run moved against
 *  the plan (`plan`), in order of start. */
function drivingChain(d: Db, projIds: string[], plan: Map<string, [string | null, string | null]> | null): ChainStep[] {
  const open = new Set(projIds);
  const T = rows(d, 'TASK').filter((t) => open.has(t.proj_id) && !isWbs(t));
  // the dates the run ends with (leveled dates where it leveled) in the fields relationshipFloat reads
  const view = new Map<string, Row>(T.map((t) => [t.task_id, { ...t, early_start_date: t.restart_date || t.early_start_date, early_end_date: t.reend_date || t.early_end_date }]));
  const proj = new Map(rows(d, 'PROJECT').map((p) => [p.proj_id, p]));
  const rf = relationshipFloat(d, { taskById: view, proj });
  const cals = calendarResolver(d, []), calOf = (t: Row) => cals.get(t.clndr_id) ?? cals.fallback(proj.get(t.proj_id)?.clndr_id);
  const preds = new Map<string, Row[]>(), hasSucc = new Set<string>();
  for (const r of rows(d, 'TASKPRED')) if (view.has(r.task_id) && view.has(r.pred_task_id)) { (preds.get(r.task_id) ?? preds.set(r.task_id, []).get(r.task_id)!).push(r); hasSucc.add(r.pred_task_id); }
  // the crews levelling places: resources with a Max Units/Time limit, leveled, not materials
  const rsrc = new Map(rows(d, 'RSRC').map((r) => [r.rsrc_id, r]));
  const rated = new Set(rows(d, 'RSRCRATE').filter((x) => Number(x.max_qty_per_hr) > 0).map((x) => x.rsrc_id));
  const limited = new Set([...rsrc.values()].filter((r) => (Number(r.max_qty_per_hr) > 0 || rated.has(r.rsrc_id)) && r.rsrc_type !== 'RT_Mat' && r.level_flag !== 'N').map((r) => r.rsrc_id));
  const crewsOf = new Map<string, string[]>(), usersOf = new Map<string, string[]>();
  for (const a of rows(d, 'TASKRSRC')) if (view.has(a.task_id) && limited.has(a.rsrc_id)) { (crewsOf.get(a.task_id) ?? crewsOf.set(a.task_id, []).get(a.task_id)!).push(a.rsrc_id); (usersOf.get(a.rsrc_id) ?? usersOf.set(a.rsrc_id, []).get(a.rsrc_id)!).push(a.task_id); }
  const fin = (t: Row) => parseP6Date(t.act_end_date || t.early_end_date), st = (t: Row) => parseP6Date(t.act_start_date || t.early_start_date);
  let end: Row | null = null;
  for (const t of view.values()) { const f = fin(t); if (!isLoe(t) && f != null && (end == null || f > fin(end)! || (f === fin(end) && hasSucc.has(end.task_id) && !hasSucc.has(t.task_id)))) end = t; }
  if (!end) return [];
  const steps: (ChainStep & { _s: number })[] = [], seen = new Set<string>(), stack: Row[] = [end];
  while (stack.length) {
    const t = stack.pop()!;
    if (seen.has(t.task_id) || t.act_end_date) continue;
    seen.add(t.task_id);
    let after = 'start';
    const drivers = (preds.get(t.task_id) ?? []).map((r) => [r, view.get(r.pred_task_id)!] as const).filter(([r, p]) => !isLoe(p) && rf(r) === 0);
    if (drivers.length) { after = 'logic'; for (const [, p] of drivers) stack.push(p); }
    else if (t.act_start_date) after = 'progress';
    else {
      // held back by its crew: the activity sharing a leveled resource whose finish is its start
      const s = st(t);
      for (const id of s == null ? [] : crewsOf.get(t.task_id) ?? []) {
        const s0 = s as number;
        const by = (usersOf.get(id) ?? []).map((x) => view.get(x)!).filter((u) => { const f = fin(u); return u.task_id !== t.task_id && f != null && f <= s0 && calOf(t).workBetween(f, s0) <= OK_MIN; });
        if (by.length) { after = `crew ${rsrc.get(id)!.rsrc_short_name}`; for (const u of by) stack.push(u); break; }
      }
    }
    const now = at(t), was = plan ? plan.get(t.task_id) ?? [null, null] : now;
    if (plan && now[0] === was[0] && now[1] === was[1]) continue;
    steps.push({ id: t.task_code, name: t.task_name, start: now[0], finish: now[1], start_before: was[0], finish_before: was[1], after, _s: st(t) ?? 0 });
  }
  return steps.sort((x, y) => x._s - y._s || String(x.finish).localeCompare(String(y.finish))).map(({ _s, ...x }) => x);
}

/** A run: the event, the released soft links (re-planned only), the calculation, the leveling in `order` (none: the project's leveling
 *  priorities). Its finish, every activity's dates, and what stopped it. */
function run(d: Db, projIds: string[], ops: unknown[], hpd: number, order: string[] | null | undefined, soft: ReplanOptions['soft'] | null) {
  const r = applyOps(d, ops, { hoursPerDay: hpd, calendarDays: true });
  if (!r.ok) return { ok: false as const, error: `operation ${r.error!.index + 1}: ${r.error!.message.replace(/\.$/, '')}` };
  const released = soft ? release(d, projIds, soft) : [];
  const s = scheduleProjects(d, projIds, {});
  if (!s.ok) return { ok: false as const, error: s.findings.filter((f) => f.severity === 'error').map((f) => f.message).join(' ') || 'the schedule could not be calculated' };
  const lv = levelResources(d, projIds, { justScheduled: true, ...(order ? { first: order } : {}) });
  if (lv.refused) return { ok: false as const, error: `the leveling was not run: ${lv.refused}` };
  const open = new Set(projIds);
  const T = rows(d, 'TASK').filter((t) => open.has(t.proj_id) && !isWbs(t));
  let finish: number | null = null;
  for (const t of T) { const f = parseP6Date(t.act_end_date || t.reend_date || t.early_end_date); if (f != null && (finish == null || f > finish)) finish = f; }
  return { ok: true as const, finish, dates: new Map(T.map((t) => [t.task_id, at(t)])), released, d };
}

export async function evaluateReplan(db: Db, projIds: string[], scenarios: Scenario[], o: ReplanOptions) {
  const hpd = o.hoursPerDay ?? 8;
  // the plan's order: before the project starts, the reasoner's on the schedule as it stands (each scenario's re-plan is ordered by it
  // again); under way, the project's leveling priorities for both runs
  const inProgress = reasonerRefusal(db, projIds) != null;
  let planOrder: string[] | null = null;
  try { if (!inProgress) planOrder = await reasonerOrder(instanceOn(db, projIds, hpd), o.infer, o.tick ? (k, n, say) => o.tick!(k, n, `the plan's order: ${say}`) : undefined); }
  catch (e) { if (e instanceof ReasonerBadAnswer) return { ok: false as const, error: { code: 'reasoner_failed', message: e.message } }; throw e; }
  // (the plan's own driving chain, every activity of it: what an event must reach to move the finish)
  const base = onScratch(db, (d) => { const x = run(d, projIds, [], hpd, planOrder, null); return x.ok ? { ok: true as const, finish: x.finish, dates: x.dates, driving: drivingChain(d, projIds, null) } : x; });
  if (!base.ok) return { ok: false as const, error: { code: 'schedule_failed', message: `The plan as it stands cannot be run: ${base.error}.` } };
  const open = new Set(projIds), task = new Map(rows(db, 'TASK').filter((t) => open.has(t.proj_id)).map((t) => [t.task_id, t]));
  // the plan's own order for a re-plan that keeps it: the reasoner's (before the project starts), or the order the plan's leveling placed
  // the remaining work in (under way); null: nothing to order
  const keepOrder = !inProgress ? planOrder : [...base.dates].filter(([id]) => !task.get(id)?.act_end_date).sort((x, y) => String(x[1][0]).localeCompare(String(y[1][0]))).map(([id]) => id);
  // the new order of a run with these operations: before the project starts, the reasoner's on the remainder with the soft links
  // released; under way, the project's leveling priorities (null)
  const newOrder = async (ops: unknown[], tick?: Tick): Promise<{ order: string[] | null; sequence: Sequence } | null> => {
    if (inProgress) return { order: null, sequence: 'priorities' };
    if (!planOrder) return null; // (no crew with a limit: nothing orders the work, the plan's order is the only one)
    const inst = onScratch(db, (d) => { const r = applyOps(d, ops, { hoursPerDay: hpd, calendarDays: true }); if (!r.ok) return null; release(d, projIds, o.soft); return instanceOn(d, projIds, hpd); });
    return inst ? { order: await reasonerOrder(inst, o.infer, tick), sequence: 'reasoner' } : null;
  };
  // a re-plan: the soft links released, levelled in the plan's order and in the new one; the earlier finish (the plan's on a tie)
  const replan = async <T extends { ok: boolean; finish?: number | null }>(ops: unknown[], go: (order: string[] | null) => T, tick?: Tick): Promise<(T & { sequence: Sequence })> => {
    const kept = go(keepOrder);
    const alt = kept.ok ? await newOrder(ops, tick) : null;
    if (!alt) return { ...kept, sequence: 'plan' };
    const other = go(alt.order);
    if (!other.ok) return { ...other, sequence: alt.sequence };
    return other.finish != null && kept.finish != null && other.finish < kept.finish ? { ...other, sequence: alt.sequence } : { ...kept, sequence: 'plan' };
  };
  // the plan re-planned with no event: what releasing the soft links gains on its own (part of every re-plan's gain is this)
  let free: number | null = null, freeDates: Map<string, [string | null, string | null]> | null = null;
  try {
    const x = await replan([], (order) => onScratch(db, (d) => { const r = run(d, projIds, [], hpd, order, o.soft); return r.ok ? { ok: true as const, finish: r.finish, dates: r.dates } : r; }), o.tick ? (k, n, say) => o.tick!(k, n, `the plan re-planned with no event: ${say}`) : undefined);
    free = x.ok ? x.finish ?? null : null;
    freeDates = x.ok && 'dates' in x ? x.dates : null;
  } catch (e) { if (e instanceof ReasonerBadAnswer) return { ok: false as const, error: { code: 'reasoner_failed', message: e.message } }; throw e; }
  const p0 = rows(db, 'PROJECT').find((p) => p.proj_id === projIds[0]);
  const cal = calendarResolver(db, []).fallback(p0?.clndr_id ?? '');
  // (working days of the project calendar, later positive; never -0)
  const r2 = (v: number) => Math.round(v * 100) / 100 || 0;
  const days = (a: number | null, b: number | null) => (a == null || b == null ? null : r2((a <= b ? cal.workBetween(a, b) : -cal.workBetween(b, a)) / 60 / (cal.hoursPerDay() || hpd)));
  // the caller's milestones in a run's dates (its finish, as P6 shows it: actual, else remaining, else early)
  const codeOf = new Map(rows(db, 'TASK').map((t) => [t.task_id, t.task_code as string]));
  const mFin = (dates: Map<string, [string | null, string | null]>, id: string) => parseP6Date(dates.get(id)?.[1] ?? '') ?? null;
  const ms = o.milestones ?? [];
  const iso = (v: number | null) => (v != null ? formatP6Date(v) : null);
  // the soft links of the plan as it stands whose successor uses no crew with a limit: nothing holds that work back once released
  const crewed = new Set(buildInstance(db, projIds, { hoursPerDay: hpd }).acts.filter((a) => a.crewSize > 0).map((a) => a.task.task_id));
  let softLinks = 0, uncrewed = 0;
  // (and the activities every predecessor of which is released: once released they can start at the data date)
  const held = new Set<string>(), freed = new Set<string>();
  for (const r of rows(db, 'TASKPRED')) {
    const s = task.get(r.task_id);
    if (!s || !task.has(r.pred_task_id)) continue;
    if (s.act_start_date || s.act_end_date || !o.soft(r.pred_task_id, r.task_id)) { held.add(r.task_id); continue; }
    softLinks++; freed.add(r.task_id); if (!crewed.has(r.task_id)) uncrewed++;
  }
  const orphaned = [...freed].filter((id) => !held.has(id)).map((id) => task.get(id)!.task_code as string);

  const results: ReplanRow[] = [];
  const store = o.store;
  let redone = 0;
  if (store) {
    const inputs = { format: 'replan-1', projIds, scenarios, soft: o.spec, hpd, inProgress, ...batchData(db, projIds, scenarios) };
    for (const k of await store.open(inputs)) {
      const row = k?.row as unknown as ReplanRow;
      // (a damaged one, and what follows it, are done again)
      if (k?.i !== results.length || results.length >= scenarios.length || !row || typeof row !== 'object' || (row.ok && (!row.as_planned || !row.replanned))) break;
      results.push(row); o.onRow?.(row);
    }
    redone = store.resumeAt(results.length);
  }
  const resumed = results.length;
  let cancelled = false, failed: Error | null = null;
  const isCancel = (e: unknown) => (e as { code?: unknown })?.code === 'cancelled';
  try {
    for (const [i, sc] of scenarios.entries()) {
      if (i < resumed) continue;
      const name = sc.name || `scenario ${i + 1}`;
      const tick = o.tick ? (say: string) => o.tick!(i, scenarios.length, `scenario ${i + 1} of ${scenarios.length} (${name})${say ? `: ${say}` : ''}`) : null;
      let row: ReplanRow;
      try {
        await tick?.('');
        const plan = base.dates;
        const one = (soft: boolean, order: string[] | null) => onScratch(db, (d) => {
          const x = run(d, projIds, sc.overrides ?? [], hpd, order, soft ? o.soft : null);
          if (!x.ok) return x;
          // a released link the re-plan went against: relationship free float below zero on the re-planned dates, were it kept
          let broken: BrokenLink[] = [];
          if (soft && x.released.length) {
            const T = rows(d, 'TASK'), view = new Map<string, Row>(T.map((t) => [t.task_id, { ...t, early_start_date: t.restart_date || t.early_start_date, early_end_date: t.reend_date || t.early_end_date }]));
            const rf = relationshipFloat(d, { taskById: view, proj: new Map(rows(d, 'PROJECT').map((p) => [p.proj_id, p])) });
            broken = x.released.filter((r) => (rf(r) ?? 0) < 0).map((r) => ({ pred: view.get(r.pred_task_id)!.task_code, succ: view.get(r.task_id)!.task_code, type: String(r.pred_type ?? 'PR_FS').replace(/^PR_/, '') }));
          }
          return { ok: true as const, finish: x.finish, dates: x.dates, released: x.released.length, broken, driving: drivingChain(d, projIds, plan) };
        });
        const asPlanned = one(false, planOrder);
        if (!asPlanned.ok) row = { name, ok: false, error: `Scenario ${name} not run: ${asPlanned.error.replace(/\.$/, '')}.` };
        else {
          const re = await replan(sc.overrides ?? [], (order) => one(true, order), tick ? (_k, _n, say) => tick(`re-planning: ${say}`) : undefined);
          if (!re.ok) row = { name, ok: false, error: `Scenario ${name}: the re-plan could not be run: ${re.error.replace(/\.$/, '')}.` };
          else {
            const a = days(base.finish, asPlanned.finish), b = days(base.finish, re.finish), ev = days(free, re.finish);
            const msAs = ms.map((id) => ({ id: codeOf.get(id)!, finish: iso(mFin(asPlanned.dates, id)), delta_days: days(mFin(base.dates, id), mFin(asPlanned.dates, id)) }));
            const msRe = ms.map((id) => ({ id: codeOf.get(id)!, finish: iso(mFin(re.dates, id)), delta_days: days(mFin(base.dates, id), mFin(re.dates, id)) }));
            row = { name, ok: true,
              as_planned: { finish: iso(asPlanned.finish), delta_days: a, driving: asPlanned.driving, ...(ms.length ? { milestones: msAs } : {}) },
              replanned: { finish: iso(re.finish), delta_days: b, event_days: ev, sequence: re.sequence, released: re.released, broken: re.broken, driving: re.driving, ...(ms.length ? { milestones: msRe } : {}) },
              recovered_days: a == null || ev == null ? null : r2(a - ev) };
          }
        }
      } catch (e) {
        if (isCancel(e)) { if (results.length) { cancelled = true; break; } throw e; }
        if (e instanceof ReasonerBadAnswer) throw e;
        row = { name, ok: false, error: `Scenario ${name} not run: ${String((e as Error)?.message ?? e).replace(/\.$/, '')}.` };
      }
      try { store?.add({ i, row: row as unknown as KeptScenario['row'], changed: null }); } catch (e) { failed = e as Error; break; }
      results.push(row); o.onRow?.(row);
    }
  } catch (e) {
    store?.stop(results.length);
    if (e instanceof ReasonerBadAnswer) return { ok: false as const, error: { code: 'reasoner_failed', message: e.message } };
    throw e;
  }
  if (failed && !results.length) { store?.stop(0); throw failed; }
  const stopped = cancelled ? 'cancelled' as const : failed ? 'failed' as const : null;
  const kept = stopped ? store?.stop(results.length) ?? null : null;
  const keptNote = !stopped && store ? store.finish() : undefined;
  return { ok: true as const,
    base: { finish: iso(base.finish), driving: base.driving, replanned_finish: iso(free), replanned_delta_days: days(base.finish, free),
      ...(ms.length ? { milestones: ms.map((id) => ({ id: codeOf.get(id)!, finish: iso(mFin(base.dates, id)), replanned_finish: iso(freeDates ? mFin(freeDates, id) : null) })) } : {}), replanned_by: inProgress ? 'levelling' as const : planOrder ? 'reasoner' as const : 'logic' as const },
    soft_links: softLinks, uncrewed_soft_links: uncrewed, orphaned, scenarios: results,
    ...(stopped ? { partial: true as const, stopped, scenarios_done: results.length, scenarios_requested: scenarios.length, ...(failed ? { error: failed.message } : {}), ...(kept ? { kept } : {}) } : {}),
    ...(store ? { resumed } : {}), ...(redone ? { redone } : {}), ...(keptNote ? { keptNote } : {}) };
}
