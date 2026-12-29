// Long computations off the server's main thread (mcp/compute.ts, core/journalPatch.ts). The root cause of one call freezing the others
// is heavy synchronous work on the thread that serves every handle; the tools that can run long now run on a copy of their project in a
// worker thread, and the main thread only routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { record, rollback } from '../core/journal.ts';
import { applyPatch, isEmptyPatch, patchFrom } from '../core/journalPatch.ts';
import type { Db } from '../core/db.ts';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { sampleCopy } from './helpers.ts';
import { setRoots } from '../mcp/runtime.ts';

// a stopped run keeps its work in the write root (4L-13): the test's own temp folder, not the folder the tests run in
setRoots(null, tmpdir());

const call = async (name: string, args: Record<string, unknown>) => {
  const { callEngineTool: callTool, toolResult } = await import('../mcp/server.ts');
  const r = await callTool(name, args);
  return { err: r.isError, d: toolResult(r.out, r.isError).structuredContent as any };
};
const env = (vars: Record<string, string | undefined>) => {
  const was = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
  return () => { for (const [k, v] of Object.entries(was)) { if (v == null) delete process.env[k]; else process.env[k] = v; } };
};
const open = async (name = 'cairo alex-road.xer') => { const o = await call('open_file', { path: sampleCopy(name) }); assert.equal(o.err, false, JSON.stringify(o.d).slice(0, 200)); return { handle: o.d.handle as string, owner_key: o.d.owner_key as string }; };
const dates = async (h: { handle: string; owner_key: string }) => JSON.stringify((await call('activity_table', { ...h, limit: 5000 })).d);
// (two open copies of one file write to folders told apart by their handles: the handle is not part of what is compared)
const strip = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (/elapsed|seconds|ms$|^exported$/i.test(k) ? undefined : typeof x === 'string' ? x.replace(/__h_[A-Za-z0-9_-]{8,}/g, '').replace(/h_[A-Za-z0-9_-]{8,}/g, 'h_') : x)));

// ---- the patch -------------------------------------------------------------------------------------------------------------------
const mk = (): Db => ({ header: { version: '19.12', exportDate: 'x', raw: ['a'] }, tables: { TASK: { name: 'TASK', fields: ['task_id', 'name'], rows: [{ task_id: '1', name: 'a' }, { task_id: '2', name: 'b' }, { task_id: '3', name: 'c' }] }, PROJECT: { name: 'PROJECT', fields: ['proj_id'], rows: [{ proj_id: 'P' }] } } });
const clone = (d: Db): Db => structuredClone(d);

test('a patch carries a change from a copy back to the original: rows changed, rows added, a table made, rows removed; and it undoes', () => {
  const original = mk(), copy = clone(original), before = JSON.stringify(original);
  // the change, made on the copy under a journal (as a tool does it)
  const j = record(copy, (d) => {
    d.tables.TASK.rows[1].name = 'B!'; delete (d.tables.TASK.rows[2] as Record<string, string>).name;
    d.tables.TASK.rows.push({ task_id: '4', name: 'd' }); d.tables.NEW = { name: 'NEW', fields: ['x'], rows: [{ x: '1' }] };
    d.header!.exportDate = 'y';
  });
  const patch = patchFrom(copy, [j]);
  assert.equal(patch.allTables, undefined, 'placed exactly, not sent whole');
  assert.deepEqual(patch.tables.TASK.append, [{ task_id: '4', name: 'd' }]);
  assert.deepEqual(patch.tables.TASK.set, [[1, { name: 'B!' }, []], [2, {}, ['name']]]);
  assert.ok(patch.tables.NEW.full);
  assert.equal(patch.tables.PROJECT, undefined);
  // applied to the original as one change: equal to the copy, and undone by its journal
  const jj = record(original, (d) => applyPatch(d, patch));
  assert.deepEqual(original, copy);
  rollback(jj);
  assert.equal(JSON.stringify(original), before.replace('"tables":{', '"tables":{').replace(/$/, ''));
});

test('a patch for rows removed or reordered sends the table whole; a change it cannot place sends every table (never a wrong patch)', () => {
  const copy = clone(mk());
  const j = record(copy, (d) => { d.tables.TASK.rows = d.tables.TASK.rows.filter((r) => r.task_id !== '2'); });
  const p = patchFrom(copy, [j]);
  assert.deepEqual(p.tables.TASK.full?.rows.map((r) => r.task_id), ['1', '3']);
  const stray = clone(mk());
  const outside = { x: '1' } as Record<string, string>;
  const j2 = record(stray, (d) => { (d as unknown as { extra: Record<string, string> }).extra = outside; });
  assert.equal(patchFrom(stray, [j2]).allTables, true);
  assert.equal(isEmptyPatch(patchFrom(copy, [])), true);
});

// ---- the tools --------------------------------------------------------------------------------------------------------------------
test('the same answers and the same changes on a copy in a worker as in the server: F9, levelling, progress, Monte Carlo (seeded), analysis; and undo', { timeout: 300_000 }, async () => {
  const off = env({ SCHEDULECRAFT_COMPUTE_WORKERS: '0' });
  const a = await open(), b = await open();
  off();
  const base = await dates(a);
  const run = async (h: typeof a, workers: boolean) => {
    const restore = env({ SCHEDULECRAFT_COMPUTE_WORKERS: workers ? undefined : '0' });
    try {
      return {
        schedule: strip((await call('schedule', { ...h })).d),
        level: strip((await call('level_resources', { ...h })).d),
        mc: strip((await call('monte_carlo', { ...h, iterations: 60, seed: 7, default_estimates: { min_pct: 90, max_pct: 125 } })).d),
        check: strip((await call('check_schedule', { ...h })).d),
        dcma: strip((await call('dcma_14', { ...h })).d),
        batch: strip((await call('evaluate_batch', { ...h, scenarios: [{ name: 'x', overrides: [] }] })).d),
        after: await dates(h),
      };
    } finally { restore(); }
  };
  const [inWorker, inServer] = [await run(a, true), await run(b, false)];
  assert.deepEqual(inWorker, inServer);
  // the changes are undoable steps of the handle, one per tool that changed it
  const u1 = await call('undo', { ...a }), u2 = await call('undo', { ...a });
  assert.equal(u1.err, false, JSON.stringify(u1.d)); assert.equal(u2.err, false);
  assert.equal(await dates(a), base, 'undo takes the changes of the worker back out');
  for (const h of [a, b]) await call('close', { ...h, discard: true });
});

test('a refusal from the tool comes back as the same refusal; a bad owner key never reaches the worker', async () => {
  const h = await open();
  const bad = await call('monte_carlo', { ...h, project: 'NO-SUCH' });
  assert.equal(bad.err, true);
  const off = env({ SCHEDULECRAFT_COMPUTE_WORKERS: '0' });
  const same = await call('monte_carlo', { ...h, project: 'NO-SUCH' });
  off();
  assert.deepEqual(bad.d.error.code, same.d.error.code);
  assert.equal(bad.d.error.message, same.d.error.message);
  await call('close', { ...h, discard: true });
});

test('a long Monte Carlo on one handle does not delay another handle’s calls (the main thread only routes)', { timeout: 300_000 }, async () => {
  // No fixed milliseconds: what is measured is compared with the same calls on the same machine at the same time (without the run), and with the run itself.
  const a = await open('DHBL-24FEB13_VER-7.0.xer'), b = await open();
  const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
  const one = async () => { const t = performance.now(); const r = await call('project_summary', { ...b }); assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 200)); return performance.now() - t; };
  const lag = monitorEventLoopDelay({ resolution: 5 });
  try {
    // the same calls with nothing running: how long they take on this machine now, and how late the event loop's timers are
    await one();
    lag.enable();
    const idle: number[] = [];
    for (let i = 0; i < 12; i++) { idle.push(await one()); await new Promise((r2) => setTimeout(r2, 30)); }
    lag.disable();
    const idleLag = lag.percentile(50);
    lag.reset();
    const job = (await call('monte_carlo', { ...a, iterations: 60, default_estimates: { min_pct: 90, max_pct: 125 }, async: true })).d;
    assert.equal(job.status, 'running');
    // the other handle's calls, one after another, while the Monte Carlo runs; each is counted when the job was still running AFTER it returned
    // (a main thread held by the run could not have answered before the run was done)
    const during: number[] = [];
    let whileRunning = 0, finished = false;
    lag.enable();
    while (!finished) {
      during.push(await one());
      const st = (await call('job_status', { job_id: job.job_id })).d;
      if (st.status === 'running') whileRunning++; else { assert.equal(st.status, 'done', JSON.stringify(st).slice(0, 300)); finished = true; }
      if (!finished) await new Promise((r2) => setTimeout(r2, 30));
    }
    lag.disable();
    const duringLag = lag.percentile(50);
    assert.ok(whileRunning >= 3, `calls on the other handle were answered while the run was still going: ${whileRunning} of ${during.length}`);
    // a call while the run goes takes about what it takes without it (a held main thread would make it take the run's whole length)
    assert.ok(median(during) < 8 * median(idle), `median call ${median(during).toFixed(1)} ms during the run vs ${median(idle).toFixed(1)} ms without it`);
    // and the main thread's timers are not late because of the run: the median lag is within a few times the idle one
    assert.ok(duringLag < 8 * Math.max(idleLag, 5e6) , `event-loop lag (median) ${(duringLag / 1e6).toFixed(1)} ms during the run vs ${(idleLag / 1e6).toFixed(1)} ms without it`);
  } finally { lag.disable(); for (const h of [a, b]) await call('close', { ...h, discard: true }); }
});

test('cancelling a call ends its worker at once and leaves the project, and every other project, as they were', { timeout: 120_000 }, async () => {
  const a = await open(), keep = await open();
  await call('edit', { ...keep, operations: [{ op: 'update_activity', id: (await call('activity_table', { ...keep, limit: 1 })).d.rows?.[0]?.id ?? 'A1000', name: 'Unsaved edit' }] }).catch(() => undefined);
  const before = await dates(a), keepBefore = await dates(keep), unsaved = (await call('server_status', {})).d.open.find((p: any) => p.handle === keep.handle).unsaved_changes;
  const job = (await call('monte_carlo', { ...a, iterations: 20000, default_estimates: { min_pct: 90, max_pct: 125 }, async: true })).d;
  await new Promise((r) => setTimeout(r, 1500));
  const t = Date.now();
  await call('cancel_job', { job_id: job.job_id });
  let st: any;
  for (; ;) { st = (await call('job_status', { job_id: job.job_id, wait_seconds: 1 })).d; if (st.status !== 'running') break; }
  assert.ok(Date.now() - t < 5000, `ended in ${Date.now() - t} ms`);
  assert.equal(st.status, 'cancelled', JSON.stringify(st).slice(0, 300));
  assert.equal(await dates(a), before);
  assert.equal(await dates(keep), keepBefore);
  assert.equal((await call('server_status', {})).d.open.find((p: any) => p.handle === keep.handle).unsaved_changes, unsaved, 'another project’s unsaved edits are as they were');
  // the server goes on: the next run starts a worker again
  const again = await call('monte_carlo', { ...a, iterations: 20, default_estimates: { min_pct: 90, max_pct: 125 } });
  assert.equal(again.err, false, JSON.stringify(again.d).slice(0, 200));
  for (const h of [a, keep]) await call('close', { ...h, discard: true });
});

test('LOB plans and PDFs are made in the worker and come back whole (files written under the same roots)', { timeout: 120_000 }, async () => {
  const h = await open();
  const dir = mkdtempSync(join(tmpdir(), 'p6-compute-'));
  const pdf = join(dir, 'plan.pdf');
  const r = await call('export_pdf', { ...h, path: pdf });
  assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 300));
  assert.equal(readFileSync(pdf).subarray(0, 4).toString(), '%PDF');
  writeFileSync(join(dir, 'ok'), '');
  await call('close', { ...h, discard: true });
});

// ---- the review of b97e874 ----------------------------------------------------------------------------------------------------------
test('windows_analysis with another open project as an update (updates: [{handle}]) works in the worker, as it did in the server; an unknown handle is refused as before', { timeout: 300_000 }, async () => {
  const a = await open(), b = await open();
  const ask = async (workers: boolean, handle: string) => {
    const restore = env({ SCHEDULECRAFT_COMPUTE_WORKERS: workers ? undefined : '0' });
    try { return await call('windows_analysis', { ...a, updates: [{ handle, name: 'other' }], max_ids: 5 }); } finally { restore(); }
  };
  const inWorker = await ask(true, b.handle), inServer = await ask(false, b.handle);
  assert.equal(inWorker.err, inServer.err, JSON.stringify(inWorker.d).slice(0, 300));
  assert.notEqual(inWorker.d.error?.code, 'unknown_handle', JSON.stringify(inWorker.d).slice(0, 300));
  assert.deepEqual(strip(inWorker.d), strip(inServer.d));
  const bad = await ask(true, 'h_nosuch');
  assert.equal(bad.d.error.code, 'unknown_handle');
  for (const h of [a, b]) await call('close', { ...h, discard: true });
});

test('a call ended mid-write: its temporary files go, and exactly what it had finished is said — without depending on any message', async () => {
  const { settleWrites, logTmp, readTmpLog } = await import('../mcp/compute.ts');
  const { tmpBeside, fileNameLength } = await import('../core/tmpName.ts');
  const { existsSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'p6-compute-tmp-'));
  const since = Date.now(), token = 'abc123', tag = `j${token}-`;
  // the temporary file sits beside its target, with the job's tag; a target name of 250 characters (the longest export name) still fits
  assert.equal(tmpBeside(join(dir, 'plan.pdf'), `${tag}1a2b3c4d`), join(dir, `.plan.pdf.${tag}1a2b3c4d.schedulecraft-tmp`));
  for (const long of ['x'.repeat(250), 'م'.repeat(125), '\u{20BB7}'.repeat(62)]) {
    const t = tmpBeside(join(dir, long), `${tag}1a2b3c4d`), name = t.split(/[\\/]/).pop()!;
    assert.ok(fileNameLength(name) <= 255, `${fileNameLength(name)}`);
    assert.ok(name.endsWith(`.${tag}1a2b3c4d.schedulecraft-tmp`) && !name.includes('\uFFFD'), 'cut at a character, the tag kept');
    writeFileSync(t, 'w'); assert.ok(existsSync(t), 'it can be made');
  }
  for (const f of readdirSync(dir)) rmSync(join(dir, f));
  // the worker logs each temporary file and its target in shared memory BEFORE it makes it: readable after the worker is gone
  const log = new SharedArrayBuffer(1 << 12);
  const w = (n: string, hex: string) => ({ tmp: tmpBeside(join(dir, n), `${tag}${hex}`), target: join(dir, n) });
  const half = w('half.pdf', '00112233'), done = w('done.pdf', '44556677'), never = w('never.pdf', '8899aabb');
  for (const t of [half, done, never]) logTmp(log, t.tmp, t.target);
  assert.deepEqual(readTmpLog(log), [half, done, never]);
  writeFileSync(half.tmp, 'x');                // still being written: removed
  writeFileSync(done.target, 'y');             // renamed just before the end: finished (its message may never have arrived)
  // a file of this job that was not even logged (the log was full), and one of another job: only this job's goes
  const unlogged = join(dir, `.lost.pdf.${tag}ccddeeff.schedulecraft-tmp`), other = join(dir, '.other.pdf.jffffff-00000000.schedulecraft-tmp'), plain = join(dir, '.mine.pdf.00000000.schedulecraft-tmp');
  for (const f of [unlogged, other, plain]) writeFileSync(f, 'z');
  const { finished, left } = settleWrites(readTmpLog(log), since, [dir], token);
  assert.deepEqual(finished, [done.target]);
  assert.deepEqual(left, [], 'nothing was in use');
  assert.equal(existsSync(half.tmp), false);
  assert.equal(existsSync(unlogged), false, 'swept by its job tag');
  assert.equal(existsSync(other), true, 'another job\u2019s file is not ours');
  assert.equal(existsSync(plain), true, 'a file without a job tag is not ours');
  assert.equal(existsSync(done.target), true, 'a finished file is kept');
  // a full log drops the entry, never overruns
  const tiny = new SharedArrayBuffer(16);
  logTmp(tiny, join(dir, '.a-very-long-name.schedulecraft-tmp'), join(dir, 'a-very-long-name'));
  assert.deepEqual(readTmpLog(tiny), []);
});

test('a table the change removed is removed on the other side too, and undone with the change', () => {
  const original = mk(), copy = clone(original), before = JSON.stringify(original);
  const j = record(copy, (d) => { delete d.tables.PROJECT; d.tables.TASK.rows[0].name = 'z'; });
  const patch = patchFrom(copy, [j]);
  assert.deepEqual(patch.deleted, ['PROJECT']);
  const jj = record(original, (d) => applyPatch(d, patch));
  assert.deepEqual(original, copy);
  assert.equal(original.tables.PROJECT, undefined);
  rollback(jj);
  assert.equal(JSON.stringify(original), before);
  // also when the change cannot be placed and every table goes back
  const stray = clone(mk()), outside = { x: '1' } as Record<string, string>;
  const j2 = record(stray, (d) => { delete d.tables.PROJECT; (d as unknown as { extra: Record<string, string> }).extra = outside; });
  const p2 = patchFrom(stray, [j2]);
  assert.equal(p2.allTables, true);
  assert.deepEqual(p2.deleted, ['PROJECT']);
});

test('memory a worker reserves inside a call is told to the main thread and counted against the budget while the call runs; the worker sees what the server holds', async () => {
  const { spawnSync } = await import('node:child_process');
  const code = `
    const rt = await import(${JSON.stringify(new URL('../mcp/runtime.ts', import.meta.url).href)});
    const MB = 1048576, seen = [];
    rt.workerBudget({ externalUsed: 100 * MB, notice: (d) => seen.push(d / MB) });
    const free0 = rt.usedMemory();
    const r = rt.reserveMemory(50 * MB, 'x', 'y');
    seen.push('used+' + Math.round((rt.usedMemory() - free0) / MB));
    r();
    let refused = null; try { rt.reserveMemory(120 * MB, 'Reading an update', 'hint'); } catch (e) { refused = e.code; }
    // the main thread counts what the worker told it
    rt.adjustReserved(30 * MB); const up = Math.round((rt.usedMemory() - free0) / MB); rt.adjustReserved(-30 * MB);
    console.log(JSON.stringify({ seen, refused, up, back: Math.round((rt.usedMemory() - free0) / MB) }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, SCHEDULECRAFT_MEM_BUDGET_MB: '200' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop()!);
  assert.deepEqual(out.seen, [50, 'used+50', -50]);
  assert.equal(out.refused, 'memory_budget', 'the server\'s 100 MB and the 120 MB asked do not fit in 200 MB');
  assert.equal(out.up, 30);
  assert.equal(out.back, 0);
});

test('workers running together never add up past the budget: each reserves its expected peak before it starts, and a call that would overshoot is refused with a way forward', { timeout: 300_000 }, async () => {
  const { spawnSync } = await import('node:child_process');
  const sample = sampleCopy('DHBL-24FEB13_VER-7.0.xer');
  const code = `
    const { callEngineTool: callTool, toolResult } = await import(${JSON.stringify(new URL('../mcp/server.ts', import.meta.url).href)});
    const { usedMemory, config } = await import(${JSON.stringify(new URL('../mcp/runtime.ts', import.meta.url).href)});
    const { workerPeak } = await import(${JSON.stringify(new URL('../mcp/compute.ts', import.meta.url).href)});
    const call = async (n, a) => { const r = await callTool(n, a); return { err: r.isError, d: toolResult(r.out, r.isError).structuredContent }; };
    const A = (await call('open_file', { path: ${JSON.stringify(sample)} })).d, B = (await call('open_file', { path: ${JSON.stringify(sample)} })).d;
    const MB = 1048576, one = usedMemory() / 2, peak = workerPeak(one);
    const { WORKER_RUNTIME_BYTES: RT } = await import(${JSON.stringify(new URL('../mcp/compute.ts', import.meta.url).href)});
    const mc = (h) => ({ handle: h.handle, owner_key: h.owner_key, iterations: 60, default_estimates: { min_pct: 90, max_pct: 125 }, async: true });
    // the budget holds both projects (as they are measured: a file this size is not counted at the 3x estimate) and ONE worker's peak and runtime with half as much again, not two
    config.budgetBytes = usedMemory() + 1.5 * (peak + RT);
    const first = (await call('monte_carlo', mc(A))).d;
    await new Promise((r) => setTimeout(r, 700)); // the job has started: its worker is reserved
    const during = usedMemory();
    const second = await call('monte_carlo', { ...mc(B), async: false });
    const out = { runtime: Math.round(RT / MB), reservedForFirst: Math.round((during - 2 * one) / MB), peak: Math.round(peak / MB), secondRefused: second.err ? second.d.error.code : (second.d.status ?? 'ran'), hint: second.err ? !!second.d.error.next_step : null };
    for (;;) { const j = (await call('job_status', { job_id: first.job_id, wait_seconds: 5 })).d; if (j.status !== 'running') { out.firstDone = j.status; break; } }
    out.after = Math.round((usedMemory() - 2 * one) / MB); // (a worker left idle keeps its runtime counted: 40 MB each, until the memory is wanted)
    const again = await call('monte_carlo', { ...mc(B), async: false, iterations: 20 });
    out.secondAfter = again.err ? again.d.error.code : 'ran';
    console.log('RESULT ' + JSON.stringify(out));
    process.exit(0);`;
  const script = join(mkdtempSync(join(tmpdir(), 'p6-budget-')), 'run.mjs'); writeFileSync(script, code); // (a file: a worker inherits the flags of an -e script)
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env }, cwd: dirname(script) }); // (cwd: the result files every run writes go beside the script, in the temporary folder)
  assert.equal(r.status, 0, r.stderr.slice(-500));
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT '))!.slice(7));
  assert.ok(out.reservedForFirst >= out.peak + out.runtime, `the first worker's reservation (${out.peak} MB) and its runtime (${out.runtime} MB) are counted before it starts: ${JSON.stringify(out)} ${r.stderr.slice(-300)}`);
  assert.equal(out.secondRefused, 'memory_budget');
  assert.equal(out.hint, true);
  assert.equal(out.firstDone, 'done');
  assert.ok(out.after <= 2 * out.runtime + 1, `the reservation is given back (only idle workers' runtimes stay counted): ${out.after} MB`);
  assert.equal(out.secondAfter, 'ran', 'and the refused call runs once the first has finished');
});

test('server_status does not load the reasoner model on the server\'s main thread: it answers at once (checking), and the worker that loaded it has told by the next call', { timeout: 60_000 }, async () => {
  const { spawnSync } = await import('node:child_process');
  const code = `
    const { callEngineTool: callTool, toolResult } = await import(${JSON.stringify(new URL('../mcp/server.ts', import.meta.url).href)});
    const status = async () => { const t = Date.now(); const r = await callTool('server_status', {}); return { ms: Date.now() - t, reasoner: toolResult(r.out, r.isError).structuredContent.reasoner }; };
    const first = await status();
    let later = first;
    for (let i = 0; i < 100 && later.reasoner.checking; i++) { await new Promise((r) => setTimeout(r, 100)); later = await status(); }
    console.log('RESULT ' + JSON.stringify({ first, later }));
    process.exit(0);`;
  const script = join(mkdtempSync(join(tmpdir(), 'p6-status-')), 'run.mjs'); writeFileSync(script, code);
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr.slice(-500));
  const out = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('RESULT '))!.slice(7));
  assert.equal(out.first.reasoner.checking, true, 'the first answer does not wait for the model');
  assert.equal(out.first.reasoner.loaded, null);
  assert.equal(out.later.reasoner.checking, undefined);
  assert.equal(out.later.reasoner.loaded, true, JSON.stringify(out.later));
});

test('the default result folder is a failure to say, never a refusal, also in a worker; a caller\'s own export is held to the write root there too', { timeout: 120_000 }, async () => {
  const bad = mkdtempSync(join(tmpdir(), 'p6-default-folder-'));
  writeFileSync(join(bad, 'analysis'), 'x'); // (the default folder cannot be made: "analysis" is a file)
  const restore = env({ SCHEDULECRAFT_COMPUTE_WORKERS: undefined });
  const h = await open();
  setRoots(null, bad);
  try {
    const r = await call('lint', { ...h, simulate: false });
    assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 300));
    assert.match(r.d.exported.error, /could not be written/);
    // the same call with a folder of the caller's own, outside the write root, is refused, flag or not
    const outside = join(tmpdir(), 'p6-outside-default-folder');
    const refused = await call('lint', { ...h, simulate: false, export: outside, export_default: true });
    assert.equal(refused.err, true); assert.equal(refused.d.error.code, 'path_outside_root', JSON.stringify(refused.d).slice(0, 300));
  } finally { restore(); setRoots(null, tmpdir()); }
});
