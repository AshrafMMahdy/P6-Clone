// P6's multiple float paths (Schedule Options > Advanced > Calculate multiple float paths), from the scheduled dates:
//  - only activities still to be done that lead to the end activity get a path; completed work and activities that do
//    not lead to it are left blank;
//  - path 1 ends at the end activity: walking back, each step takes the predecessor whose link is most critical
//    (Free Float method: relationship free float, so path 1 is the longest path; Total Float method: relationship total
//    float, then a walk forward from the path's start along the most critical successor links, as Oracle describes);
//  - each next path starts from the unassigned activity whose link into an assigned one is most critical and walks back
//    the same way; each activity belongs to the first path that claims it;
//  - Float Path numbers the paths (1 = most critical), Float Path Order the activities along each path.
// Checked against a real P6 output (Oracle's sample engineering project, in "cairo alex-road.xer", P6 5.0): the same
// paths and orders (P6 5.0 encoded the numbers as 11, 21, 22; current P6 numbers them 1, 2, 3).
import { minOf } from '../arrays.ts';
import { rows, type Db, type Row } from '../db.ts';
import { parseP6Date } from '../dates.ts';
import { makeCtx } from '../project/ctx.ts';
import { calendarResolver, optionsFor, relationshipFloat } from './cpm.ts';
import { WorkCalendar } from '../calendar/calendar.ts';
import { LISTED } from '../notes.ts';

/** Total float, in working days, up to which an activity that is not critical is near-critical (float_paths' near_critical list, a filter: no date, float or critical flag depends on it). Bellatorsi API/src/core/float.ts:25 (also scheduleRiskIndex.ts:75). */
// AGREED LIMIT (owner, 2026-11-28): 5 working days — near-critical is total float of 5 days or less; the answer says the value — why: item 26 rule 7, "Analysis thresholds - agreed as long as it is visible" — arbitrary by agreement.
export const NEAR_CRITICAL_DAYS = 5;

export interface FloatPathOptions { count?: number; endActivity?: string; method?: 'total_float' | 'free_float' }
export interface FloatPath { path: number; float_hours: number | null; activities: { id: string; name: string; order: number; total_float_hours: number | null }[] }

/** P6's options stored with the project (SCHEDOPTIONS), as FloatPathOptions; null when the option is off. */
export function storedFloatPathOptions(db: Db, projId: string): (FloatPathOptions & { enabled: true }) | null {
  const so = rows(db, 'SCHEDOPTIONS').find((s) => s.proj_id === projId);
  if (!so || so.enable_multiple_longest_path_calc !== 'Y') return null;
  const end = so.key_activity_for_multiple_longest_paths ? rows(db, 'TASK').find((t) => t.task_id === so.key_activity_for_multiple_longest_paths)?.task_code : undefined;
  return { enabled: true, method: so.use_total_float_multiple_longest_paths === 'Y' ? 'total_float' : 'free_float', count: Number(so.max_multiple_longest_path) || 10, ...(end ? { endActivity: end } : {}) };
}

export function computeFloatPaths(db: Db, projIds: string[], o: FloatPathOptions = {}): { end: string | null; method: string; paths: FloatPath[]; assign: Map<string, { path: number; order: number }> } {
  const method = o.method ?? 'free_float', count = o.count ?? 10; // (P6's default 10 paths; the MCP refuses a count under 1: countArg)
  const open = new Set(projIds);
  const tasks = rows(db, 'TASK').filter((t) => open.has(t.proj_id) && t.task_type !== 'TT_WBS');
  const ctx = makeCtx(db, { hoursPerDay: 8 });
  const rff = relationshipFloat(db, ctx);
  const rtf = relationshipTotalFloat(db, ctx);
  const key = (r: Row) => (method === 'free_float' ? rff(r) : rtf(r)) ?? Infinity;
  const live = (t: Row) => !t.act_end_date;
  const finish = (t: Row) => parseP6Date(t.reend_date || t.early_end_date) ?? -Infinity;

  // the end activity: the one given, else the open end with the latest finish (the most critical one)
  let end = o.endActivity ? tasks.find((t) => t.task_code === o.endActivity) : undefined;
  if (!end) end = tasks.filter((t) => live(t) && !(ctx.succsOf.get(t.task_id) ?? []).some((r) => open.has(ctx.taskById.get(r.task_id)?.proj_id ?? ''))).sort((a, b) => finish(b) - finish(a) || Number(a.total_float_hr_cnt || 0) - Number(b.total_float_hr_cnt || 0))[0];
  const assign = new Map<string, { path: number; order: number }>();
  if (!end || !live(end)) return { end: end?.task_code ?? null, method, paths: [], assign };

  // the activities still to be done that lead to the end activity
  const U = new Set<string>();
  for (const stack = [end.task_id]; stack.length;) {
    const id = stack.pop()!;
    if (U.has(id)) continue;
    const t = ctx.taskById.get(id);
    if (!t || !open.has(t.proj_id) || !live(t)) continue;
    U.add(id);
    for (const r of ctx.predsOf.get(id) ?? []) stack.push(r.pred_task_id);
  }
  const preds = (id: string) => (ctx.predsOf.get(id) ?? []).filter((r) => U.has(r.pred_task_id) && !assign.has(r.pred_task_id));
  const succs = (id: string) => (ctx.succsOf.get(id) ?? []).filter((r) => U.has(r.task_id) && !assign.has(r.task_id));
  const code = (id: string) => ctx.taskById.get(id)!.task_code;
  const best = (rs: Row[], side: 'pred' | 'succ') => [...rs].sort((a, b) => key(a) - key(b) || code(side === 'pred' ? a.pred_task_id : a.task_id).localeCompare(code(side === 'pred' ? b.pred_task_id : b.task_id)))[0];

  const paths: FloatPath[] = [];
  const claim = (chain: string[]) => {
    const n = paths.length + 1;
    chain.forEach((id, i) => assign.set(id, { path: n, order: i + 1 }));
    const tf = (id: string) => { const v = ctx.taskById.get(id)!.total_float_hr_cnt; return v === '' || v == null ? null : Number(v); };
    const fl = chain.map(tf).filter((x): x is number => x != null);
    paths.push({ path: n, float_hours: fl.length ? minOf(fl) : null, activities: chain.map((id, i) => ({ id: code(id), name: ctx.taskById.get(id)!.task_name, order: i + 1, total_float_hours: tf(id) })) });
  };
  /** Walk back from an activity through unassigned activities along the most critical links; forward order. */
  const walkBack = (from: string) => {
    const chain = [from], seen = new Set([from]);
    for (let cur = from; ;) {
      const r = best(preds(cur).filter((x) => !seen.has(x.pred_task_id)), 'pred');
      if (!r) break;
      cur = r.pred_task_id; seen.add(cur); chain.unshift(cur);
    }
    return chain;
  };

  // path 1
  let chain = walkBack(end.task_id);
  if (method === 'total_float' && chain.length) {
    // Oracle: from the path's start, walk forward along the most critical successor links
    const fwd = [chain[0]], seen = new Set(fwd);
    for (let cur = chain[0]; cur !== end.task_id;) {
      const r = best(succs(cur).filter((x) => !seen.has(x.task_id)), 'succ');
      if (!r) break;
      cur = r.task_id; seen.add(cur); fwd.push(cur);
    }
    if (fwd[fwd.length - 1] === end.task_id) chain = fwd;
  }
  claim(chain);

  // next paths: the unassigned activity with the most critical link into an assigned one
  while (paths.length < count) {
    let pick: { id: string; k: number; at: number } | null = null;
    for (const id of U) {
      if (assign.has(id)) continue;
      for (const r of ctx.succsOf.get(id) ?? []) {
        const a = assign.get(r.task_id);
        if (!a) continue;
        const k = key(r), at = a.path * 1e6 + a.order;
        if (!pick || k < pick.k || (k === pick.k && (at < pick.at || (at === pick.at && code(id) < code(pick.id))))) pick = { id, k, at };
      }
    }
    if (!pick) break;
    claim(walkBack(pick.id));
  }
  return { end: end.task_code, method, paths, assign };
}

/** Write Float Path and Float Path Order on the activities (blank for the others), as P6 does after F9. */
export function writeFloatPaths(db: Db, projIds: string[], assign: Map<string, { path: number; order: number }>): void {
  const T = db.tables.TASK;
  if (!T) return;
  for (const f of ['float_path', 'float_path_order']) if (!T.fields.includes(f)) T.fields.push(f);
  const open = new Set(projIds);
  for (const t of T.rows) {
    if (!open.has(t.proj_id)) continue;
    const a = assign.get(t.task_id);
    const fp = a ? String(a.path) : '', fo = a ? String(a.order) : '';
    if ((t.float_path ?? '') !== fp) t.float_path = fp;
    if ((t.float_path_order ?? '') !== fo) t.float_path_order = fo;
  }
}

/** After F9: compute and write the float paths of each project that has the option on. */
export function applyStoredFloatPaths(db: Db, projIds: string[]): void {
  for (const id of projIds) {
    const o = storedFloatPathOptions(db, id);
    if (o) writeFloatPaths(db, [id], computeFloatPaths(db, [id], o).assign);
  }
}

/** Relationship total float: from the predecessor's early date to the successor's late date, less the lag (minutes). */
function relationshipTotalFloat(db: Db, ctx: ReturnType<typeof makeCtx>): (r: Row) => number | null {
  const cals = calendarResolver(db, []);
  const calOf = (t: Row) => cals.get(t.clndr_id) ?? cals.fallback(ctx.proj.get(t.proj_id)?.clndr_id);
  return (r) => {
    const a = ctx.taskById.get(r.pred_task_id), b = ctx.taskById.get(r.task_id);
    if (!a || !b || b.act_end_date) return null;
    const ty = r.pred_type || 'PR_FS', toFinish = ty === 'PR_FF' || ty === 'PR_SF';
    const from = parseP6Date(ty === 'PR_SS' || ty === 'PR_SF' ? a.act_start_date || a.early_start_date : a.act_end_date || a.early_end_date);
    const to = parseP6Date(toFinish ? b.late_end_date : b.late_start_date);
    if (from == null || to == null) return null;
    const proj = ctx.proj.get(b.proj_id), kind = proj ? optionsFor(db, proj).lagCalendar : 'predecessor';
    const lagCal = kind === 'successor' ? calOf(b) : kind === '24h' ? WorkCalendar.continuous() : kind === 'project' ? cals.fallback(proj?.clndr_id) : calOf(a);
    const lag = Number(r.lag_hr_cnt || 0) * 60;
    return calOf(a).workBetween(lag ? lagCal.addWork(from, lag) : from, to);
  };
}

/** What float_paths' between needs, in the tool's words (the Float paths panel says the same). */
export const BETWEEN_NEEDS = 'between needs from and to Activity IDs of this project.';
/** The longest logic paths from one activity to another (float_paths' between; the platform's analyse_paths): the `max` (default 25, any
 *  positive number is honoured) paths with the greatest duration (days, summed), each with its lowest total float, longest first and, at
 *  equal duration, the lowest float first. Calculated directly on the precedence network, not by walking: each activity between the two keeps
 *  its `max` best tails to "to" (ranked by duration, then lowest float, which both carry over unchanged when an activity is put in front, so
 *  nothing that belongs in the final list is dropped), and the paths are rebuilt from them. paths_total is every distinct path there is
 *  (counted exactly; a decimal string when it is not a safe integer); truncated is paths_total greater than the paths listed. Two
 *  relationships between the same two activities are one step. null when from or to is not an activity of these projects (BETWEEN_NEEDS);
 *  {error} naming the activities of one loop when the logic between from and to has a loop (the longest path is not defined through a loop).
 *  The float_paths tool and the desktop app's Float paths panel both call it. */
export interface PathsBetween { from: string; to: string; paths: { activities: string[]; duration_days: number; min_float_days: number | null }[]; paths_total: number | string; truncated: boolean }
/** The logic between two activities, for pathsBetween and for the memory it is given beforehand: the activities of these projects (all
 *  of the database's when projIds is null), the two ends, the links (two relationships between the same pair: one step), `reach` (what can
 *  reach "to") and `seen` (what "from" reaches without passing "to"). null when an end is not one activity of them (not there, or, with
 *  projIds null, an Activity ID two projects share). */
function spanBetween(db: Db, projIds: string[] | null, b: { from?: unknown; to?: unknown }) {
  const T = (db.tables.TASK?.rows ?? []).filter((t) => !projIds || projIds.includes(t.proj_id));
  const byCode = new Map(T.map((t) => [t.task_code, t])), byId = new Map(T.map((t) => [t.task_id, t]));
  const from = byCode.get(String(b.from ?? '')), to = byCode.get(String(b.to ?? ''));
  if (!from || !to) return null;
  if (!projIds && T.some((t) => (t.task_code === from.task_code && t !== from) || (t.task_code === to.task_code && t !== to))) return null;
  const succ = new Map<string, Set<string>>(), pred = new Map<string, string[]>();
  for (const r of db.tables.TASKPRED?.rows ?? []) if (byId.has(r.pred_task_id) && byId.has(r.task_id)) {
    const l = succ.get(r.pred_task_id); if (l) l.add(r.task_id); else succ.set(r.pred_task_id, new Set([r.task_id]));
    const p = pred.get(r.task_id); if (p) p.push(r.pred_task_id); else pred.set(r.task_id, [r.pred_task_id]);
  }
  // only activities that can reach "to" count, and "to" ends every path (what follows it is not between the two): a reverse
  // breadth-first search from "to" along the predecessors, each link looked at once
  const reach = new Set<string>([to.task_id]);
  for (const queue = [to.task_id], at = { i: 0 }; at.i < queue.length;) for (const p of pred.get(queue[at.i++]) ?? []) if (!reach.has(p)) { reach.add(p); queue.push(p); }
  // the activities between: reachable from "from" without passing "to", and able to reach "to"
  const seen = new Set<string>([from.task_id]);
  for (const stack = [from.task_id]; stack.length;) { const id = stack.pop()!; if (id === to.task_id) continue; for (const n of succ.get(id) ?? []) if (!seen.has(n)) { seen.add(n); stack.push(n); } }
  return { byId, from, to, succ, reach, seen };
}
/** How many activities lie between the two (each keeps its best `max` tails in pathsBetween: what the call's memory is reserved from);
 *  null when it cannot be told before the call (an end that is not one activity: the call itself answers that). */
export function activitiesBetween(db: Db, projIds: string[] | null, b: { from?: unknown; to?: unknown }): number | null {
  const sp = spanBetween(db, projIds, b);
  if (!sp) return null;
  let n = 0;
  for (const id of sp.seen) if (sp.reach.has(id)) n++;
  return n;
}
/** The steps from an activity that stay between the two: successors that "from" reaches and that reach "to"; nothing follows "to". */
function spanNext(sp: NonNullable<ReturnType<typeof spanBetween>>) {
  const { to, succ, reach, seen } = sp;
  return (id: string) => (id === to.task_id ? [] : [...(succ.get(id) ?? [])].filter((n) => seen.has(n) && reach.has(n)));
}
/** The activities between, in reverse topological order (successors first) by a depth-first walk from "from"; {error} naming one loop
 *  when the logic between the two has one. Only meaningful when "from" can reach "to". */
function spanOrder(sp: NonNullable<ReturnType<typeof spanBetween>>): { order: string[] } | { error: string } {
  const { byId, from, to } = sp, next = spanNext(sp);
  const order: string[] = [], state = new Map<string, 1 | 2>();
  const stack: { id: string; ns: string[]; i: number }[] = [{ id: from.task_id, ns: next(from.task_id), i: 0 }];
  state.set(from.task_id, 1);
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.i === top.ns.length) { state.set(top.id, 2); order.push(top.id); stack.pop(); continue; }
    const n = top.ns[top.i++], st = state.get(n);
    if (st === 1) { const at = stack.findIndex((f) => f.id === n), ids = stack.slice(at).map((f) => byId.get(f.id)!.task_code); return { error: `The logic between ${from.task_code} and ${to.task_code} has a loop (${[...ids, ids[0]].join(' -> ')}); the longest paths cannot be listed until it is broken.` }; }
    if (!st) { state.set(n, 1); stack.push({ id: n, ns: next(n), i: 0 }); }
  }
  return { order };
}
/** What float_paths' between keeps, for the memory it is reserved: `activities` lie between the two and `tails(max)` is the number of
 *  tails kept when `max` are asked for, the sum over those activities of min(max, the paths from it to "to") (counted in plain numbers
 *  capped at max). `exact` is false when the paths could not be counted (a loop between the two: the call itself answers that), and
 *  tails(max) is then every activity between x max. null when an end is not one activity of these projects (projIds null: of the
 *  database's), where nothing can be told before the call. */
export function betweenTails(db: Db, projIds: string[] | null, b: { from?: unknown; to?: unknown }): { activities: number; exact: boolean; tails: (max: number) => number } | null {
  const sp = spanBetween(db, projIds, b);
  if (!sp) return null;
  let k = 0;
  for (const id of sp.seen) if (sp.reach.has(id)) k++;
  if (!sp.reach.has(sp.from.task_id)) return { activities: k, exact: true, tails: () => 0 };
  const ord = spanOrder(sp);
  if ('error' in ord) return { activities: k, exact: false, tails: (max) => k * max };
  const next = spanNext(sp), order = ord.order;
  const kids = order.map((id) => next(id));
  const at = new Map(order.map((id, i) => [id, i]));
  return {
    activities: k, exact: true,
    tails: (max) => {
      const c = new Array<number>(order.length);
      let sum = 0;
      for (let i = 0; i < order.length; i++) {
        let v = 0;
        if (order[i] === sp.to.task_id) v = 1;
        else for (const n of kids[i]) { v += c[at.get(n)!]; if (v >= max) { v = max; break; } }
        c[i] = Math.min(max, v);
        sum += c[i];
      }
      return sum;
    },
  };
}
export function pathsBetween(db: Db, projIds: string[], b: { from?: string; to?: string; max?: number }, hpd: number): PathsBetween | { error: string } | null {
  const sp = spanBetween(db, projIds, b);
  if (!sp) return null;
  const { byId, from, to } = sp;
  const next = spanNext(sp);
  const max = b.max ?? LISTED; // (the agreed default, marked at mcp/workset.ts between, which parses the tool's argument)
  const empty = (): PathsBetween => ({ from: from.task_code, to: to.task_code, paths: [], paths_total: 0, truncated: false });
  if (!sp.reach.has(from.task_id)) return empty();
  const ord = spanOrder(sp);
  if ('error' in ord) return ord;
  const order = ord.order;
  // hours of an activity; lowest float of a path (hours, Infinity when none has one)
  const hrs = (t: Record<string, string>) => Number((t.act_end_date ? t.target_drtn_hr_cnt : t.remain_drtn_hr_cnt) || 0);
  const flt = (t: Record<string, string>) => (t.total_float_hr_cnt === '' || t.total_float_hr_cnt == null ? Infinity : Number(t.total_float_hr_cnt));
  type Tail = { d: number; m: number; next: string | null; at: number };
  const tails = new Map<string, Tail[]>(), count = new Map<string, bigint>();
  for (const id of order) {
    const t = byId.get(id)!, d = hrs(t), m = flt(t);
    if (id === to.task_id) { tails.set(id, [{ d, m, next: null, at: 0 }]); count.set(id, 1n); continue; }
    // each successor's tails are already best first, and putting this activity in front keeps their order, so the best `max` are
    // taken by merging the lists (the earliest successor, then list position, first at a tie, as a stable sort would): only the tails
    // kept are made, not every successor's tails to cut afterwards
    const ns = next(id), lists = ns.map((n) => tails.get(n)!), pos = new Array<number>(ns.length).fill(0), kept: Tail[] = [];
    let total = 0n;
    for (const n of ns) total += count.get(n)!;
    while (kept.length < max) {
      let best = -1, bd = 0, bm = 0;
      for (let k = 0; k < lists.length; k++) {
        const x = lists[k][pos[k]];
        if (!x) continue;
        const xd = d + x.d, xm = Math.min(m, x.m);
        if (best < 0 || xd > bd || (xd === bd && xm < bm)) { best = k; bd = xd; bm = xm; } // longer, then lower float
      }
      if (best < 0) break;
      kept.push({ d: bd, m: bm, next: ns[best], at: pos[best]++ });
    }
    tails.set(id, kept); count.set(id, total);
  }
  const paths = tails.get(from.task_id)!.map((top) => {
    const ids = [from.task_id]; let t = top;
    while (t.next) { ids.push(t.next); t = tails.get(t.next)![t.at]; }
    return { top, ids };
  });
  const total = count.get(from.task_id)!;
  const rowsOut = paths.map(({ top, ids }) => ({ activities: ids.map((id) => byId.get(id)!.task_code), duration_days: Math.round((top.d / hpd) * 10) / 10, min_float_days: top.m === Infinity ? null : Math.round((top.m / hpd) * 10) / 10 }));
  return { from: from.task_code, to: to.task_code, paths: rowsOut, paths_total: total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : total.toString(), truncated: total > BigInt(rowsOut.length) };
}
