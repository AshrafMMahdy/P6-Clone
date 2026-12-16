// Schedule risk analysis (Monte Carlo), in the manner of Primavera Risk Analysis.
//
// Inputs
//  - Three-point estimates of REMAINING duration per activity, internal table `_RISKEST`
//    (task_id, min_hr, ml_hr, max_hr, dist). Internal tables (leading "_") are never exported to XER.
//  - Risk events: PROJRISK rows (not Rejected) with a probability and a schedule impact in hours;
//    when a risk occurs in an iteration its impact is added to every linked (TASKRISK) open activity.
//
// Each iteration copies the TASK/PROJECT rows of the analysed projects into a scratch Db (the real Db is
// never touched), samples remaining durations of not-started / in-progress activities, adds the triggered
// risk impacts, runs the normal CPM (`scheduleProjects`) and records the project finish, each activity's
// early finish and whether it was critical (total float <= 0).
import { dataDigest, PROJECT_PLACE_FIELDS, rows, type Db, type Row, type Table } from '../db.ts';
import { DataError, scheduleRefusal } from '../notes.ts';
import { MIN_PER_DAY, parseP6Date } from '../dates.ts';
import { calendarResolver, optionsFor, scheduleProjects, p6num, type SchedOptions } from '../schedule/cpm.ts';
import { linkedTasks, riskProbability, riskScheduleHours, risksOf, type RiskPhase } from './register.ts';
import { logicRelationships } from '../progress/snapshots.ts';
import { levelResources } from '../level/level.ts';

export const RISKEST = '_RISKEST';
export type Dist = 'triangle' | 'betapert' | 'uniform' | 'none';
export const DISTS: Record<Dist, string> = { triangle: 'Triangle', betapert: 'BetaPERT', uniform: 'Uniform', none: 'None (fixed)' };
export const RISKEST_FIELDS = ['task_id', 'min_hr', 'ml_hr', 'max_hr', 'dist'];

export interface Estimate { taskId: string; min: number; ml: number; max: number; dist: Dist }

// ---------------------------------------------------------------- PRNG and distributions

/** A seeded generator: uniform numbers in [0, 1), and its position (one 32-bit word), so a run continued later goes on
 *  exactly where it was. */
export type Rng = (() => number) & { state(): number; setState(s: number): void };
/** Seeded 32-bit PRNG (mulberry32). Returns a function giving uniform numbers in [0, 1). */
export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  const next = (() => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }) as Rng;
  next.state = () => a;
  next.setState = (s) => { a = s >>> 0; };
  return next;
}

function normal(rng: () => number): number {
  let u = 0;
  while (u <= 1e-12) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

/** Marsaglia-Tsang gamma sampler (shape k > 0, scale 1). */
function gamma(k: number, rng: () => number): number {
  if (k < 1) return gamma(k + 1, rng) * Math.pow(Math.max(rng(), 1e-12), 1 / k);
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number, v: number;
    do { x = normal(rng); v = 1 + c * x; } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Sample one duration from a three-point estimate. */
export function sampleDuration(e: { min: number; ml: number; max: number; dist: Dist }, rng: () => number): number {
  const [a, b] = e.min <= e.max ? [e.min, e.max] : [e.max, e.min];
  const m = Math.min(b, Math.max(a, e.ml));
  if (e.dist === 'none' || b - a < 1e-9) return e.dist === 'none' ? e.ml : m;
  const u = rng();
  switch (e.dist) {
    case 'uniform': return a + u * (b - a);
    case 'betapert': {
      const al = 1 + (4 * (m - a)) / (b - a), be = 1 + (4 * (b - m)) / (b - a);
      const x = gamma(al, rng), y = gamma(be, rng);
      return a + (x / (x + y)) * (b - a);
    }
    default: { // triangle, inverse CDF
      const f = (m - a) / (b - a);
      return u < f ? a + Math.sqrt(u * (b - a) * (m - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - m));
    }
  }
}

// ---------------------------------------------------------------- estimates table

const isMile = (t: Row) => t.task_type === 'TT_Mile' || t.task_type === 'TT_FinMile';
const isSummary = (t: Row) => t.task_type === 'TT_LOE' || t.task_type === 'TT_WBS';
/** Activities whose duration can be uncertain: open (not completed) task/resource dependent activities. */
export const isEstimable = (t: Row) => !t.act_end_date && !isMile(t) && !isSummary(t);
/** Remaining duration (hours) as the scheduler reads it. */
export function remainingHours(t: Row): number {
  const h = t.remain_drtn_hr_cnt !== '' && t.remain_drtn_hr_cnt != null ? Number(t.remain_drtn_hr_cnt) : Number(t.target_drtn_hr_cnt || 0);
  return Number.isFinite(h) ? Math.max(0, h) : 0;
}

function estTable(db: Db): Table {
  const t = (db.tables[RISKEST] ??= { name: RISKEST, fields: [...RISKEST_FIELDS], rows: [] });
  for (const f of RISKEST_FIELDS) if (!t.fields.includes(f)) t.fields.push(f);
  return t;
}

const DIST_SET = new Set<string>(Object.keys(DISTS));
function toEstimate(r: Row): Estimate | null {
  const min = Number(r.min_hr), ml = Number(r.ml_hr), max = Number(r.max_hr);
  if (r.ml_hr === '' || !Number.isFinite(ml)) return null;
  return { taskId: r.task_id, min: Number.isFinite(min) && r.min_hr !== '' ? min : ml, ml, max: Number.isFinite(max) && r.max_hr !== '' ? max : ml, dist: (DIST_SET.has(r.dist) ? r.dist : 'triangle') as Dist };
}

export function getEstimates(db: Db): Map<string, Estimate> {
  const m = new Map<string, Estimate>();
  for (const r of rows(db, RISKEST)) { const e = toEstimate(r); if (e) m.set(r.task_id, e); }
  return m;
}

/** Create or change an activity's estimate (hours). Pass `null` to remove it. */
export function setEstimate(db: Db, taskId: string, patch: Partial<Omit<Estimate, 'taskId'>> | null): void {
  const t = estTable(db);
  const i = t.rows.findIndex((r) => r.task_id === taskId);
  if (patch === null) { if (i >= 0) t.rows.splice(i, 1); return; }
  let r = t.rows[i];
  if (!r) {
    const task = rows(db, 'TASK').find((x) => x.task_id === taskId);
    const h = task ? remainingHours(task) : 0;
    r = { task_id: taskId, min_hr: p6num(h), ml_hr: p6num(h), max_hr: p6num(h), dist: 'triangle' };
    t.rows.push(r);
  }
  if (patch.min != null) r.min_hr = p6num(Math.max(0, patch.min));
  if (patch.ml != null) r.ml_hr = p6num(Math.max(0, patch.ml));
  if (patch.max != null) r.max_hr = p6num(Math.max(0, patch.max));
  if (patch.dist != null) r.dist = patch.dist;
}

/** Remove estimates (all, or of the given activities). */
export function clearEstimates(db: Db, taskIds?: string[]): void {
  const t = db.tables[RISKEST];
  if (!t) return;
  if (!taskIds) { t.rows = []; return; }
  const s = new Set(taskIds);
  t.rows = t.rows.filter((r) => !s.has(r.task_id));
}

/**
 * Default three-point estimates for every open activity of the projects:
 * min = remaining x minPct %, most likely = remaining, max = remaining x maxPct %, triangle.
 * Replaces existing estimates of those activities (the desktop's Set Default Estimates), or with keepExisting leaves an activity that has one
 * as it is (the MCP's default_estimates: "to activities without one"). Returns the number of activities estimated.
 */
export function defaultEstimates(db: Db, projIds: string[], minPct = 90, maxPct = 125, dist: Dist = 'triangle', keepExisting = false): number {
  const s = new Set(projIds);
  const t = estTable(db);
  const byTask = new Map(t.rows.map((r) => [r.task_id, r]));
  let n = 0;
  for (const task of rows(db, 'TASK')) {
    if (!s.has(task.proj_id) || !isEstimable(task)) continue;
    const h = remainingHours(task);
    const r: Row = { task_id: task.task_id, min_hr: p6num((h * minPct) / 100), ml_hr: p6num(h), max_hr: p6num((h * maxPct) / 100), dist };
    const old = byTask.get(task.task_id);
    if (old && keepExisting) continue;
    if (old) Object.assign(old, r); else t.rows.push(r);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- simulation

// AGREED LIMIT (owner, 2026-11-30, item 29.7 D5): a levelled Monte Carlo with no iterations given runs, by the activities of its projects: up to
// 1,000 — 2,000; 1,001-5,000 — 1,000; 5,001-10,000 — 500; over 10,000 — 300 (the agent may pass more) — why: each levelled iteration costs a
// levelling, which grows faster than the programme (measured on one core, levelled forward and backward as P6 with the dates not preserved: 0.05-0.2 s
// under 1,000 activities, 0.8 s at 2.1-5.6k, 3.8 s at 11.4k, 8.2 s at 16k), so each size gets 5 to 25 minutes on the hosted server's one free core
// (40 at 16k) — arbitrary by agreement.
// (owner 2026-11-30: those times are one machine's, the worst case; a larger server or a PC finishes sooner. The counts stay the same on every machine,
// so a seeded run gives the same answer wherever it runs; the agent is told the times as the worst case, and the run's own time left.)
export const LEVELED_ITERATIONS: readonly [number, number][] = [[1000, 2000], [5000, 1000], [10000, 500], [Infinity, 300]];
/** The iterations of a levelled run with none given, by the activities it covers (the MCP server and the desktop's Risks screens). */
export const leveledIterations = (activities: number): number => LEVELED_ITERATIONS.find(([upTo]) => activities <= upTo)![1];
export interface MonteCarloOptions {
  iterations: number;
  seed?: number;
  onProgress?: (i: number) => void;
  /** each finished iteration's project finish (ms), as it is committed (a compute worker sends it out: kept if the worker is ended) */
  onIteration?: (finish: number) => void;
  /** Which risk values drive risk events: pre-response (default), post-response, or none. */
  riskEvents?: RiskPhase | 'off';
  /** Scheduling option overrides passed to scheduleProjects. */
  schedOptions?: Partial<SchedOptions>;
  /** Yield to the event loop every n iterations (default 5), and after any iteration that ends 200 ms or more after the
   *  last yield (a big schedule: status and cancel answer between iterations). */
  yieldEvery?: number;
  signal?: AbortSignal;
  /** Risk events given for this run (beside PROJRISK / TASKRISK): each happens with probability p and then adds its
   *  hours to the activities named (taskHours) and / or to the project finish (projectHours, working time on the
   *  project's calendar: a project-level delay). */
  events?: InlineEvent[];
  /** Duration ratio sampler: each activity's remaining duration times a ratio drawn per iteration. ratio_normal: a
   *  normal ratio clipped to [minRatio, maxRatio] (default mean 1.12, std 0.28, [0.3, 4]); ratio_empirical: with
   *  probability weight a ratio bootstrapped uniformly from ratios (only with at least 10 of them), else one from its
   *  normal (as ratio_normal) — the platform's blended slippage sampler, draw for draw. scope all (default): in place
   *  of three-point estimates; unestimated: only activities without one. */
  sampler?: Sampler;
  /** Rescale each three-point estimate so its mean is the activity's remaining duration. */
  reAnchor?: boolean;
  /** A date (minutes): the result says the chance of finishing by it. */
  deadline?: number;
  /** Where each finished iteration is kept as it is done (the MCP server: a file in the write root, mcp/keptRuns.ts): a run that
   *  stops (cancelled, failed, its process ended) is continued from it by a later run, which gives what an uninterrupted run gives. */
  store?: IterationStore;
  /** Also answer samples: each iteration's finish in working days and each milestone's finish (an export lists every iteration). */
  samples?: boolean;
  /** Resource level after each iteration (Primavera Risk Analysis's option of that name, item 29.7): each iteration's sampled schedule is
   *  levelled with the project's own levelling settings, and so is the deterministic run; finishes and criticality are the levelled ones. */
  level?: boolean;
}
/** The shape of one kept iteration (records are made and read here; the store only keeps them). */
export interface IterationLayout { activities: number; estimable: number; /** the estimable activities whose duration varies (kept) */ durations: number; risks: number; events: number }
/** Where a run keeps its finished iterations. */
export interface IterationStore {
  /** `inputs` is everything the result is made from (the store fingerprints it); `asked` the seed the call gave, `fresh` the one a run
   *  starting afresh uses. Returns the seed and the iterations kept by the run this one continues, in order (none when it starts afresh);
   *  throws, changing nothing, when there is no kept run there or it is not this one. */
  open(inputs: unknown, layout: IterationLayout, asked: number | undefined, fresh: number): Promise<{ seed: number; kept: Iterable<Uint8Array> }>;
  /** The run goes on after the first `count` kept iterations (anything after them is cut off). Returns how many kept iterations are
   *  made again (found damaged, or after a damaged one). */
  resumeAt(count: number): number;
  /** One finished iteration, kept before it returns (the bytes are reused afterwards); a throw fails the iteration. */
  add(record: Uint8Array): void;
  /** The run finished: what it kept goes. A message when that could not be removed. */
  finish(): string | undefined;
  /** The run stopped after `done` iterations: where they are kept, or null when none are (what this run made with none is removed). */
  stop(done: number): string | null;
}
export interface InlineEvent { name: string; p: number; taskHours: [string, number][]; projectHours: number }
export interface RatioNormal { mean?: number; std?: number; minRatio?: number; maxRatio?: number }
export type Sampler = (({ type: 'ratio_normal' } & RatioNormal) | { type: 'ratio_empirical'; ratios: number[]; weight: number; normal?: RatioNormal }) & { scope?: 'all' | 'unestimated' };

/** Mean of a three-point estimate under its distribution. */
export function estimateMean(e: { min: number; ml: number; max: number; dist: Dist }): number {
  const [a, b] = e.min <= e.max ? [e.min, e.max] : [e.max, e.min];
  const m = Math.min(b, Math.max(a, e.ml));
  return e.dist === 'none' ? e.ml : e.dist === 'uniform' ? (a + b) / 2 : e.dist === 'betapert' ? (a + 4 * m + b) / 6 : (a + m + b) / 3;
}
/** One ratio from a sampler, drawing from rng exactly as the platform's sampleRatio does (the empirical test only
 *  with at least 10 ratios; Box-Muller from two draws). */
// AGREED LIMIT (owner, 2026-11-28): the sampler's defaults — mean 1.12, std 0.28, ratios held to 0.3-4 (min_ratio, max_ratio), weight 0.66, an empirical draw
// only from 10 ratios or more (fewer: the normal, said) — the platform's own sampleRatio, given in monte_carlo's description, changed by sampler — why: item 26
// rule 4, "Defaults - agreed" (classified in item 76) — arbitrary by agreement (the platform's figures).
export function sampleRatio(s: Sampler, rng: () => number): number {
  if (s.type === 'ratio_empirical' && s.ratios.length >= 10 && rng() < s.weight) return s.ratios[Math.floor(rng() * s.ratios.length)];
  const n: RatioNormal = s.type === 'ratio_empirical' ? s.normal ?? {} : s;
  const u1 = Math.max(1e-9, rng()), u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.min(n.maxRatio ?? 4, Math.max(n.minRatio ?? 0.3, (n.mean ?? 1.12) + z * (n.std ?? 0.28)));
}

export interface HistogramBin { start: number; end: number; count: number; cumPct: number }
export interface Percentiles { P10: number; P50: number; P80: number; P90: number }
export interface ActivityResult {
  taskId: string; code: string; name: string; projId: string; milestone: boolean;
  /** % of iterations the activity was critical (total float <= 0). */
  criticality: number;
  /** Spearman rank correlation of its sampled duration with the project finish; null when the duration never varied. */
  sensitivity: number | null;
  deterministicFinish: number | null;
  meanFinish: number | null;
  p50Finish: number | null;
  p80Finish: number | null;
  minDur: number; meanDur: number; maxDur: number;
}
export interface MilestoneResult extends Percentiles { taskId: string; code: string; name: string; deterministic: number | null; mean: number }
export interface RiskEventResult { projRiskId: string; code: string; name: string; probability: number; hours: number; activities: number; triggeredPct: number }

export interface MonteCarloResult {
  /** The iterations the statistics are of (fewer than asked when the run was cancelled or failed: see partial). */
  iterations: number;
  /** Set when the run stopped early (cancelled, or an iteration failed) after at least one finished iteration; kept: where its
   *  iterations are kept (with a store), to continue it. */
  partial?: { stopped: 'cancelled' | 'failed'; requested: number; error?: string; kept?: string };
  /** With a store: the kept iterations of the run this one continued that were found damaged (a power loss), or came after a damaged
   *  one, and were run again (0 when none). */
  redone?: number;
  /** With a store: the iterations taken from the run this one continued. */
  resumed?: number;
  /** With a store: the finished run's kept iterations could not be removed (in words). */
  keptNote?: string;
  seed: number;
  elapsedMs: number;
  projIds: string[];
  dataDate: number | null;
  deterministicFinish: number;
  /** Project finish (latest early finish of the analysed projects) per iteration, minutes. */
  finishSamples: number[];
  percentiles: Percentiles;
  /** Each percentile's 95% band from the run's own finishes (percentileBand): narrower as the iterations grow (four times the iterations, half the band). */
  percentileBands: Record<keyof Percentiles, [number, number]>;
  /** The run levelled each iteration (opts.level). */
  leveled?: true;
  mean: number; min: number; max: number; stdDevDays: number;
  /** Share (0..1) of iterations finishing on or before the deterministic finish. */
  probDeterministic: number;
  /** With a deadline: share (0..1) of iterations finishing on or before it. */
  probDeadline?: number;
  /** The finishes in working days from the data date, on the first project's calendar (its hours per day). */
  days: { from: number | null; hoursPerDay: number; deterministic: number; mean: number; std: number; min: number; max: number; P10: number; P50: number; P80: number; P90: number;
    /** mean + k standard deviations (k = -3..3), in working days and as the date that many working days on */
    sigma: { k: number; days: number; date: number }[] };
  events: { name: string; probability: number; triggeredPct: number }[];
  histogram: HistogramBin[];
  /** Cumulative curve (S-curve): finish date vs. % of iterations finishing by then. */
  cumulative: { t: number; pct: number }[];
  /** All analysed activities, sorted by criticality desc. */
  activities: ActivityResult[];
  /** Activities with a varying duration, sorted by |rho| desc (tornado chart). */
  sensitivity: { taskId: string; code: string; name: string; rho: number }[];
  milestones: MilestoneResult[];
  risks: RiskEventResult[];
  /** With opts.samples, per iteration in the order finishSamples has them: the finish in working days from the data date (as days
   *  takes it) and each milestone's finish (minutes; null when it has none that iteration), in the order milestones lists them. */
  samples?: { finishDays: number[]; milestones: (number | null)[][] };
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  if (!sorted.length) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

// AGREED LIMIT (owner, 2026-11-30, item 29.7 D5): 95% — the band given with each finish percentile — why: a short run (a levelled one of a big
// programme) says how far its P-values can be trusted — necessary because a band needs a confidence; 95% is the usual one (1.96 standard errors).
export const BAND_Z = 1.96;
/** The 95% band of a percentile from the run's own finishes, free of any assumed distribution: the finishes at the ranks n·p ∓ 1.96·√(n·p·(1−p))
 *  (the binomial count of finishes below the true percentile); the narrowest it can be is the finish itself. */
export function percentileBand(sorted: ArrayLike<number>, p: number): [number, number] {
  const n = sorted.length;
  if (!n) return [NaN, NaN];
  const half = BAND_Z * Math.sqrt(n * p * (1 - p)), at = Math.ceil(p * n) - 1;
  const lo = Math.max(0, Math.floor(at - half)), hi = Math.min(n - 1, Math.ceil(at + half));
  return [sorted[lo], sorted[hi]];
}

/** Ranks with ties averaged (1-based). */
function ranks(v: ArrayLike<number>): Float64Array {
  const n = v.length;
  const idx = Array.from({ length: n }, (_x, i) => i).sort((a, b) => v[a] - v[b]);
  const r = new Float64Array(n);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && v[idx[j + 1]] === v[idx[i]]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k]] = avg;
    i = j + 1;
  }
  return r;
}

function pearson(x: ArrayLike<number>, y: ArrayLike<number>): number | null {
  const n = x.length;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; }
  mx /= n; my /= n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  if (sxx < 1e-12 || syy < 1e-12) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** Spearman rank correlation; null when either series is constant. */
export function spearman(x: ArrayLike<number>, y: ArrayLike<number>): number | null {
  if (x.length < 3) return null;
  return pearson(ranks(x), ranks(y));
}

const yieldNow = () => new Promise<void>((res) => setTimeout(res, 0));

interface Prepared {
  /** Rows of the analysed projects' TASK table, frozen copies taken when the run starts. */
  base: Row[];
  /** Positions of `base` rows in the TASK table. */
  pos: number[];
  taskRows: Row[];
  taskFields: string[];
  projRows: Row[];
  projFields: string[];
  shared: Record<string, Table>;
  /** The file's header: its P6 version picks the scheduler's placement rules (optionsFor), so an iteration schedules as `schedule` does. */
  header?: Db['header'];
}

function prepare(db: Db, projIds: string[]): Prepared {
  const s = new Set(projIds);
  const T = db.tables.TASK ?? { name: 'TASK', fields: [], rows: [] };
  const taskRows = T.rows.map((r) => (s.has(r.proj_id) ? { ...r } : r));
  const pos: number[] = [];
  taskRows.forEach((r, i) => { if (s.has(r.proj_id)) pos.push(i); });
  const shared: Record<string, Table> = {};
  // Tables the scheduler only reads: shallow copies so edits made while the run is in progress do not leak in.
  // (RSRCRATE: the resources' limits by date, which a levelling reads)
  for (const name of ['CALENDAR', 'TASKPRED', 'SCHEDOPTIONS', 'RSRC', 'TASKRSRC', 'PROJWBS', 'RSRCRATE']) {
    const t = db.tables[name];
    if (t) shared[name] = { name, fields: [...t.fields], rows: (name === 'TASKPRED' ? logicRelationships(db) : t.rows).map((r) => ({ ...r })) };
  }
  const P = db.tables.PROJECT ?? { name: 'PROJECT', fields: [], rows: [] };
  return { base: pos.map((i) => taskRows[i]), pos, taskRows, taskFields: [...T.fields], projRows: P.rows.map((r) => ({ ...r })), projFields: [...P.fields], shared, header: db.header };
}

/** Fresh scratch Db for one iteration: TASK rows of the analysed projects and PROJECT rows are copies; with `level`, the assignments too
 *  (a levelling writes their dates, and the scheduler reads an assignment's dates where it has no rate: shared, one iteration would
 *  change the next — the blind review of item 29.7). */
function scratch(p: Prepared, level = false): { db: Db; tasks: Row[] } {
  const trows = p.taskRows.slice();
  const tasks: Row[] = new Array(p.pos.length);
  for (let k = 0; k < p.pos.length; k++) trows[p.pos[k]] = tasks[k] = { ...p.base[k] };
  const db: Db = {
    ...(p.header ? { header: p.header } : {}),
    tables: {
      ...p.shared,
      TASK: { name: 'TASK', fields: [...p.taskFields], rows: trows },
      PROJECT: { name: 'PROJECT', fields: [...p.projFields], rows: p.projRows.map((r) => ({ ...r })) },
      ...(level && p.shared.TASKRSRC ? { TASKRSRC: { name: 'TASKRSRC', fields: [...p.shared.TASKRSRC.fields], rows: p.shared.TASKRSRC.rows.map((r) => ({ ...r })) } } : {}),
    },
  };
  return { db, tasks };
}

/** A levelling of an iteration's schedule (level: true), with the project's own settings; refused in words when it cannot level. */
/** Level an iteration as P6 does with "Preserve scheduled early and late dates" cleared, whatever the project stores (owner 2026-11-30, item 29.7):
 *  forward and backward, so its Total Float, and the criticality read from it, take the levelling in (an activity that drives the finish by
 *  waiting for a resource is critical); with the dates preserved, the float stays the logic's. The rest of the project's levelling settings apply. */
function levelOrThrow(db: Db, projIds: string[], over: Partial<SchedOptions>): void {
  const r = levelResources(db, projIds, { schedule: over, justScheduled: true, preserve: false });
  // (the leveller's refusal reads "Not leveled: <why>.": said once, as an iteration's)
  if (r.refused) throw new DataError('level_failed', `An iteration could not be levelled: ${r.refused.replace(/^Not leveled:\s*/, '')}`, 'Fix what the message names, or run monte_carlo without level; nothing was changed.');
}
/** The finish of an iteration after levelling: the latest of its activities' finishes as levelled (remaining finish), or actual finish. */
function leveledFinish(tasks: Row[]): number {
  let f = -Infinity;
  for (const t of tasks) { const x = parseP6Date(t.act_end_date || t.reend_date || t.early_end_date); if (x != null && x > f) f = x; }
  return f;
}
/** An activity's finish in an iteration: as levelled (its remaining finish) when the run levels, else the early finish. */
const finishAt = (t: Row, level: boolean) => parseP6Date(level ? t.reend_date || t.early_end_date : t.early_end_date);

function finishOf(res: ReturnType<typeof scheduleProjects>, projIds: string[]): number {
  let f = -Infinity;
  for (const id of projIds) { const x = res.projects[id]?.finish; if (x != null && x > f) f = x; }
  return Number.isFinite(f) ? f : (res.stats.finish ?? NaN);
}

function scheduleOrThrow(db: Db, projIds: string[], over: Partial<SchedOptions>) {
  const res = scheduleProjects(db, projIds, over);
  if (!res.ok) {
    const why = scheduleRefusal('the schedule cannot be calculated', res.findings.filter((f) => f.severity === 'error' || f.severity === 'fatal').map((f) => f.message));
    throw new DataError('schedule_failed', why.message, why.hint ?? 'Fix what the message names, then call monte_carlo again; nothing was changed.');
  }
  return res;
}

/** Each iteration's schedule is garbage once its finishes are kept, and V8 collects it only near its heap limit, which
 *  a host may set above the memory it really has (80,000 activities: 2.2 GB at 200 iterations, killed at 1,000). In
 *  Node, a full collection whenever 256 MB more is in use than after the last one keeps the run near what it holds. */
const gcNow: (() => void) | null = (() => {
  const getB = (globalThis as { process?: { getBuiltinModule?: (m: string) => any } }).process?.getBuiltinModule;
  if (!getB) return null; // the desktop's renderer
  try { getB('v8').setFlagsFromString('--expose-gc'); return getB('vm').runInNewContext('gc') as () => void; } catch { return null; }
})();
let gcBase = 0;
function collectGarbage(): void {
  if (!gcNow) return;
  const used = (globalThis as any).process.memoryUsage().heapUsed as number;
  if (used - gcBase < 256 * 1048576) return;
  gcNow();
  gcBase = (globalThis as any).process.memoryUsage().heapUsed;
}

/** Test-only: make the iteration at this index throw (failAt: before it is scheduled; failAccountingAt: after, while its results are worked out). */
export const testHooks: { failAt: number | null; failAccountingAt: number | null } = { failAt: null, failAccountingAt: null };

export async function runMonteCarlo(db: Db, projIds: string[], opts: MonteCarloOptions): Promise<MonteCarloResult> {
  const t0 = Date.now();
  const requested = Math.max(1, Math.floor(opts.iterations));
  let iterations = requested; // (after the loop: the iterations that finished)
  let seed = (opts.seed ?? Math.floor(Math.random() * 2 ** 31)) >>> 0;
  const over = opts.schedOptions ?? {};
  const yieldEvery = Math.max(1, opts.yieldEvery ?? 5);
  const prep = prepare(db, projIds);
  const n = prep.base.length;
  if (!n) throw new DataError('bad_input', `${projIds.length === 1 ? 'The project has' : 'The projects have'} no activities, so there is nothing to simulate.`, 'Add activities first (edit add_activity), then call monte_carlo again.');

  // Deterministic run (current remaining durations)
  const level = opts.level === true;
  const det = scratch(prep, level);
  const detRes = scheduleOrThrow(det.db, projIds, over);
  if (level) levelOrThrow(det.db, projIds, over);
  const deterministicFinish = level ? leveledFinish(det.tasks) : finishOf(detRes, projIds);
  const detEF = det.tasks.map((t) => finishAt(t, level));

  // What varies per activity
  const ests = getEstimates(db);
  const estimable = prep.base.map(isEstimable);
  const baseDur = prep.base.map(remainingHours);
  const est: (Estimate | null)[] = prep.base.map((t, k) => {
    const e = estimable[k] ? ests.get(t.task_id) ?? null : null;
    if (!e || !opts.reAnchor) return e;
    // re-anchored: the same shape, scaled so its mean is the remaining duration
    const m = estimateMean(e), f = m > 0 ? baseDur[k] / m : 1;
    return { ...e, min: e.min * f, ml: e.ml * f, max: e.max * f };
  });
  // a ratio is drawn for every open activity the sampler covers, milestones (zero length) too, as the platform's
  // forecast does, so the generator's sequence stays the same; only activities with a duration use it
  const sampler = opts.sampler;
  const drawK = sampler ? prep.base.map((t, k) => !t.act_end_date && !isSummary(t) && (sampler.scope !== 'unestimated' || !est[k])) : [];
  const ratioK = sampler ? prep.base.map((_t, k) => drawK[k] && estimable[k]) : [];
  const phase = opts.riskEvents ?? 'pre';
  const kOf = new Map(prep.base.map((t, k) => [t.task_id, k]));
  const riskEvents = phase === 'off' ? [] : risksOf(db, projIds).filter((r) => r.status_code !== 'RS_Rejected').map((r) => ({
    row: r, p: riskProbability(r, phase), hours: riskScheduleHours(r, phase),
    ks: linkedTasks(db, r.proj_risk_id).map((id) => kOf.get(id)).filter((k): k is number => k != null && estimable[k]),
  })).filter((e) => e.p > 0 && e.hours > 0 && e.ks.length);
  const riskHits = new Array<number>(riskEvents.length).fill(0);
  // Activities whose duration may vary: tracked for sensitivity
  const varies = new Set<number>();
  for (let k = 0; k < n; k++) { const e = est[k]; if (e && e.dist !== 'none' && Math.abs(e.max - e.min) > 1e-9) varies.add(k); if (e && Math.abs(e.ml - baseDur[k]) > 1e-9) varies.add(k); if (ratioK[k] && baseDur[k] > 0) varies.add(k); }
  for (const e of riskEvents) for (const k of e.ks) varies.add(k);
  const inline = (opts.events ?? []).map((e) => ({ ...e, hits: 0, ks: e.taskHours.map(([id, h]) => [kOf.get(id), h] as const).filter((x): x is readonly [number, number] => x[0] != null && estimable[x[0]]) }));
  for (const e of inline) for (const [k] of e.ks) varies.add(k);
  const cals = calendarResolver(db, []), proj0 = rows(db, 'PROJECT').find((p) => p.proj_id === projIds[0]);
  const pcal = cals.fallback(proj0?.clndr_id ?? '');
  const tracked = [...varies];
  const durSamples = tracked.map(() => new Float64Array(iterations));
  const durStats = Array.from({ length: n }, (_x, k) => ({ min: Infinity, max: -Infinity, sum: 0, base: baseDur[k] }));

  let finishes = new Float64Array(iterations);
  const critCount = new Uint32Array(n);
  // each activity's early finish per iteration, as minutes from its first one (4 bytes, exact within 31 years):
  // 1,000 iterations of 80,000 activities hold 320 MB, not 640
  const efSamples = Array.from({ length: n }, () => new Float32Array(iterations));
  const efAnchor = new Float64Array(n).fill(NaN);
  const dur = new Float64Array(n);
  const efNow = new Float64Array(n), critNow = new Uint8Array(n); // (one iteration's, until it has fully succeeded)

  // One iteration's results, worked out before it is committed (commit), and as a store keeps them (record / read)
  const estK = prep.base.flatMap((_t, k) => (estimable[k] ? [k] : []));
  // An estimable activity whose duration never depends on the generator (no ratio drawn for it, no estimate or a fixed one, no risk or
  // event on it): its value, worked out once exactly as the loop makes it; null for one drawn each iteration. A record keeps only the
  // durations that vary (review 4L-13 M3: 8 bytes per estimable activity per iteration was 60 MB for 5,000 activities x 1,000).
  const drawn = Symbol('drawn');
  const fixedDur = (k: number): number | null => {
    if (varies.has(k) || (sampler && drawK[k])) return null;
    const e = est[k];
    if (!e) return baseDur[k];
    try { return Math.max(0, sampleDuration(e, () => { throw drawn; })); } catch (x) { if (x === drawn) return null; throw x; }
  };
  const durK: number[] = [], fixK: number[] = [], fixV: number[] = [];
  for (const k of estK) { const v = fixedDur(k); if (v == null) durK.push(k); else { fixK.push(k); fixV.push(v); } }
  const efRel = new Float32Array(n); // each activity's early finish from its anchor (as efSamples holds it)
  const ancK: number[] = [], ancV: number[] = []; // anchors set by this iteration (the first finite early finish of an activity)
  const hitR = new Uint8Array(riskEvents.length), hitI = new Uint8Array(inline.length);
  const commit = (it: number, fin: number) => {
    finishes[it] = fin;
    for (let j = 0; j < tracked.length; j++) durSamples[j][it] = dur[tracked[j]];
    for (let k = 0; k < n; k++) {
      if (estimable[k]) {
        const s = durStats[k];
        if (dur[k] < s.min) s.min = dur[k];
        if (dur[k] > s.max) s.max = dur[k];
        s.sum += dur[k];
      }
      efSamples[k][it] = efRel[k];
      critCount[k] += critNow[k];
    }
    for (let i = 0; i < ancK.length; i++) efAnchor[ancK[i]] = ancV[i];
    for (let j = 0; j < hitR.length; j++) riskHits[j] += hitR[j];
    for (let j = 0; j < hitI.length; j++) inline[j].hits += hitI[j];
  };
  // a record: rng position (u32), finish (f64), the durations that vary (f64; the others are fixedDur's), every activity's early finish
  // from its anchor (f32), critical (bits), risks and events that happened (bits), then the anchors set (count, then k u32 and value f64)
  const bits = (m: number) => Math.ceil(m / 8);
  const fixed = 4 + 8 + 8 * durK.length + 4 * n + bits(n) + bits(hitR.length) + bits(hitI.length) + 4;
  let recBuf: Uint8Array | null = null;
  const record = (rngState: number, fin: number): Uint8Array => {
    const len = fixed + 12 * ancK.length;
    if (!recBuf || recBuf.length < len) recBuf = new Uint8Array(fixed + 12 * n);
    const b = recBuf.subarray(0, len), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    b.fill(0);
    let o = 0;
    v.setUint32(o, rngState, true); o += 4;
    v.setFloat64(o, fin, true); o += 8;
    for (const k of durK) { v.setFloat64(o, dur[k], true); o += 8; }
    for (let k = 0; k < n; k++) { v.setFloat32(o, efRel[k], true); o += 4; }
    const flags = (src: ArrayLike<number>) => { for (let i = 0; i < src.length; i++) if (src[i]) b[o + (i >> 3)] |= 1 << (i & 7); o += bits(src.length); };
    flags(critNow); flags(hitR); flags(hitI);
    v.setUint32(o, ancK.length, true); o += 4;
    for (let i = 0; i < ancK.length; i++) { v.setUint32(o, ancK[i], true); v.setFloat64(o + 4, ancV[i], true); o += 12; }
    return b;
  };
  /** A kept record into the iteration's values (as the loop leaves them); the rng position and finish, or null when it is not whole. */
  const read = (b: Uint8Array): { rngState: number; fin: number } | null => {
    if (b.length < fixed || (b.length - fixed) % 12 !== 0) return null;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let o = 0;
    const rngState = v.getUint32(o, true); o += 4;
    const fin = v.getFloat64(o, true); o += 8;
    for (const k of durK) { dur[k] = v.getFloat64(o, true); o += 8; }
    for (let i = 0; i < fixK.length; i++) dur[fixK[i]] = fixV[i];
    for (let k = 0; k < n; k++) { efRel[k] = v.getFloat32(o, true); o += 4; }
    const flags = (dst: Uint8Array) => { for (let i = 0; i < dst.length; i++) dst[i] = (b[o + (i >> 3)] >> (i & 7)) & 1; o += bits(dst.length); };
    flags(critNow); flags(hitR); flags(hitI);
    const count = v.getUint32(o, true); o += 4;
    if (b.length !== fixed + 12 * count) return null;
    ancK.length = 0; ancV.length = 0;
    for (let i = 0; i < count; i++) { const k = v.getUint32(o, true); if (k >= n) return null; ancK.push(k); ancV.push(v.getFloat64(o + 4, true)); o += 12; }
    return { rngState, fin };
  };

  // a run continued from a store: its kept iterations are taken in exactly as the loop commits them, and the generator goes on from
  // where the last one left it (so the iterations after them are those an uninterrupted run makes)
  let done = 0;
  const store = opts.store;
  let rng = mulberry32(seed), redone = 0;
  if (store) {
    const inputs = { format: 2, projIds, iterations: requested, phase, deadline: opts.deadline ?? null, over, sampler: sampler ?? null, reAnchor: !!opts.reAnchor, ...(level ? { level: true } : {}),
      // the data the iterations schedule, as it reads it (review 4L-13 M1): what the tables say, not how they are laid out in memory (a
      // project built here, saved and opened again is the same run; a project's place in the EPS is not read), and the options the
      // scheduler takes from them and from what is not rows (the field list, the file header's P6 version)
      data: dataDigest({ ...prep.shared, TASK: { rows: prep.taskRows }, PROJECT: { rows: prep.projRows } }, { PROJECT: PROJECT_PLACE_FIELDS }),
      scheduler: ((d) => projIds.map((id) => { const p = d.tables.PROJECT.rows.find((r) => r.proj_id === id); return p ? optionsFor(d, p, over) : null; }))(scratch(prep).db),
      est, risks: riskEvents.map((e) => ({ id: e.row.proj_risk_id, p: e.p, hours: e.hours, ks: e.ks })), events: inline.map((e) => ({ name: e.name, p: e.p, ks: e.ks, projectHours: e.projectHours })) };
    const o = await store.open(inputs, { activities: n, estimable: estK.length, durations: durK.length, risks: hitR.length, events: hitI.length }, opts.seed != null ? opts.seed >>> 0 : undefined, seed);
    seed = o.seed; rng = mulberry32(seed);
    for (const b of o.kept) {
      if (done >= iterations) break;
      const r = read(b);
      if (!r) break; // a damaged record: it and what follows are made again
      commit(done, r.fin);
      rng.setState(r.rngState);
      done++;
      opts.onIteration?.(r.fin);
    }
    redone = store.resumeAt(done);
    if (done) opts.onProgress?.(done);
  }
  const resumed = done;

  let lastYield = Date.now();
  // a run that is cancelled, or fails, after some iterations goes on with the ones it finished (marked partial)
  let stopped: { by: 'cancelled' | 'failed'; error?: Error } | null = null;
  try {
  for (let it = done; it < iterations; it++) {
    if (opts.signal?.aborted) { stopped = { by: 'cancelled' }; break; }
    if (testHooks.failAt === it) throw new Error('test failure');
    const { db: sdb, tasks } = scratch(prep, level);
    for (let k = 0; k < n; k++) {
      const e = est[k];
      if (sampler && drawK[k]) { const ratio = sampleRatio(sampler, rng); dur[k] = ratioK[k] ? baseDur[k] * Math.max(0, ratio) : baseDur[k]; }
      else dur[k] = e ? Math.max(0, sampleDuration(e, rng)) : baseDur[k];
    }
    hitR.fill(0); hitI.fill(0); // (counted once the iteration is done)
    for (let j = 0; j < riskEvents.length; j++) {
      const ev = riskEvents[j];
      if (rng() < ev.p) { hitR[j] = 1; for (const k of ev.ks) dur[k] += ev.hours; }
    }
    let projDelay = 0;
    for (let j = 0; j < inline.length; j++) { const ev = inline[j]; if (rng() < ev.p) { hitI[j] = 1; for (const [k, h] of ev.ks) dur[k] += h; projDelay += ev.projectHours; } }
    for (let k = 0; k < n; k++) {
      if (!estimable[k]) continue;
      if (dur[k] !== baseDur[k]) tasks[k].remain_drtn_hr_cnt = String(dur[k]);
    }
    const res = scheduleOrThrow(sdb, projIds, over);
    if (level) levelOrThrow(sdb, projIds, over);
    // everything this iteration adds is worked out first and committed in one go below, so a failure anywhere in it leaves the
    // statistics exactly as the `done` finished iterations made them
    let fin = level ? leveledFinish(tasks) : finishOf(res, projIds);
    if (projDelay > 0 && Number.isFinite(fin)) fin = pcal.addWork(fin, Math.round(projDelay * 60));
    for (let k = 0; k < n; k++) {
      const t = tasks[k], ef = finishAt(t, level);
      efNow[k] = ef == null ? NaN : ef;
      critNow[k] = !t.act_end_date && t.total_float_hr_cnt !== '' && t.total_float_hr_cnt != null && Number(t.total_float_hr_cnt) <= 0 && !isSummary(t) ? 1 : 0;
    }
    if (testHooks.failAccountingAt === it) throw new Error('test failure in the accounting');
    ancK.length = 0; ancV.length = 0;
    for (let k = 0; k < n; k++) {
      if (Number.isNaN(efNow[k])) { efRel[k] = NaN; continue; }
      if (Number.isNaN(efAnchor[k])) { ancK.push(k); ancV.push(efNow[k]); efRel[k] = 0; } else efRel[k] = efNow[k] - efAnchor[k];
    }
    store?.add(record(rng.state(), fin)); // kept before it counts: a run stopped later continues after it
    commit(it, fin);
    done = it + 1;
    opts.onIteration?.(fin);
    opts.onProgress?.(it + 1);
    if (it + 1 < iterations && ((it + 1) % yieldEvery === 0 || Date.now() - lastYield >= 200)) { collectGarbage(); await yieldNow(); lastYield = Date.now(); }
  }
  } catch (e) { stopped = { by: 'failed', error: e as Error }; } // (a cancel is the break above; anything thrown is a failure, with its cause)
  // what the store keeps: gone once the run finished; else where it is, to continue the run
  const kept = stopped ? store?.stop(done) ?? null : null;
  const keptNote = !stopped && store ? store.finish() : undefined;
  if (stopped) {
    // none finished: the run is an error as it was (a cancelled run says so)
    if (done < 1) throw stopped.by === 'cancelled' ? new Error('Risk analysis cancelled.') : stopped.error;
    iterations = done;
    finishes = finishes.subarray(0, done);
    for (let k = 0; k < n; k++) efSamples[k] = efSamples[k].subarray(0, done);
    for (let j = 0; j < tracked.length; j++) durSamples[j] = durSamples[j].subarray(0, done);
  }

  // Finish distribution
  const sorted = Float64Array.from(finishes).sort();
  let sum = 0, sq = 0;
  for (const f of sorted) sum += f;
  const mean = sum / iterations;
  for (const f of sorted) sq += (f - mean) ** 2;
  const percentiles: Percentiles = { P10: percentile(sorted, 0.1), P50: percentile(sorted, 0.5), P80: percentile(sorted, 0.8), P90: percentile(sorted, 0.9) };
  const percentileBands = { P10: percentileBand(sorted, 0.1), P50: percentileBand(sorted, 0.5), P80: percentileBand(sorted, 0.8), P90: percentileBand(sorted, 0.9) };
  let onTime = 0;
  for (const f of sorted) if (f <= deterministicFinish) onTime++;

  // Histogram in whole-day bins (at most ~40 bins)
  const min = sorted[0], max = sorted[sorted.length - 1];
  const d0 = Math.floor(min / MIN_PER_DAY) * MIN_PER_DAY;
  const spanDays = Math.max(1, Math.ceil((max - d0 + 1) / MIN_PER_DAY));
  const binDays = Math.max(1, Math.ceil(spanDays / 40));
  const nb = Math.max(1, Math.ceil(spanDays / binDays));
  const counts = new Array<number>(nb).fill(0);
  for (const f of sorted) counts[Math.min(nb - 1, Math.floor((f - d0) / (binDays * MIN_PER_DAY)))]++;
  let cum = 0;
  const histogram: HistogramBin[] = counts.map((c, i) => {
    cum += c;
    return { start: d0 + i * binDays * MIN_PER_DAY, end: d0 + (i + 1) * binDays * MIN_PER_DAY, count: c, cumPct: (100 * cum) / iterations };
  });
  const cumulative: { t: number; pct: number }[] = [];
  const stepC = Math.max(1, Math.floor(iterations / 200));
  for (let i = 0; i < iterations; i++) {
    if (i + 1 < iterations && sorted[i + 1] === sorted[i]) continue;
    if (i % stepC !== 0 && i !== iterations - 1 && cumulative.length) continue;
    cumulative.push({ t: sorted[i], pct: (100 * (i + 1)) / iterations });
  }
  if (cumulative[cumulative.length - 1]?.pct !== 100) cumulative.push({ t: max, pct: 100 });

  // Per activity
  const finishesOf = (k: number) => { const a = efSamples[k].filter((x) => Number.isFinite(x)).sort(), out = new Float64Array(a.length); for (let i = 0; i < a.length; i++) out[i] = a[i] + efAnchor[k]; return out; };
  const rho = new Map<number, number | null>();
  tracked.forEach((k, j) => rho.set(k, spearman(durSamples[j], finishes)));
  const activities: ActivityResult[] = prep.base.map((t, k) => {
    const efs = finishesOf(k);
    const s = durStats[k];
    return {
      taskId: t.task_id, code: t.task_code || t.task_id, name: t.task_name ?? '', projId: t.proj_id, milestone: isMile(t),
      criticality: (100 * critCount[k]) / iterations,
      sensitivity: rho.get(k) ?? null,
      deterministicFinish: detEF[k],
      meanFinish: efs.length ? efs.reduce((a, b) => a + b, 0) / efs.length : null,
      p50Finish: efs.length ? percentile(efs, 0.5) : null,
      p80Finish: efs.length ? percentile(efs, 0.8) : null,
      minDur: estimable[k] ? s.min : 0, meanDur: estimable[k] ? s.sum / iterations : 0, maxDur: estimable[k] ? s.max : 0,
    };
  });
  const sensitivity = activities.filter((a) => a.sensitivity != null).map((a) => ({ taskId: a.taskId, code: a.code, name: a.name, rho: a.sensitivity! }))
    .sort((a, b) => Math.abs(b.rho) - Math.abs(a.rho));
  const mileK: number[] = [];
  const milestones: MilestoneResult[] = prep.base.flatMap((t, k) => {
    if (!isMile(t) || t.act_end_date) return [];
    const efs = finishesOf(k);
    if (!efs.length) return [];
    mileK.push(k);
    return [{
      taskId: t.task_id, code: t.task_code || t.task_id, name: t.task_name ?? '', deterministic: detEF[k], mean: efs.reduce((a, b) => a + b, 0) / efs.length,
      P10: percentile(efs, 0.1), P50: percentile(efs, 0.5), P80: percentile(efs, 0.8), P90: percentile(efs, 0.9),
    }];
  });
  const risks: RiskEventResult[] = riskEvents.map((e, j) => ({
    projRiskId: e.row.proj_risk_id, code: e.row.risk_code ?? '', name: e.row.risk_name ?? '', probability: e.p, hours: e.hours, activities: e.ks.length,
    triggeredPct: (100 * riskHits[j]) / iterations,
  }));
  activities.sort((a, b) => b.criticality - a.criticality || a.code.localeCompare(b.code, undefined, { numeric: true }));

  // in working days from the data date on the first project's calendar, with sigma marks
  const from = detRes.stats.dataDate, hpdP = pcal.hoursPerDay() || 8;
  const wd = (t: number) => (from == null || !Number.isFinite(t) ? NaN : pcal.workBetween(from, t) / 60 / hpdP);
  const wds = Float64Array.from(sorted, wd);
  const wMean = wds.reduce((x, y) => x + y, 0) / iterations, wStd = Math.sqrt(wds.reduce((x, y) => x + (y - wMean) ** 2, 0) / iterations);
  // a count of working days from the data date back to a date: counted on from the nearest date whose count is known (the data date, the
  // deterministic finish, each iteration's finish), not walked from the data date, whose walk ends a programme levelled decades out
  const known = from == null ? [] : [{ w: 0, t: pcal.nextWorkStart(from) }, ...[deterministicFinish, ...sorted].filter(Number.isFinite).map((t) => ({ w: pcal.workBetween(from, t), t }))];
  const at = (d: number) => {
    if (from == null) return NaN;
    const m = Math.max(0, Math.round(d * hpdP * 60));
    let k = known[0];
    for (const x of known) if (Math.abs(x.w - m) < Math.abs(k.w - m)) k = x;
    return m >= k.w ? pcal.addWork(k.t, m - k.w) : pcal.subWork(k.t, k.w - m);
  };
  const days = {
    from, hoursPerDay: hpdP, deterministic: wd(deterministicFinish), mean: wMean, std: wStd, min: wds[0], max: wds[wds.length - 1],
    P10: percentile(wds, 0.1), P50: percentile(wds, 0.5), P80: percentile(wds, 0.8), P90: percentile(wds, 0.9),
    sigma: [-3, -2, -1, 0, 1, 2, 3].map((k) => ({ k, days: wMean + k * wStd, date: at(wMean + k * wStd) })),
  };
  let byDeadline = 0;
  if (opts.deadline != null) for (const f of sorted) if (f <= opts.deadline) byDeadline++;

  return {
    days, events: inline.map((e) => ({ name: e.name, probability: e.p, triggeredPct: (100 * e.hits) / iterations })), ...(opts.deadline != null ? { probDeadline: byDeadline / iterations } : {}),
    iterations, seed, elapsedMs: Date.now() - t0, projIds: [...projIds], dataDate: detRes.stats.dataDate,
    deterministicFinish, finishSamples: Array.from(finishes), percentiles, percentileBands, ...(level ? { leveled: true as const } : {}),
    mean, min, max, stdDevDays: Math.sqrt(sq / iterations) / MIN_PER_DAY,
    probDeterministic: onTime / iterations, histogram, cumulative, activities, sensitivity, milestones, risks,
    ...(stopped ? { partial: { stopped: stopped.by, requested, ...(stopped.error && stopped.by === 'failed' ? { error: stopped.error.message } : {}), ...(kept ? { kept } : {}) } } : {}),
    ...(store ? { resumed } : {}), ...(redone ? { redone } : {}), ...(keptNote ? { keptNote } : {}),
    // (each milestone's finish exactly as finishesOf makes it, before sorting)
    ...(opts.samples ? { samples: { finishDays: Array.from(finishes, wd), milestones: mileK.map((k) => Array.from(efSamples[k], (x) => (Number.isFinite(x) ? x + efAnchor[k] : null))) } } : {}),
  };
}
