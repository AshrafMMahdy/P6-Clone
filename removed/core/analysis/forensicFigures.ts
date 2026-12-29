// Removed 2026-12-04 (item 30): the parts of core/analysis/forensic.ts no tool, screen or other analysis read any more (the schedule index that
// used them went in item 29.4): the grade and band tables, the float figures, the logic figures with redundantLinks, the progress anomalies,
// activityVariance and varianceRows. Kept for reference, not built (tsconfig does not include removed/). Their imports were those of forensic.ts.
// ---------------------------------------------------------------------------------------------------------------------------------
// The grade and band tables the analyses share

export type Grade = 'A' | 'B' | 'C' | 'D' | 'F';
/** Score -> letter grade, null for no score. Bellatorsi API/src/types/enums.ts:61-66 (>= 90 A, 80 B, 70 C, 60 D, else F); null for null/NaN: endpoints/forensics/_shared.ts:19-22. */
export const gradeOf = (score: number | null | undefined): Grade | null => (score == null || Number.isNaN(score) ? null : score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F');
/** Risk (0 = none) -> letter grade, inverted: lower risk, better grade. endpoints/forensics/_shared.ts:28-31. */
export const riskGradeOf = (risk: number): Grade | null => gradeOf(100 - risk);
/** Risk score -> level. endpoints/forensics/scheduleRiskIndex.ts:65-71 (< 20 low, < 40 moderate, < 60 elevated, < 80 high, else critical). */
export const riskLevelOf = (risk: number): 'low' | 'moderate' | 'elevated' | 'high' | 'critical' => (risk < 20 ? 'low' : risk < 40 ? 'moderate' : risk < 60 ? 'elevated' : risk < 80 ? 'high' : 'critical');
/** A risk where lower is better (schedule risk index, resource risk) -> pass / warning / fail. scheduleRiskIndex.ts:247 and resourceAnalysis.ts:320 (< 20 pass, < 50 warning). */
export const riskStatusOf = (risk: number): 'pass' | 'warning' | 'fail' => (risk < 20 ? 'pass' : risk < 50 ? 'warning' : 'fail');

// ---------------------------------------------------------------------------------------------------------------------------------
// Float figures (source core/float.ts:20-56 computeFloatMetrics)


export interface FloatFigures {
  /** the activities counted: incomplete, not WBS summary, not level of effort, with a stored total float */
  activities: number;
  critical: number; negative_float: number; near_critical: number;
  /** each as a fraction of the activities counted (0-1); critical_share is the source's critical_path_density (float.ts:48) */
  critical_share: number; negative_float_share: number; near_critical_share: number;
  /** (critical + near-critical) / activities: the source's float_erosion_rate (float.ts:54) */
  erosion_share: number;
  near_critical_days: number;
}

/** Counts and shares of critical, negative-float and near-critical activities, from P6's stored total float (in working days of each activity's calendar) and its critical flag
 *  (ctx.isCritical: the project's own rule, total float within its critical-float limit, or the longest path). Negative = total float below 0; near-critical = not critical and
 *  0 < float <= nearCriticalDays (float.ts:37-40). The source counts every task of its input; ScheduleCraft counts incomplete work only (a finished activity has no float to count) and leaves out
 *  WBS summaries and level of effort, whose float is not their own. */
export function floatFigures(s: Scope, nearCriticalDays = NEAR_CRITICAL_DAYS): Assessed<FloatFigures> {
  const open = s.tasks.filter((t) => !isWbs(t) && !isLoe(t) && !isDone(t));
  const T = open.filter((t) => t.total_float_hr_cnt !== '' && t.total_float_hr_cnt != null);
  if (!T.length) return notAssessed(open.length ? 'no incomplete activity carries a total float; run schedule first' : 'the project has no incomplete activity');
  let critical = 0, negative = 0, near = 0;
  for (const t of T) {
    const days = Number(t.total_float_hr_cnt) / s.dh.task(t);
    const crit = isCritical(t, s.ctx);
    if (crit) critical++;
    if (days < 0) negative++;
    if (!crit && days > 0 && days <= nearCriticalDays) near++;
  }
  return { result: 'assessed', activities: T.length, critical, negative_float: negative, near_critical: near, critical_share: r3(critical / T.length), negative_float_share: r3(negative / T.length), near_critical_share: r3(near / T.length), erosion_share: r3((critical + near) / T.length), near_critical_days: nearCriticalDays };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Logic figures (source core/logicMetrics.ts computeLogicMetrics, endpoints/forensics/logicAudit.ts computeLogicAuditCore)

/** The logic-audit score's weights per issue: open ends 1.0, leads 0.8, lags 0.3, hard constraints 0.6, out-of-sequence progress 1.0, redundant links 0.4. logicAudit.ts:87-92. */
export const LOGIC_WEIGHTS = { open_ends: 1.0, leads: 0.8, lags: 0.3, hard_constraints: 0.6, out_of_sequence: 1.0, redundant_links: 0.4 } as const;

export interface LogicFigures {
  /** the activities assessed: every activity but WBS summaries and level of effort (logicMetrics.ts:73, :85-87) */
  considered: number;
  /** relationships whose successor is in scope, by type (logicMetrics.ts:56-65) */
  relationships: number; fs: number; ss: number; ff: number; sf: number;
  /** finish-to-start share of the relationships (0-1); null when there are none (the source says 1: not carried over) */
  fs_share: number | null;
  /** no predecessor / no successor; milestones are exempt as the source's are (logicMetrics.ts:77-79) */
  open_starts: Offender[]; open_finishes: Offender[]; missing_logic: Offender[];
  /** open ends = activities with no predecessor or no successor, counted once (logicAudit.ts:82) */
  open_ends: number;
  /** activities with a negative-lag / positive-lag predecessor link (logicMetrics.ts:54-55) */
  leads: Offender[]; lags: Offender[];
  /** activities with a hard constraint (the DCMA set: Start/Finish On, On or Before, Mandatory; logicMetrics.ts:80-82, with ScheduleCraft's DCMA_HARD) */
  hard_constraints: Offender[];
  /** started while a finish-to-start predecessor has not finished (logicAudit.ts:64-78; the rule of review.ts) */
  out_of_sequence: Offender[];
  /** links also implied by a path of two or more steps, of any relationship type (logicAudit.ts:195-232) */
  redundant_links: Offender[];
  /** 0-100 and its grade (logicAudit.ts:86-94, enums.ts:61-66) */
  score: number; grade: Grade;
}

/** An edge a -> b that is also implied by a path of two or more steps, whatever the relationship types (source rule, logicAudit.ts:195-232: the walk starts from the other successors of a and looks for b): b is reachable from
 *  another successor of a. Exact, and worked out once for the whole schedule instead of once per edge: the activities are taken in logic order (strongly connected groups, sinks first: Tarjan's order, so a group with a
 *  loop is handled as the walk handles it), each group's set of the activities reachable from it is a bitset built from its successors' sets, and an edge of a is redundant when b is in the set of another successor of a
 *  (counted per successor: "once" and "twice" bitsets, so that b reaching only itself round a loop does not count), when b has another relationship into it. A group's set is given back as soon as the last group that points at it has been read.
 *  The sets have a column for each activity that is asked about, taken a block of columns at a time, so what is held is bounded by the number of groups times the width of a block, whatever the shape of the schedule. The answer is
 *  the same as the walk's, in the same order (the order of the first appearance of the predecessor, then of its links). */
export function redundantLinks(rels: Row[]): Row[] {
  const out = new Map<string, Row[]>(), index = new Map<string, number>();
  const at = (id: string) => index.get(id) ?? (index.set(id, index.size), index.size - 1);
  for (const r of rels) { (out.get(r.pred_task_id) ?? out.set(r.pred_task_id, []).get(r.pred_task_id)!).push(r); at(r.pred_task_id); at(r.task_id); }
  const n = index.size;
  if (!n) return [];
  // relationships into each activity: a successor with a single one has no other way in (the walk skips it; a loop could otherwise lead back through the link itself)
  const inDeg = new Int32Array(n);
  for (const r of rels) inDeg[index.get(r.task_id)!]++;
  // distinct successors of every activity
  const succ: number[][] = Array.from({ length: n }, () => []);
  for (const [from, links] of out) { const f = index.get(from)!; succ[f] = [...new Set(links.map((l) => index.get(l.task_id)!))]; }
  // strongly connected groups, iteratively (Tarjan); group ids come out sinks first = the order the sets are built in
  const idx = new Int32Array(n).fill(-1), low = new Int32Array(n), comp = new Int32Array(n).fill(-1), onStack = new Uint8Array(n);
  const members: number[][] = [], stack: number[] = [], call: number[] = [], ptr = new Int32Array(n);
  let counter = 0;
  for (let root = 0; root < n; root++) {
    if (idx[root] !== -1) continue;
    call.push(root); idx[root] = low[root] = counter++; stack.push(root); onStack[root] = 1;
    while (call.length) {
      const v = call[call.length - 1];
      if (ptr[v] < succ[v].length) {
        const w = succ[v][ptr[v]++];
        if (idx[w] === -1) { idx[w] = low[w] = counter++; stack.push(w); onStack[w] = 1; call.push(w); }
        else if (onStack[w]) low[v] = Math.min(low[v], idx[w]);
      } else {
        call.pop();
        if (call.length) { const u = call[call.length - 1]; low[u] = Math.min(low[u], low[v]); }
        if (low[v] === idx[v]) { const g: number[] = []; let w: number; do { w = stack.pop()!; onStack[w] = 0; comp[w] = members.length; g.push(w); } while (w !== v); members.push(g); }
      }
    }
  }
  // the groups each group points at, and how many groups point at each group (a set is freed when they have all been read)
  const pointsAt: number[][] = members.map((g, c) => { const to = new Set<number>(); for (const u of g) for (const w of succ[u]) if (comp[w] !== c) to.add(comp[w]); return [...to]; });
  const readers = new Int32Array(members.length);
  for (const to of pointsAt) for (const t of to) readers[t]++;
  // The question "is b reached from another successor of a" is asked only of an activity b with another relationship into it that is a successor of an activity with two or more successors: the candidates. Every
  // other activity is never looked up, so the sets carry one column per candidate, not per activity.
  const col = new Int32Array(n).fill(-1);
  let C = 0;
  for (let a = 0; a < n; a++) if (succ[a].length >= 2) for (const b of succ[a]) if (inDeg[b] >= 2 && col[b] === -1) col[b] = C++;
  const redundantTo = new Map<number, Set<number>>();
  // The columns are taken BLOCK at a time, the whole walk over the groups once for each block, so that what is held at any moment is at most one set of BLOCK bits per group (n x BLOCK bits), whatever the shape of the
  // schedule: a set of every candidate for every group grew with the square of the schedule (a start milestone linked to every activity and every activity linked to a finish milestone: 296 MB at 50,000 activities).
  // The width of a block changes the speed and the memory, never the answer: each column is worked out alone, a block only does 1,024 of them in one pass.
  const BLOCK = 1024;
  for (let k0 = 0; k0 < C; k0 += BLOCK) {
    const width = Math.min(BLOCK, C - k0), W = (width + 31) >>> 5;
    const reach: (Uint32Array | null)[] = new Array(members.length).fill(null);
    const pool: Uint32Array[] = []; // sets given back, reused (a set is cleared when it is taken)
    const take = () => { const x = pool.pop(); if (x) { x.fill(0); return x; } return new Uint32Array(W); };
    const give = (x: Uint32Array | null) => { if (x) pool.push(x); };
    const bit = (v: number) => col[v] - k0; // the column of v in this block (outside 0..width-1: not in it)
    const mark = (set: Uint32Array, v: number) => { const k = bit(v); if (k >= 0 && k < width) set[k >>> 5] |= 1 << (k & 31); };
    const has = (set: Uint32Array, v: number) => { const k = bit(v); return (set[k >>> 5] & (1 << (k & 31))) !== 0; };
    const once = new Uint32Array(W), twice = new Uint32Array(W);
    members.forEach((g, c) => {
      const R = take();
      // what is reachable in one step or more: the group itself when it has a loop, and each successor outside it with everything it reaches
      if (g.length > 1 || succ[g[0]].includes(g[0])) for (const u of g) mark(R, u);
      for (const u of g) for (const w of succ[u]) if (comp[w] !== c) { mark(R, w); const Rw = reach[comp[w]]!; for (let i = 0, e = R.length; i < e; i++) R[i] |= Rw[i]; }
      reach[c] = R;
      for (const a of g) {
        if (succ[a].length < 2) continue;
        once.fill(0); twice.fill(0);
        for (const x of succ[a]) { const Rx = reach[comp[x]]!; for (let i = 0, e = once.length; i < e; i++) { twice[i] |= once[i] & Rx[i]; once[i] |= Rx[i]; } }
        for (const b of succ[a]) { const k = bit(b); if (inDeg[b] >= 2 && k >= 0 && k < width && (has(reach[comp[b]]!, b) ? has(twice, b) : has(once, b))) (redundantTo.get(a) ?? redundantTo.set(a, new Set()).get(a)!).add(b); }
      }
      // give back the sets of the groups this one pointed at, and this one's own when nothing points at it
      for (const t of pointsAt[c]) if (--readers[t] === 0) { give(reach[t]); reach[t] = null; }
      if (readers[c] === 0) { give(reach[c]); reach[c] = null; }
    });
    // the next block counts the readers again
    members.forEach((_, c) => { for (const t of pointsAt[c]) readers[t]++; });
  }
  const found: Row[] = [];
  for (const [from, links] of out) { const hit = redundantTo.get(index.get(from)!); if (hit) for (const r of links) if (hit.has(index.get(r.task_id)!)) found.push(r); }
  return found;
}

/** Open ends, leads, lags, hard constraints, out-of-sequence progress, redundant links and the link mix, with the logic-audit score. */
export function logicFigures(s: Scope): Assessed<LogicFigures> {
  const scoped = new Set(s.tasks.map((t) => t.task_id));
  const considered = s.tasks.filter((t) => !isWbs(t) && !isLoe(t));
  if (!considered.length) return notAssessed('the project has no activity to assess (WBS summaries and level of effort are not assessed)');
  const preds = (t: Row) => s.ctx.predsOf.get(t.task_id) ?? [], succs = (t: Row) => s.ctx.succsOf.get(t.task_id) ?? [];
  const lag = (r: Row) => Number(r.lag_hr_cnt || 0);
  const mine = s.rels.filter((r) => scoped.has(r.task_id));
  const type = (r: Row) => r.pred_type || 'PR_FS';
  const count = (ty: string) => mine.filter((r) => type(r) === ty).length;
  const openStarts: Offender[] = [], openFinishes: Offender[] = [], missing: Offender[] = [], hard: Offender[] = [];
  for (const t of considered) {
    const noPred = !preds(t).length, noSucc = !succs(t).length, mile = isMilestone(t);
    if (noPred && !mile) openStarts.push(offender(t, s));
    if (noSucc && !mile) openFinishes.push(offender(t, s));
    if (noPred && noSucc && !mile) missing.push(offender(t, s));
    if (constraintsOf(t).some((c) => DCMA_HARD.has(c))) hard.push(offender(t, s, constraintsOf(t).map(cstrName).join(', ')));
  }
  const leads = s.tasks.filter((t) => preds(t).some((r) => lag(r) < 0)).map((t) => offender(t, s));
  const lags = s.tasks.filter((t) => preds(t).some((r) => lag(r) > 0)).map((t) => offender(t, s));
  const oos = s.tasks.filter((t) => !isWbs(t) && startedBeforeFsPredecessor(t, s.ctx)).map((t) => offender(t, s));
  const redundant = redundantLinks(s.rels.filter((r) => scoped.has(r.task_id) && scoped.has(r.pred_task_id))).map((r): Offender => {
    const p = s.ctx.taskById.get(r.pred_task_id), t = s.ctx.taskById.get(r.task_id);
    return { id: `${p?.task_code} -> ${t?.task_code}`, name: `${type(r).slice(3)}, also reached through other links`, value: 'redundant' };
  });
  const openEnds = new Set([...openStarts, ...openFinishes].map((o) => `${o.project ?? ''}|${o.id}`)).size;
  const W = LOGIC_WEIGHTS;
  const density = (openEnds * W.open_ends + leads.length * W.leads + lags.length * W.lags + hard.length * W.hard_constraints + oos.length * W.out_of_sequence + redundant.length * W.redundant_links) / considered.length;
  const score = r1(Math.max(0, 100 * (1 - density)));
  return {
    result: 'assessed', considered: considered.length,
    relationships: mine.length, fs: count('PR_FS'), ss: count('PR_SS'), ff: count('PR_FF'), sf: count('PR_SF'), fs_share: share(count('PR_FS'), mine.length),
    open_starts: openStarts, open_finishes: openFinishes, missing_logic: missing, open_ends: openEnds,
    leads, lags, hard_constraints: hard, out_of_sequence: oos, redundant_links: redundant, score, grade: gradeOf(score)!,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Progress anomalies (source endpoints/forensics/progressAudit.ts, rules PROGRESS-001..005)

export type ProgressRule = 'future_actuals' | 'invalid_sequence' | 'missing_actual_start' | 'out_of_sequence' | 'forecast_in_past';
export type Severity = 'critical' | 'high' | 'medium' | 'low';
/** Severity weights of the integrity score. progressAudit.ts:49. */
export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 1.0, high: 0.7, medium: 0.4, low: 0.2 };
/** The rules and their severities: 001 future actuals high (progressAudit.ts:76-80), 002 finish before start critical (:89-93), 003 progress with no actual start medium (:102-106), 004 out of sequence high (:115-122),
 *  005 forecast in the past medium (:135-140). PROGRESS-005's second test (forecast finish before an actual finish of unfinished work, :147-151, severity low) cannot occur in a P6 file (an activity with an
 *  actual finish is complete, and its finish is the actual one): it is not carried over. */
export const PROGRESS_RULES: Record<ProgressRule, { code: string; severity: Severity }> = {
  future_actuals: { code: 'PROGRESS-001', severity: 'high' }, invalid_sequence: { code: 'PROGRESS-002', severity: 'critical' }, missing_actual_start: { code: 'PROGRESS-003', severity: 'medium' },
  out_of_sequence: { code: 'PROGRESS-004', severity: 'high' }, forecast_in_past: { code: 'PROGRESS-005', severity: 'medium' },
};

export interface ProgressAnomaly { rule: ProgressRule; severity: Severity; id: string; name: string; project?: string; message: string; predecessor?: string }
export interface ProgressFigures {
  /** the activities examined: every activity but WBS summaries and milestones (progressAudit.ts:67 excludes milestones), in a project with a data date */
  examined: number;
  anomalies: ProgressAnomaly[];
  by_severity: Record<Severity, number>; by_rule: Record<ProgressRule, number>;
  /** 0-100 (progressAudit.ts:163-169) and its grade */
  integrity_score: number; grade: Grade;
  /** projects left out for want of a data date (give a status_date to examine them) */
  projects_without_data_date: string[];
}

/** The progress anomalies against each project's data date (or the status date the scope was made with). A project with no data date is not examined: the source cannot tell what is "future" without one
 *  and falls back to ignoring the rules that need it (its status date is required; the risk index skips the whole sub-metric), so a scope with none at all is not assessed. */
export function progressAnomalies(s: Scope): Assessed<ProgressFigures> {
  const noDate = s.projs.filter((p) => s.dataDate(p.proj_id) == null);
  const pool = s.tasks.filter((t) => !isWbs(t) && !isMilestone(t) && s.dataDate(t.proj_id) != null);
  const asg = groupBy(s.db.tables.TASKRSRC?.rows ?? [], 'task_id');
  const without = noDate.map((p) => p.proj_short_name);
  if (!pool.length) return notAssessed(noDate.length ? noDataDateReason(projectsText(without)) : 'the project has no activity to examine (WBS summaries and milestones are not examined)');
  const out: ProgressAnomaly[] = [];
  const add = (rule: ProgressRule, t: Row, message: string, predecessor?: string) => out.push({ rule, severity: PROGRESS_RULES[rule].severity, id: t.task_code, name: t.task_name, ...(s.projs.length > 1 ? { project: s.ctx.proj.get(t.proj_id)?.proj_short_name } : {}), message, ...(predecessor ? { predecessor } : {}) });
  for (const t of pool) {
    const dd = s.dataDate(t.proj_id)!;
    const as = parseP6Date(t.act_start_date), af = parseP6Date(t.act_end_date);
    const p = reportedPercent(t, asg.get(t.task_id) ?? []);
    if ((as != null && as > dd) || (af != null && af > dd)) add('future_actuals', t, actualAfterDataDate(t.task_code, as != null && as > dd && af != null && af > dd ? 'start and finish' : as != null && as > dd ? 'start' : 'finish', [as != null && as > dd ? formatP6Date(as).slice(0, 16) : '', af != null && af > dd ? formatP6Date(af).slice(0, 16) : ''].filter(Boolean).join(' and '), formatP6Date(dd).slice(0, 16)));
    if (as != null && af != null && af < as) add('invalid_sequence', t, `${t.task_code} has its actual finish before its actual start.`);
    if (p > 0 && as == null) add('missing_actual_start', t, `${t.task_code} is ${Math.round(p * 100)}% complete but has no actual start.`);
    if (startedBeforeFsPredecessor(t, s.ctx)) {
      const pred = s.ctx.taskById.get((s.ctx.predsOf.get(t.task_id) ?? []).find((r) => r.pred_type === 'PR_FS' && s.ctx.taskById.get(r.pred_task_id) && !s.ctx.taskById.get(r.pred_task_id)!.act_end_date)!.pred_task_id);
      add('out_of_sequence', t, outOfSequence(t.task_code, String(pred?.task_code)), pred?.task_code);
    }
    if (percentComplete(t, asg.get(t.task_id) ?? []) < 1) {
      // a started activity's start is its actual start; only the finish is a forecast (the dcma_14 invalid-dates rule)
      const fs = t.act_start_date ? null : parseP6Date(t.restart_date || t.early_start_date), ff = parseP6Date(t.reend_date || t.early_end_date);
      if ((fs != null && fs < dd) || (ff != null && ff < dd)) add('forecast_in_past', t, `${t.task_code} has a forecast date before the data date ${formatP6Date(dd).slice(0, 16)}.`);
    }
  }
  const bySeverity: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 }, byRule = { future_actuals: 0, invalid_sequence: 0, missing_actual_start: 0, out_of_sequence: 0, forecast_in_past: 0 };
  let penalty = 0;
  for (const a of out) { bySeverity[a.severity]++; byRule[a.rule]++; penalty += SEVERITY_WEIGHT[a.severity]; }
  const score = r1(Math.max(0, 100 * (1 - penalty / pool.length)));
  return { result: 'assessed', examined: pool.length, anomalies: out, by_severity: bySeverity, by_rule: byRule, integrity_score: score, grade: gradeOf(score)!, projects_without_data_date: without };
}

/** The row alone (the display of varianceOf). */
export const activityVariance = (s: Scope, t: Row, ref: Row | undefined): ActivityVariance => varianceOf(s, t, ref).row;

/** The rows of varianceDetail alone. */
export const varianceRows = (s: Scope, ref: ReferencePairs): ActivityVariance[] => varianceDetail(s, ref).map((x) => x.row);

