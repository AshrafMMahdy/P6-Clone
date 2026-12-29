// The shared helpers of the benchmark-derived analyses (core/analysis/forensic.ts) against the source's own numbers (tests/fixtures/benchmark-golden.json, frozen from the Bellator copy's compute functions on its
// test fixtures; how: its _how), on the fixtures rebuilt as P6 projects (tests/benchmark-fixtures.ts: 7-day 24-hour calendar, so working days = the source's days). Where ScheduleCraft's truer inputs give the same number, the
// test says equal; where they differ, the test states the difference and its reason. Then the update loader (mcp/analysis.ts loadUpdates) and the registration of the forensic tools (mcp/forensics.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { rows } from '../core/db.ts';
import { applyOps } from '../core/project/ops.ts';
import { scheduleProjects } from '../core/schedule/cpm.ts';
import { parseP6Date } from '../core/dates.ts';
import { makeScope } from '../core/analysis/common.ts';
import { lintScheduleTicked } from '../core/analysis/lint.ts';
import * as F from '../core/analysis/forensic.ts';
import * as B from './benchmark-fixtures.ts';
import { config, getSession, setRoots, ToolError, usedMemory } from '../mcp/runtime.ts';
import { loadUpdates } from '../mcp/analysis.ts';
import { FORENSIC_REGISTRY, forensicFiles, forensicNames, forensicReadsHandles, forensicTools, registerForensicTools, runForensics, type ForensicTool } from '../mcp/forensics.ts';
import { RESULT_FILE_TOOLS } from '../mcp/export.ts';
import { WORK } from '../mcp/workset.ts';
import { LISTED } from '../core/analysis/common.ts';

process.env.SCHEDULECRAFT_COMPUTE_WORKERS = '0';
const root = mkdtempSync(join(tmpdir(), 'p6-forensic-'));
setRoots(null, root);

// the throwaway tool of the registration test, in the registry BEFORE the server module loads (the server lists the registry's tools when it loads)
const probe: ForensicTool = {
  name: 'forensic_probe', description: 'A probe of the registration wiring.', properties: { n: { type: 'number' }, mode: { type: 'string', enum: ['a', 'b'] } }, tables: ['rows (every row)'], readsFiles: ['updates[].path'], readsHandles: true,
  work: { per: 0.25, label: 'forensic_probe', hint: 'close other projects first' },
  run: (c) => {
    const all = Array.from({ length: Number(c.a.n ?? 60) }, (_, i) => ({ i, project: c.projIds.length }));
    return c.exported({ total: all.length, listed: c.listed, rows: c.first(all) }, { rows: all }, [{ name: 'rows', columns: ['i', 'project'], rows: all }]);
  },
};
FORENSIC_REGISTRY.push(probe);
registerForensicTools();

const golden = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'benchmark-golden.json'), 'utf8'));
const G = (fixture: string, section: string) => golden[fixture][section];
const scopeOf = (b: B.Built, o: { statusDate?: number | null } = {}) => makeScope(b.db, { calendarDays: true, ...o });
const assessed = <T extends { result: string }>(x: T): Extract<T, { result: 'assessed' }> => { assert.equal(x.result, 'assessed', JSON.stringify(x)); return x as never; };



// ------------------------------------------------------------------------------------------------ the fixtures hold what the source says


test('fixtures: the P6 projects schedule to the source\'s CPM (7-day 24-hour calendar: working days = days), the loop is refused', () => {
  for (const [name, build] of [['cleanChain', B.cleanChain], ['withFloat', B.withFloat], ['withLogicIssues', B.withLogicIssues], ['overAllocated', B.overAllocated]] as const) {
    const b = build(), cpm = G(name, 'cpm');
    const finish = Math.max(...rows(b.db, 'TASK').filter((t) => t.proj_id === b.projId).map((t) => parseP6Date(t.early_end_date)!)) - parseP6Date('2026-01-05 00:00')!;
    assert.equal(finish / 1440, cpm.project_duration_days, `${name}: project duration`);
    for (const t of rows(b.db, 'TASK').filter((x) => x.proj_id === b.projId)) assert.equal(Number(t.total_float_hr_cnt) / 24, cpm.tasks[t.task_code].total_float, `${name} ${t.task_code}: total float`);
  }
  // the loop (source: its CPM reports it in cpm.cycles and goes on with best-effort timings): P6 refuses to schedule one, so ScheduleCraft's answer is the refusal that names the loop, not numbers to compare
  assert.ok(G('withCycle', 'cpm').cycles.length > 0);
  const c = B.withCycle();
  const r = scheduleProjects(c.db, [c.projId], {});
  assert.equal(r.ok, false);
  assert.match(r.findings.map((f) => f.message).join(' '), /loop/i);
  assert.throws(() => B.project('LOOP', [{ id: 'X', duration_days: 1, predecessors: ['Y'] }, { id: 'Y', duration_days: 1, predecessors: ['X'] }]), /loop/i, 'an edit that closes a loop is refused');
});

// ------------------------------------------------------------------------------------------------ variance

test('variance: finish variance and slip class equal the source\'s; ScheduleCraft has the start and duration the source\'s typed numbers leave out', () => {
  const b = B.delayed(), s = scopeOf(b);
  const bp = assessed(F.baselinePairs(s));
  assert.equal(bp.name, 'BL');
  const v = Object.fromEntries(F.varianceDetail(s, bp).map((x) => x.row).map((x) => [x.id, x]));
  const g = Object.fromEntries((G('delayed', 'variance') as any[]).map((x) => [x.task_id, x]));
  const slip: Record<string, string> = { on_time: 'on_time', minor_slip: 'minor_slip' };
  for (const id of ['T1', 'T2', 'T3']) {
    assert.equal(v[id].finish_variance_days, g[id].finish_variance_days, `${id} finish variance`);
    assert.equal(v[id].slip_class, slip[g[id].slip_class], `${id} slip class`);
  }
  for (const id of ['T1', 'T2']) { assert.equal(v[id].start_variance_days, g[id].start_variance_days, `${id} start`); assert.equal(v[id].duration_variance_days, g[id].duration_variance_days, `${id} duration`); }
  // T3: the source has no forecast start for it (null); P6 always has one (the early start after T2: 31 Jan against the baseline 26 Jan = +5), and so a duration (10 d against 10 d = 0)
  assert.equal(g.T3.start_variance_days, null);
  assert.equal(g.T3.duration_variance_days, null);
  assert.equal(v.T3.start_variance_days, 5);
  assert.equal(v.T3.duration_variance_days, 0);
  assert.equal(v.T2.current_finish, '2026-01-31 00:00');
  assert.equal(v.T2.reference_finish, '2026-01-26 00:00');
});

test('variance: the slip classes (< 0 ahead, 0 on time, <= 5, <= 15, <= 30, more)', () => {
  assert.deepEqual([-1, 0, 0.5, 5, 5.01, 15, 15.5, 30, 30.01, 400].map(F.slipClassOf), ['ahead', 'on_time', 'minor_slip', 'minor_slip', 'moderate_slip', 'moderate_slip', 'major_slip', 'major_slip', 'severe_slip', 'severe_slip']);
});

test('variance: working days on the activity\'s calendar (Monday to Friday, 8 hours): a finish pushed over a weekend is 1 working day, not 3', () => {
  const db = { tables: {} } as B.Built['db'];
  const r = applyOps(db, [
    { op: 'add_project', currency: 'USD', id: 'WK', start: '2026-03-02' }, { op: 'add_activity', id: 'A', name: 'A', duration_days: 5 },
    { op: 'build_baseline', name: 'BL', assign_as: 'project', activities: [{ activity: 'A', start: '2026-03-02 08:00', finish: '2026-03-06 17:00', duration_days: 5 }] },
    { op: 'add_activity', id: 'N', name: 'New', duration_days: 2 }, { op: 'update_activity', id: 'A', duration_days: 6 }], { calendarDays: true });
  assert.ok(r.ok, JSON.stringify(r.error));
  const pid = rows(db, 'PROJECT').find((p) => !p._baseline_of)!.proj_id;
  assert.ok(scheduleProjects(db, [pid], {}).ok);
  const s = makeScope(db, { calendarDays: true }), bp = assessed(F.baselinePairs(s)), v = Object.fromEntries(F.varianceDetail(s, bp).map((x) => x.row).map((x) => [x.id, x]));
  assert.equal(v.A.reference_finish, '2026-03-06 17:00');
  assert.equal(v.A.current_finish, '2026-03-09 17:00');
  assert.equal(v.A.finish_variance_days, 1, 'Friday 17:00 to Monday 17:00 = 1 working day (3 calendar days)');
  assert.equal(v.A.duration_variance_days, 1);
  assert.equal(v.A.slip_class, 'minor_slip');
  // an activity added after the baseline has no counterpart: no variance, no class
  assert.equal(v.N.finish_variance_days, null);
  assert.equal(v.N.slip_class, null);
  assert.equal(v.N.reference_finish, null);
});

test('variance: against another schedule (an as-planned schedule, an earlier update), matched by Activity ID; not assessed without a baseline', () => {
  const plan = B.cleanChain(), now = B.cleanChain();
  applyOps(now.db, [{ op: 'update_activity', id: 'T2', duration_days: 14 }], { calendarDays: true });
  assert.ok(scheduleProjects(now.db, [now.projId], {}).ok);
  const s = scopeOf(now);
  const sp = assessed(F.schedulePairs(s, { name: 'As planned', db: plan.db, projId: plan.projId }));
  const v = Object.fromEntries(F.varianceDetail(s, sp).map((x) => x.row).map((x) => [x.id, x]));
  assert.equal(v.T1.finish_variance_days, 0);
  assert.equal(v.T2.finish_variance_days, 4);
  assert.equal(v.T3.start_variance_days, 4);
  assert.equal(v.M1.finish_variance_days, 4);
  assert.equal(v.T2.duration_variance_days, 4);
  // no baseline in the file: not assessed, with the reason (as dcma_14 words it)
  const nb = F.baselinePairs(scopeOf(B.cleanChain()));
  assert.equal(nb.result, 'not_assessed');
  assert.match((nb as { note: string }).note, /^no project baseline is assigned to CLEAN; assign one with edit assign_baseline, or pass baseline$/);
  assert.equal(F.baselinePairs(s, 'bl2').result, 'not_assessed');
});

// ------------------------------------------------------------------------------------------------ the update loader

const call = async (name: string, args: Record<string, unknown>) => {
  const { callEngineTool: callTool, toolResult } = await import('../mcp/server.ts');
  const r = await callTool(name, args);
  return { err: r.isError, d: toolResult(r.out, r.isError).structuredContent as any };
};
const open = async (b: B.Built) => {
  const dir = mkdtempSync(join(root, 'u-'));
  const path = await B.saveXer(b, dir, `${b.id}.xer`);
  const o = await call('open_file', { path });
  assert.equal(o.err, false, JSON.stringify(o.d).slice(0, 300));
  return { handle: o.d.handle as string, path };
};
const helpers = { dd: (v: unknown) => (typeof v === 'string' ? parseP6Date(v.length <= 10 ? `${v} 00:00` : v) : null) };
const refusal = (f: () => unknown) => { try { f(); } catch (e) { assert.ok(e instanceof ToolError); return { code: e.code, message: e.message }; } assert.fail('not refused'); };

test('loadUpdates: handles, files, baselines and progress updates in the order given, the current project last; refusals; memory given back', async () => {
  const cur = await open(B.delayed()), other = await open(B.cleanChain());
  const s = getSession(cur.handle);
  const before = usedMemory();
  const l = loadUpdates({ updates: [{ handle: other.handle, name: 'Other' }, { path: other.path }, { baseline: 'project' }, { data_date: '2026-01-25', name: 'Progress', progress: [{ op: 'update_activity', id: 'T2', remaining_days: 4 }] }], project: undefined }, s, helpers, { tool: 'windows_analysis', includeCurrent: true });
  assert.deepEqual(l.updates.map((u) => u.name), ['Other', `CLEAN at data date 2026-01-05 (${basename(other.path)})`, 'BL', 'Progress', 'current']);
  assert.equal(l.updates[0].db, getSession(other.handle).db);
  assert.equal(l.updates.at(-1)!.db, s.db);
  assert.ok(usedMemory() > before, 'the file read and the copy built are held');
  l.release();
  assert.equal(usedMemory(), before, 'and given back');
  assert.deepEqual(loadUpdates({ updates: [{ baseline: 'project' }], current_name: 'x' }, s, helpers, { tool: 't', includeCurrent: false }).updates.map((u) => u.name), ['BL']);
  assert.equal(loadUpdates({ updates: [{ baseline: 'project' }] }, s, helpers, { tool: 't', includeCurrent: true, currentName: 'Now' }).updates.at(-1)!.name, 'Now');
  // the refusals (what windows_analysis has always said)
  assert.equal(refusal(() => loadUpdates({ updates: [] }, s, helpers, { tool: 't', includeCurrent: true })).message, 'updates must list the other updates.');
  assert.equal(refusal(() => loadUpdates({}, s, helpers, { tool: 't', includeCurrent: true })).code, 'bad_input');
  assert.match(refusal(() => loadUpdates({ updates: [{ baseline: 'bl3' }] }, s, helpers, { tool: 't', includeCurrent: true })).message, /The project has no bl3 baseline in this file\./);
  assert.match(refusal(() => loadUpdates({ updates: [{ nothing: 1 }] }, s, helpers, { tool: 't', includeCurrent: true })).message, /updates\[0\] needs handle, path, baseline, or data_date with progress\./);
  assert.match(refusal(() => loadUpdates({ updates: [{ data_date: 'x', progress: [] }] }, s, helpers, { tool: 't', includeCurrent: true })).message, /updates\[0\]\.data_date is not a date\./);
  assert.match(refusal(() => loadUpdates({ updates: [{ data_date: '2026-01-25', progress: [{ op: 'update_activity', id: 'NOPE', duration_days: 1 }] }] }, s, helpers, { tool: 't', includeCurrent: true })).message, /updates\[0\] operation 1:/);
  assert.match(refusal(() => loadUpdates({ updates: [{ baseline: 'project' }], project: 'NOPE' }, s, helpers, { tool: 't', includeCurrent: true })).message, /No project "NOPE"\./);
  // a refusal part-way gives back what the earlier updates held
  assert.equal(usedMemory(), before);
  const half = () => loadUpdates({ updates: [{ path: other.path }, { nothing: 1 }] }, s, helpers, { tool: 't', includeCurrent: true });
  refusal(half);
  assert.equal(usedMemory(), before, 'a refusal after a file was read releases it');
});

// ------------------------------------------------------------------------------------------------ the registration of the forensic tools

test('registration: one entry in the registry gives a tool its definition, files, handles, work and result files; the runner finds it by name', () => {
  const defs = forensicTools([probe], (s) => ({ ...s, withHandle: true }));
  assert.equal(defs.length, 1);
  assert.equal(defs[0].name, 'forensic_probe');
  assert.deepEqual(defs[0].annotations, { readOnlyHint: true, openWorldHint: false });
  assert.match(defs[0].description, /^A probe of the registration wiring\. Result files \(see \"Result files\" in the server's instructions\)/);
  assert.match(defs[0].description, /forensic_probe\.json/);
  assert.match(defs[0].description, /forensic_probe-rows\.csv/);
  assert.deepEqual(Object.keys((defs[0].inputSchema as any).properties), ['export', 'export_name', 'project', 'n', 'mode']);
  assert.deepEqual(forensicFiles([probe]), { forensic_probe: { read: ['updates[].path'], opens: false } });
  assert.deepEqual([...forensicNames([probe])], ['forensic_probe']);
  assert.equal(forensicReadsHandles('forensic_probe', [probe]), true);
  assert.equal(forensicReadsHandles('lint', [probe]), false);
  assert.ok(RESULT_FILE_TOOLS.has('forensic_probe'), 'its result is written to files every time');
  assert.equal(WORK.forensic_probe.per, 0.25);
  return runForensics('lint', {}, {} as never, {} as never, [probe]).then((r) => assert.equal(r, undefined, 'not its tool: undefined, the server tries the next group'));
});

test('registration, end to end through the server: listed read-only, run on a project, whole result in files by default, 25 listed, arguments_not_used, enum checked, no handle refused', async () => {
  const { engineToolsList } = await import('../mcp/server.ts');
  const t = (engineToolsList() as any[]).find((x) => x.name === 'forensic_probe');
  assert.ok(t, 'the registry\'s tool is in the server\'s list');
  assert.equal(t.annotations.readOnlyHint, true);
  assert.deepEqual(t._meta, { 'whiq/files': { read: ['updates[].path'], opens: false } });
  assert.deepEqual(Object.keys(t.inputSchema.properties), ['handle', 'export', 'export_name', 'project', 'n', 'mode', 'caller', 'async']);
  const h = await open(B.cleanChain());
  const r = await call('forensic_probe', { handle: h.handle, n: 60, bogus: 1 });
  assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 300));
  assert.equal(r.d.total, 60);
  assert.equal(r.d.listed, LISTED);
  assert.equal(r.d.rows.length, LISTED, 'ScheduleCraft\'s list rule');
  assert.equal(r.d.notes.length, 1);
  assert.match(r.d.notes[0], /^forensic_probe has no argument "bogus"; the call ran without it\. Its arguments are: handle, export, export_name, project, n, mode, caller, async\.$/);
  // the whole result without being asked, in the default result folder (analysis/<project>/<tool>)
  assert.ok(r.d.exported.folder.replace(/\\/g, '/').endsWith('analysis/CLEAN__CLEAN/forensic_probe') || /analysis\/CLEAN/.test(r.d.exported.folder.replace(/\\/g, '/')), r.d.exported.folder);
  const csv = r.d.exported.files.find((f: any) => f.path.endsWith('-rows.csv'));
  assert.equal(csv.rows, 60, 'the file has every row');
  assert.ok(existsSync(csv.path));
  assert.equal(JSON.parse(readFileSync(r.d.exported.files.find((f: any) => f.path.endsWith('forensic_probe.json')).path, 'utf8')).rows.length, 60);
  // the screens' rule (config.screens: 0 = all) is the analysis tools' too
  config.screens = true;
  try { assert.equal((await call('forensic_probe', { handle: h.handle, n: 60 })).d.rows.length, 60); } finally { config.screens = false; }
  // the server's own checks of a tool's arguments apply (an enum value), and an unknown handle is refused
  const bad = await call('forensic_probe', { handle: h.handle, mode: 'z' });
  assert.equal(bad.err, true);
  assert.match(bad.d.error.message, /mode "z" is not an accepted value\. mode is one of: a, b\./);
  assert.equal((await call('forensic_probe', { handle: 'nope' })).err, true);
  // an explicit export folder is held to the write root
  assert.equal((await call('forensic_probe', { handle: h.handle, export: '/etc/forensic' })).err, true);
});

test('the three benchmark tools have a measured memory entry (workset.ts WORK): each reserves per x the project\'s bytes before it runs', async () => {
  const { workNeed, WORK } = await import('../mcp/workset.ts');
  const s = { db: { tables: { TASK: { rows: [] }, PROJECT: { rows: [] } } }, bytes: 20 * 1048576 } as never;
  const per: Record<string, number> = { decm: 2.8, change_tracking: 2.3, baseline_variance: 2.1 };
  for (const gone of ['schedule_index', 'planning_horizon']) assert.equal(WORK[gone], undefined, `${gone} is removed, and its entry with it`);
  for (const [tool, p] of Object.entries(per)) {
    assert.equal(WORK[tool].per, p, tool);
    const need = workNeed(tool, {}, s, () => Infinity)!;
    assert.equal(need.bytes, Math.round(p * 20 * 1048576), tool);
    // (in words, never the implementation's name: the agent calls it by check_schedule or compare)
    assert.match(need.what, new RegExp(`^${({ decm: 'The DCMA DECM checks', change_tracking: 'Tracking the changes over the updates', baseline_variance: 'The baseline variance' } as Record<string, string>)[tool]} on this project`), tool);
  }
});
