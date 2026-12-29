// Item 29.7 (owner 2026-11-30: "make sure it doesn't 'choke' the VM resources, so the -1 vCPU limit thing is fine"): levelled Monte Carlo runs
// go at most the CPU count less one at once (SCHEDULECRAFT_LEVELED_RUNS here: 1, as on the 2-vCPU server); another waits its turn, says so on its
// job, starts when the first ends, and a cancel while it waits ends it with nothing run. A stopped levelled run resumes only levelled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setRoots } from '../mcp/runtime.ts';

setRoots(join(import.meta.dirname, '..'), mkdtempSync(join(tmpdir(), 'p6-mc-turn-')));
process.env.SCHEDULECRAFT_COMPUTE_WORKERS = '0';
process.env.SCHEDULECRAFT_LEVELED_RUNS = '1';
const call = async (name: string, args: Record<string, unknown>) => {
  const { callEngineTool: callTool, toolResult } = await import('../mcp/server.ts');
  const r = await callTool(name, args);
  return { err: r.isError, d: toolResult(r.out, r.isError).structuredContent as any };
};
const SAMPLE = 'Sample XERs/129 trial.xer'; // 2,068 activities, resources with limits: about half a second a levelled iteration
const est = { default_estimates: { min_pct: 90, max_pct: 125 } };
const status = async (id: string) => (await call('job_status', { job_id: id })).d;
const until = async (id: string, ok: (s: any) => boolean) => { for (let i = 0; i < 200; i++) { const s = await status(id); if (ok(s)) return s; await new Promise((r) => setTimeout(r, 100)); } return status(id); };

test('a second levelled run waits its turn and says so; it starts when the first is cancelled; a cancel while waiting runs nothing', { timeout: 300_000 }, async () => {
  const a = (await call('open_file', { path: SAMPLE })).d, b = (await call('open_file', { path: SAMPLE })).d, c = (await call('open_file', { path: SAMPLE })).d;
  for (const x of [a, b, c]) await call('schedule', { handle: x.handle, owner_key: x.owner_key });
  const ja = (await call('monte_carlo', { handle: a.handle, level: true, iterations: 1000, seed: 1, async: true, ...est })).d.job_id;
  await until(ja, (s) => /of 1000 iterations/.test(s.progress ?? ''));
  const jb = (await call('monte_carlo', { handle: b.handle, level: true, iterations: 1000, seed: 1, async: true, ...est })).d.job_id;
  const waiting = await until(jb, (s) => /^waiting: 1 levelled Monte Carlo run already takes the 1 place this server gives them \(set by SCHEDULECRAFT_LEVELED_RUNS\)/.test(s.progress ?? ''));
  assert.match(waiting.progress, /it starts when one finishes/);
  // while it waits it holds neither its project nor its memory: its project answers at once (the blind review of 29.7)
  const t0 = Date.now(), rt = await call('read_table', { handle: b.handle, table: 'PROJECT' });
  assert.equal(rt.err, false, JSON.stringify(rt.d).slice(0, 200));
  assert.ok(Date.now() - t0 < 5000, `read_table took ${Date.now() - t0} ms`);
  // wrong input is refused at once, never after waiting its turn
  for (const bad of [{ project: 'NOPE' }, { events: [{ name: 'x', probability: 7, delay_days: 3 }] }, { deadline: 'tomorrow' }]) {
    const r = await call('monte_carlo', { handle: c.handle, level: true, iterations: 1000, ...est, ...bad });
    assert.equal(r.err, true, JSON.stringify(bad));
    assert.notEqual(r.d.status, 'running', JSON.stringify(bad));
  }
  // an unlevelled run is not held by it
  const plain = await call('monte_carlo', { handle: c.handle, iterations: 20, seed: 1, ...est });
  assert.equal(plain.err, false);
  // a call without async that waits past the call's time becomes a job, which says it waits
  const { config } = await import('../mcp/runtime.ts');
  const soft = config.softTimeoutMs; config.softTimeoutMs = 300;
  let jd: string;
  try { const r = await call('monte_carlo', { handle: c.handle, level: true, iterations: 1000, seed: 2, ...est }); jd = r.d.job_id; } finally { config.softTimeoutMs = soft; }
  assert.match((await status(jd)).progress ?? '', /^waiting: /);
  await call('cancel_job', { job_id: jd });
  await until(jd, (s) => s.status !== 'running');
  // a third levelled run, cancelled while it waits: nothing ran
  const jc = (await call('monte_carlo', { handle: c.handle, level: true, iterations: 1000, seed: 1, async: true, ...est })).d.job_id;
  await until(jc, (s) => /^waiting:/.test(s.progress ?? ''));
  await call('cancel_job', { job_id: jc });
  const cs = await until(jc, (s) => s.status !== 'running');
  assert.match(JSON.stringify(cs), /Cancelled while waiting for its turn: nothing ran\./);
  // the first cancelled: the second starts
  await call('cancel_job', { job_id: ja });
  await until(ja, (s) => s.status !== 'running');
  const started = await until(jb, (s) => /of 1000 iterations/.test(s.progress ?? ''));
  assert.match(started.progress, /^\d+ of 1000 iterations/);
  await call('cancel_job', { job_id: jb });
  await until(jb, (s) => s.status !== 'running');
});
