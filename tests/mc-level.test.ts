// Item 29.7 (owner 2026-11-30): Monte Carlo levels each iteration when asked, as Primavera Risk Analysis's "Resource level after each iteration"
// (the deterministic run too, with the project's own levelling settings); a levelled run with no iterations takes them by the programme's size;
// every answer gives each P-value's 95% band from the run's own finishes; levelled runs go at most the CPU count less one at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { leveledIterations, LEVELED_ITERATIONS, percentile, percentileBand, testHooks } from '../core/risk/montecarlo.ts';
import { parseP6Date } from '../core/dates.ts';
import { monteCarloCounts } from '../mcp/workset.ts';
import { setRoots } from '../mcp/runtime.ts';

setRoots(null, mkdtempSync(join(tmpdir(), 'p6-mc-level-')));
process.env.SCHEDULECRAFT_COMPUTE_WORKERS = '0';
const call = async (name: string, args: Record<string, unknown>) => {
  const { callEngineTool: callTool, toolResult } = await import('../mcp/server.ts');
  const r = await callTool(name, args);
  return { err: r.isError, d: toolResult(r.out, r.isError).structuredContent as any };
};
/** Two chains of four activities each; with crew, each activity takes the one crew of capacity 1 (so the chains cannot overlap). */
async function project(crew: boolean) {
  const np = (await call('new_project', { currency: 'USD', id: `LV${Math.random().toString(36).slice(2, 6)}`, start: '2026-03-02' })).d;
  const ops: unknown[] = crew ? [{ op: 'add_resource', id: 'crew', name: 'Crew', max_units_per_hour: 1 }] : [];
  for (const c of ['A', 'B']) for (let i = 1; i <= 4; i++) {
    ops.push({ op: 'add_activity', id: `${c}${i}`, name: `${c}${i}`, duration_days: 5 }, ...(i > 1 ? [{ op: 'add_relationship', pred: `${c}${i - 1}`, succ: `${c}${i}` }] : []));
    if (crew) ops.push({ op: 'assign_resource', activity: `${c}${i}`, resource: 'crew', units_per_day: 8 });
  }
  assert.equal((await call('edit', { handle: np.handle, owner_key: np.owner_key, operations: ops })).err, false);
  await call('schedule', { handle: np.handle, owner_key: np.owner_key });
  return np as { handle: string; owner_key: string };
}
const est = { default_estimates: { min_pct: 80, max_pct: 140 } };

test('level: true levels each iteration and the deterministic run with the project’s settings: the levelled finish is level_resources’, later than the logic’s', async () => {
  const p = await project(true);
  const plain = (await call('monte_carlo', { handle: p.handle, iterations: 60, seed: 5, ...est })).d;
  const lev = (await call('monte_carlo', { handle: p.handle, iterations: 60, seed: 5, level: true, ...est })).d;
  assert.equal(lev.leveled, true);
  assert.equal(plain.leveled, undefined);
  // the levelled deterministic finish is the finish level_resources gives the same project (independently: the latest levelled finish of its rows)
  const done = await call('level_resources', { handle: p.handle, owner_key: p.owner_key });
  assert.equal(done.err, false, JSON.stringify(done.d).slice(0, 200));
  const tbl = (await call('read_table', { handle: p.handle, table: 'TASK' })).d, col = (c: string) => tbl.columns.indexOf(c);
  const latest = tbl.rows.map((r: string[]) => r[col('reend_date')] || r[col('early_end_date')]).sort().at(-1);
  assert.equal(lev.deterministic_finish, latest.slice(0, 16));
  // two chains of 20 days on one crew: 40 days levelled, 20 from the logic
  assert.ok(parseP6Date(lev.deterministic_finish)! > parseP6Date(plain.deterministic_finish)!, `${lev.deterministic_finish} after ${plain.deterministic_finish}`);
  for (const k of ['P10', 'P50', 'P90']) assert.ok(parseP6Date(lev.finish[k])! > parseP6Date(plain.finish[k])!, k);
  // same seed, same levelled answer
  const again = (await call('monte_carlo', { handle: p.handle, iterations: 60, seed: 5, level: true, ...est })).d;
  assert.deepEqual(again.finish, lev.finish);
});

test('a project with no resource limit levels to the logic’s own answer; level must be true or false', async () => {
  const p = await project(false);
  const plain = (await call('monte_carlo', { handle: p.handle, iterations: 40, seed: 9, ...est })).d;
  const lev = (await call('monte_carlo', { handle: p.handle, iterations: 40, seed: 9, level: true, ...est })).d;
  assert.deepEqual(lev.finish, plain.finish);
  assert.equal(lev.deterministic_finish, plain.deterministic_finish);
  const bad = await call('monte_carlo', { handle: p.handle, iterations: 40, level: 'yes' });
  assert.equal(bad.err, true);
  assert.match(bad.d.error.message, /level must be true or false/); // (the server's check of every switch)
});

test('a levelled run with no iterations takes them by size (the agreed table); given iterations or an unlevelled run are as before', () => {
  assert.deepEqual(LEVELED_ITERATIONS.map(([u, n]) => [u, n]), [[1000, 2000], [5000, 1000], [10000, 500], [Infinity, 300]]);
  for (const [n, it] of [[1, 2000], [1000, 2000], [1001, 1000], [5000, 1000], [5001, 500], [10000, 500], [10001, 300], [80000, 300]] as const) assert.equal(leveledIterations(n), it, String(n));
  assert.deepEqual(monteCarloCounts({ level: true }, 11426), { iterations: 300, bySize: true });
  assert.deepEqual(monteCarloCounts({ level: true, iterations: 5000 }, 11426), { iterations: 5000 });
  assert.deepEqual(monteCarloCounts({}, 11426), { iterations: 2000 });
  assert.deepEqual(monteCarloCounts({ level: false }, 500), { iterations: 2000 });
});

test('each P-value’s 95% band: from the run’s own finishes, around the P-value, about half as wide with four times the iterations', async () => {
  const sorted = Float64Array.from({ length: 1000 }, (_, i) => i);
  const [lo, hi] = percentileBand(sorted, 0.9);
  assert.ok(lo <= percentile(sorted, 0.9) && percentile(sorted, 0.9) <= hi);
  // the ranks 1000·0.9 ∓ 1.96·√(1000·0.9·0.1) = 899 ∓ 18.6 (independently: the binomial count's 95% range)
  assert.deepEqual([lo, hi], [880, 918]);
  const wide = (n: number) => { const s = Float64Array.from({ length: n }, (_, i) => i / n); const [a, b] = percentileBand(s, 0.9); return b - a; };
  assert.ok(Math.abs(wide(4000) / wide(1000) - 0.5) < 0.06, `${wide(4000) / wide(1000)}`);
  const p = await project(true);
  const r = (await call('monte_carlo', { handle: p.handle, iterations: 200, seed: 2, level: true, ...est })).d;
  for (const k of ['P10', 'P50', 'P80', 'P90']) assert.ok(r.finish_bands[k].from <= r.finish[k] && r.finish[k] <= r.finish_bands[k].to, `${k}: ${JSON.stringify(r.finish_bands[k])} ${r.finish[k]}`);
});

test('the description tells the agent the time a levelled iteration takes by size, the defaults, and to say the time and push back on a request of hours', async () => {
  const { engineToolsList } = await import('../mcp/server.ts');
  const d = engineToolsList().find((t: any) => t.name === 'monte_carlo')!.description;
  assert.match(d, /Resource level after each iteration/);
  assert.match(d, /0\.05-0\.2 s under 1,000 activities, 0\.8 s at 2-6k, 3\.8 s at 11k, 8 s at 16k/);
  assert.match(d, /as P6 levels with "Preserve scheduled early and late dates" cleared, whatever the project stores: forward and backward/);
  // measured where, and the worst case: the run's own time left is what to tell the user (owner 2026-11-30: the figures are one machine's)
  assert.match(d, /take these as the worst case \(the hosted server, 2 vCPU and 8 GiB, is the smallest the platform runs on\): a larger server or a PC is faster, and job_status gives the run\u2019s own time left/);
  // this server's own processors and cap, from the machine it runs on
  const { cpus } = await import('node:os');
  assert.ok(d.includes(`on this server ${cpus().length} processor${cpus().length === 1 ? '' : 's'}, so ${Math.max(1, cpus().length - 1)} at a time`), d.slice(d.indexOf('Levelled runs go'), d.indexOf('Levelled runs go') + 200));
  assert.match(d, /up to 1,000 — 2,000 iterations; 1,001-5,000 — 1,000; 5,001-10,000 — 500; over 10,000 — 300/);
  assert.match(d, /say what it would cost \(10,000 at 11k activities is about ten hours\)/);
  assert.match(d, /at most the CPU count less one at a time \(at least one\)/);
});

test('levelled iterations do not change each other: a run stopped and resumed equals one run straight through (an assignment with no rate, whose dates a levelling writes and the scheduler reads)', async () => {
  const p = await project(true);
  // an inspector on B2 with no units: the scheduler reads its assignment's dates, which the levelling writes
  assert.equal((await call('edit', { handle: p.handle, owner_key: p.owner_key, operations: [{ op: 'add_resource', id: 'insp', name: 'Inspector' }, { op: 'assign_resource', activity: 'B2', resource: 'insp', units_per_day: 0 }] })).err, false);
  await call('schedule', { handle: p.handle, owner_key: p.owner_key });
  const args = { handle: p.handle, iterations: 60, seed: 11, level: true, ...est };
  const whole = (await call('monte_carlo', args)).d;
  testHooks.failAt = 30;
  let part: any;
  try { part = (await call('monte_carlo', args)).d; } finally { testHooks.failAt = null; }
  assert.equal(part.partial, true);
  const resumed = (await call('monte_carlo', { ...args, resume: part.resume })).d;
  assert.deepEqual(resumed.finish, whole.finish);
  assert.deepEqual(resumed.criticality, whole.criticality);
});

test('a programme that runs more than a century from its data date gets its finishes and sigma dates (a working-day count turned back into a date is not walked from the data date)', async () => {
  const np = (await call('new_project', { currency: 'USD', id: `LG${Math.random().toString(36).slice(2, 6)}`, start: '2026-03-02' })).d;
  const ops: unknown[] = [];
  for (let i = 1; i <= 12; i++) ops.push({ op: 'add_activity', id: `L${i}`, name: `L${i}`, duration_days: 2500 }, ...(i > 1 ? [{ op: 'add_relationship', pred: `L${i - 1}`, succ: `L${i}` }] : []));
  assert.equal((await call('edit', { handle: np.handle, owner_key: np.owner_key, operations: ops })).err, false);
  await call('schedule', { handle: np.handle, owner_key: np.owner_key });
  const r = await call('monte_carlo', { handle: np.handle, iterations: 20, seed: 4, ...est });
  assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 300));
  const days = r.d.working_days;
  // each sigma date is the date its working-day count from the data date reaches, counted independently with the activities' own calendar
  for (const s of days.sigma) assert.ok(s.date && parseP6Date(s.date)! > parseP6Date('2120-01-01 00:00')!, JSON.stringify(s));
  const order = days.sigma.map((s: any) => parseP6Date(s.date)!);
  for (let i = 1; i < order.length; i++) assert.ok(order[i] >= order[i - 1], 'sigma dates in order');
});

test('a levelled run reads the levelled float (P6 with the dates not preserved, whatever the project stores): a chain that drives the finish only by waiting for the crew is critical in every iteration', async () => {
  // A: four activities of 5 days; B: two of 5 days with 10 days of logic float; one crew for all. Levelled, A goes first and B after it: B drives
  // the finish. With the scheduled dates preserved (the project's own setting here) its Total Float stays the logic's, and B was never critical.
  const np = (await call('new_project', { currency: 'USD', id: `LF${Math.random().toString(36).slice(2, 6)}`, start: '2026-03-02' })).d;
  const ops: unknown[] = [{ op: 'add_resource', id: 'crew', name: 'Crew', max_units_per_hour: 1 }];
  for (const [c, n] of [['A', 4], ['B', 2]] as const) for (let i = 1; i <= n; i++) {
    ops.push({ op: 'add_activity', id: `${c}${i}`, name: `${c}${i}`, duration_days: 5 }, { op: 'assign_resource', activity: `${c}${i}`, resource: 'crew', units_per_day: 8 }, ...(i > 1 ? [{ op: 'add_relationship', pred: `${c}${i - 1}`, succ: `${c}${i}` }] : []));
  }
  assert.equal((await call('edit', { handle: np.handle, owner_key: np.owner_key, operations: ops })).err, false);
  await call('schedule', { handle: np.handle, owner_key: np.owner_key });
  const lev = (await call('monte_carlo', { handle: np.handle, iterations: 40, seed: 3, level: true, ...est })).d;
  const pct = new Map(lev.criticality.map((c: any) => [c.id, c.critical_pct]));
  assert.deepEqual(['B1', 'B2'].map((id) => `${id} ${pct.get(id)}`), ['B1 100', 'B2 100']);
  // (A has the hours its last activity leaves free on its last day: the levelling works in whole days, as P6's, so B starts the next day and A
  // can slip those hours without moving the finish; with whole-day durations it has none, tests/level-rules.test.ts)
  // the logic alone: B has its float
  const plain = (await call('monte_carlo', { handle: np.handle, iterations: 40, seed: 3, ...est })).d;
  assert.equal(new Map(plain.criticality.map((c: any) => [c.id, c.critical_pct])).get('B1') ?? 0, 0);
});
