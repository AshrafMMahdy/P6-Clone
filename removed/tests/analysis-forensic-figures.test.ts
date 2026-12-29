// Removed 2026-12-04 (item 30) with removed/core/analysis/forensicFigures.ts: the tests of the float figures, logic figures, progress anomalies
// and the grade and band tables, which no tool read any more. Not run (removed/ is outside the test glob); its imports are those of the live file.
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
const ids = (l: { id: string }[]) => l.map((x) => x.id);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------------------------------------ the fixtures hold what the source says

/** The source's status of a score where higher is better (logicAudit.ts:180, progressAudit.ts:216: >= 90 pass, >= 70 warning, else fail). ScheduleCraft has no use for it (no tool answers this status), so it lives here, to check the source's own statuses. */
const scoreStatus = (score: number): 'pass' | 'warning' | 'fail' => (score >= 90 ? 'pass' : score >= 70 ? 'warning' : 'fail');


// ------------------------------------------------------------------------------------------------ float figures

test('float figures: the source\'s counts and shares where the inputs coincide', () => {
  for (const [name, b] of [['cleanChain', B.cleanChain()], ['withFloat', B.withFloat()], ['withLogicIssues', B.withLogicIssues()], ['overAllocated', B.overAllocated()], ['gamingCurrent', B.gaming().current]] as const) {
    const f = assessed(F.floatFigures(scopeOf(b))), g = G(name, 'float_metrics');
    assert.equal(f.activities, g.total_tasks, name);
    assert.equal(f.critical, g.critical_count, `${name} critical`);
    assert.equal(f.negative_float, g.negative_float_count, `${name} negative`);
    assert.equal(f.near_critical, g.near_critical_count, `${name} near-critical`);
    assert.equal(f.critical_share, r3(g.critical_path_density), `${name} density`);
    assert.equal(f.erosion_share, r3(g.float_erosion_rate), `${name} erosion`);
  }
  // withLogicIssues: ORPHAN has 5 days of float = the near-critical limit (<= 5): near-critical in both
  assert.equal(assessed(F.floatFigures(scopeOf(B.withLogicIssues()))).near_critical, 1);
  // withFloat: C has 7 days of float: not near-critical (the limit is 5 working days)
  assert.equal(assessed(F.floatFigures(scopeOf(B.withFloat()))).near_critical, 0);
});

test('float figures: expected differences - finished work has no float to count; P6 float, not the source\'s CPM', () => {
  // delayed: the source runs its CPM over all three tasks (3 critical of 3); T1 is complete in the P6 file (no float), so ScheduleCraft counts the two activities that still have float
  const f = assessed(F.floatFigures(scopeOf(B.delayed())));
  assert.equal(G('delayed', 'float_metrics').total_tasks, 3);
  assert.equal(f.activities, 2);
  assert.equal(f.critical, 2);
  // negative float: a constraint in the past makes P6's float negative (the source's simple CPM has no constraint dates)
  const n = B.project('NEG', [{ id: 'A', duration_days: 5 }, { id: 'B', duration_days: 5, predecessors: ['A'], constraint: { type: 'finish_on_or_before', date: '2026-01-08 00:00' } }]);
  const ff = assessed(F.floatFigures(scopeOf(n)));
  assert.equal(ff.negative_float, 2);
  assert.equal(ff.critical, 2, 'negative float is critical');
  // near-critical = not critical, 0 < float <= 5 working days; the limit can be given
  const w = scopeOf(B.withFloat());
  assert.equal(assessed(F.floatFigures(w, 7)).near_critical, 1);
  assert.equal(assessed(F.floatFigures(w, 6.99)).near_critical, 0);
});

test('float figures: not assessed without a stored float, or when everything is complete', () => {
  const c = B.withCycle(); // never scheduled: no total float
  const r = F.floatFigures(scopeOf(c));
  assert.equal(r.result, 'not_assessed');
  assert.match((r as { note: string }).note, /^no incomplete activity carries a total float; run schedule first$/);
  const done = B.project('DONE', [{ id: 'A', duration_days: 2 }], { ops: [{ op: 'update_activity', id: 'A', actual_start: '2026-01-05 00:00', actual_finish: '2026-01-07 00:00' }] });
  const d = F.floatFigures(scopeOf(done));
  assert.equal(d.result, 'not_assessed');
  assert.match((d as { note: string }).note, /no incomplete activity/i);
});

// ------------------------------------------------------------------------------------------------ logic figures

const sameLogic = (name: string, b: B.Built, g = G(name, 'logic_audit').data) => {
  const l = assessed(F.logicFigures(scopeOf(b)));
  assert.deepEqual(ids(l.open_starts), g.checks.open_starts, `${name} open starts`);
  assert.deepEqual(ids(l.open_finishes), g.checks.open_finishes, `${name} open finishes`);
  assert.deepEqual(ids(l.missing_logic), g.checks.missing_logic, `${name} missing logic`);
  assert.deepEqual(ids(l.leads), g.checks.leads, `${name} leads`);
  assert.deepEqual(ids(l.lags), g.checks.lags, `${name} lags`);
  assert.deepEqual(ids(l.hard_constraints), g.checks.hard_constraints, `${name} hard constraints`);
  assert.deepEqual(ids(l.redundant_links), g.checks.redundant_relationships.map((r: any) => `${r.predecessor} -> ${r.successor}`), `${name} redundant`);
  assert.equal(l.considered, g.summary.considered_tasks, `${name} considered`);
  assert.equal(l.relationships, g.summary.total_relationships, `${name} relationships`);
  assert.equal(l.fs_share, g.summary.fs_ratio, `${name} FS share`);
  assert.equal(l.open_ends, g.summary.open_ends_count, `${name} open ends`);
  return l;
};

test('logic figures: open ends, leads, lags, hard constraints, redundant links, link mix and the score equal the source\'s on every fixture ScheduleCraft can hold', () => {
  for (const [name, b] of [['cleanChain', B.cleanChain()], ['withFloat', B.withFloat()], ['withLogicIssues', B.withLogicIssues()], ['delayed', B.delayed()], ['overAllocated', B.overAllocated()], ['logicVariety', B.logicVariety()]] as const) {
    const l = sameLogic(name, b);
    const g = G(name, 'logic_audit');
    assert.deepEqual(ids(l.out_of_sequence), g.data.checks.out_of_sequence, `${name} out of sequence`);
    assert.equal(l.score, g.data.logic_score, `${name} score`);
    assert.equal(l.grade, g.data.grade, `${name} grade`);
    assert.equal(scoreStatus(l.score), g.status, `${name} status`);
  }
});

test('logic figures: logicVariety - a lag, a lead, SS and FF, two hard constraints, a redundant link of any type (the lint check stays FS only)', () => {
  const b = B.logicVariety(), l = assessed(F.logicFigures(scopeOf(b)));
  assert.deepEqual([l.fs, l.ss, l.ff, l.sf], [6, 2, 1, 0]);
  assert.deepEqual(ids(l.leads), ['D']);
  assert.deepEqual(ids(l.lags), ['C']);
  assert.deepEqual(ids(l.hard_constraints), ['B', 'E'], 'Start On and Finish On or Before are hard; Start On or After on A is not');
  assert.deepEqual(ids(l.redundant_links), ['S -> D', 'D -> F'], 'S -> D is an SS link reached through S -> A -> B -> D');
  // lint's own redundant check (FS links reached through FS paths, lag 0) finds only D -> F
  return lintScheduleTicked(b.db, { projIds: [b.projId], profile: 'platform', checks: ['redundant_links'], simulate: false, maxIds: 0 }, async () => {}).then((r) => {
    const c = r.checks.find((x) => x.id === 'redundant_links')!;
    assert.equal(c.total_activities, 1);
    assert.equal(c.activities[0].id, 'D -> F');
  });
});

test('logic figures: out-of-sequence progress follows the review rule (a start while a finish-to-start predecessor is open)', () => {
  // gamingStarted: T2 has an actual start while T1 is 60%: out of sequence in the source and here, score 0 in both
  sameLogic('gamingStarted', B.gamingStarted(), G('gaming', 'logic_audit_t2_started').data);
  const l = assessed(F.logicFigures(scopeOf(B.gamingStarted())));
  assert.deepEqual(ids(l.out_of_sequence), ['T2']);
  assert.equal(l.score, G('gaming', 'logic_audit_t2_started').data.logic_score);
  // expected difference: the source's gamingCurrent has T2 at 25% (so "progressed"); in the P6 file T2 has no actual start, so it has not started and is not out of sequence (the progress audit reports the missing start instead)
  assert.deepEqual(G('gamingCurrent', 'logic_audit').data.checks.out_of_sequence, ['T2']);
  const c = assessed(F.logicFigures(scopeOf(B.gaming().current)));
  assert.deepEqual(ids(c.out_of_sequence), []);
  // the same rule as review: a started successor of an unfinished FS predecessor; an SS predecessor is not a breach
  const ss = B.project('SS', [{ id: 'A', duration_days: 5 }, { id: 'B', duration_days: 5, predecessors: ['A:SS'] }], { dataDate: '2026-01-07', ops: [{ op: 'update_activity', id: 'B', actual_start: '2026-01-06 00:00' }] });
  assert.deepEqual(ids(assessed(F.logicFigures(scopeOf(ss))).out_of_sequence), []);
});

test('logic figures: the loop - the helpers terminate on it (ScheduleCraft reports the loop when it schedules, see the fixture test)', () => {
  const l = assessed(F.logicFigures(scopeOf(B.withCycle())));
  assert.equal(l.open_ends, 0);
  assert.equal(l.relationships, 3);
  assert.ok(F.redundantLinks(rows(B.withCycle().db, 'TASKPRED')).length >= 0);
});

test('logic figures: not assessed with nothing to assess; the FS share of no relationships is not 1', () => {
  const none = B.project('NONE', []);
  assert.equal(F.logicFigures(scopeOf(none)).result, 'not_assessed');
  const alone = assessed(F.logicFigures(scopeOf(B.project('ALONE', [{ id: 'A', duration_days: 1 }]))));
  assert.equal(alone.relationships, 0);
  assert.equal(alone.fs_share, null, 'the source answers 1 here');
  assert.deepEqual(ids(alone.missing_logic), ['A']);
});

// ------------------------------------------------------------------------------------------------ progress anomalies

test('progress anomalies: the source\'s score where the P6 file reads the same', () => {
  for (const [name, fixture, b] of [['cleanChain', 'cleanChain', B.cleanChain()], ['delayed', 'delayed', B.delayed()]] as const) {
    const p = assessed(F.progressAnomalies(scopeOf(b))), g = G(fixture, 'progress_audit_status_2026_01_20').data;
    assert.equal(p.examined, g.audit_metadata.tasks_examined, `${name} examined (milestones excluded)`);
    assert.equal(p.anomalies.length, g.summary.total, name);
    assert.equal(p.integrity_score, g.integrity_score, name);
    assert.equal(p.grade, g.grade, name);
  }
  // gamingStarted = the source's variant with T2 started: out of sequence only, high 0.7 over 2 activities = 65
  const s = assessed(F.progressAnomalies(scopeOf(B.gamingStarted()))), g = G('gaming', 'progress_audit_t2_started_status_2026_01_29');
  assert.deepEqual(s.anomalies.map((a) => [a.rule, a.id, a.severity, a.predecessor]), g.data.anomalies.map((a: any) => [a.type, a.task_id, a.severity, a.predecessor_id]));
  assert.equal(s.integrity_score, g.data.integrity_score);
  assert.equal(scoreStatus(s.integrity_score), g.status);
});

test('progress anomalies: progress with no actual start reads the raw %; the out-of-sequence part of the source\'s gamingCurrent needs a start', () => {
  // the source: T2 at 25% with no actual start = missing_actual_start (medium 0.4) + out_of_sequence (high 0.7) -> 45. In the P6 file the second does not apply (T2 has not started: the review rule): 1 - 0.4/2 = 80.
  const g = G('gaming', 'progress_audit_status_2026_01_29').data;
  assert.deepEqual(g.anomalies.map((a: any) => a.type), ['missing_actual_start', 'out_of_sequence']);
  assert.equal(g.integrity_score, 45);
  const p = assessed(F.progressAnomalies(scopeOf(B.gaming().current)));
  assert.deepEqual(p.anomalies.map((a) => [a.rule, a.id, a.severity]), [['missing_actual_start', 'T2', 'medium']]);
  assert.equal(p.integrity_score, 80);
  // percentComplete reads 0 without a start (the cost rollups), the raw % is the file's own
  const t2 = rows(B.gaming().current.db, 'TASK').find((t) => t.task_code === 'T2')!;
  assert.equal(t2.phys_complete_pct, '25');
});

test('progress anomalies: each rule alone, with its severity and the score by hand', () => {
  // a 5-activity project at data date 2026-01-20; examined = 5 (the milestone is not examined), the score is 100 * (1 - sum of weights / 5)
  const mk = () => B.project('RULES', [
    { id: 'A', duration_days: 5 }, { id: 'B', duration_days: 5, predecessors: ['A'] }, { id: 'C', duration_days: 5 }, { id: 'D', duration_days: 5 }, { id: 'E', duration_days: 5 }, { id: 'M', duration_days: 0, task_type: 'milestone', predecessors: ['E'] }], { dataDate: '2026-01-20' });
  const T = (b: B.Built, code: string) => rows(b.db, 'TASK').find((t) => t.proj_id === b.projId && t.task_code === code)!;
  const b = mk();
  T(b, 'A').act_start_date = '2026-01-25 00:00'; // 001: an actual start after the data date (high 0.7)
  T(b, 'C').act_start_date = '2026-01-10 00:00'; T(b, 'C').act_end_date = '2026-01-09 00:00'; // 002: finish before start (critical 1.0); also 001? no: both before the data date
  T(b, 'D').complete_pct_type = 'CP_Phys'; T(b, 'D').phys_complete_pct = '30'; // 003: progress with no actual start (medium 0.4)
  T(b, 'E').act_start_date = '2026-01-12 00:00'; // started, then: 005: unfinished work with a forecast finish before the data date (medium 0.4)
  T(b, 'E').reend_date = '2026-01-15 00:00';
  T(b, 'B').act_start_date = '2026-01-18 00:00'; // 004: started while A (FS) has not finished (high 0.7)
  const p = assessed(F.progressAnomalies(scopeOf(b)));
  const by = (rule: string) => p.anomalies.filter((a) => a.rule === rule).map((a) => a.id);
  assert.deepEqual(by('future_actuals'), ['A']);
  assert.deepEqual(by('invalid_sequence'), ['C']);
  assert.deepEqual(by('missing_actual_start'), ['D']);
  assert.deepEqual(by('out_of_sequence'), ['B']);
  assert.deepEqual(by('forecast_in_past'), ['E']);
  assert.equal(p.examined, 5);
  assert.deepEqual(p.by_severity, { critical: 1, high: 2, medium: 2, low: 0 });
  assert.equal(p.integrity_score, F.gradeOf(0) && Math.round(100 * (1 - (1.0 + 0.7 * 2 + 0.4 * 2) / 5) * 10) / 10, '(1.0 + 1.4 + 0.8) / 5 = 0.64 -> 36');
  assert.equal(p.integrity_score, 36);
  assert.equal(p.grade, 'F');
  // a completed activity is not unfinished work: its dates are not forecasts
  T(b, 'E').act_end_date = '2026-01-14 00:00';
  assert.deepEqual(assessed(F.progressAnomalies(scopeOf(b))).anomalies.filter((a) => a.rule === 'forecast_in_past'), []);
});

test('progress anomalies: not assessed without a data date; a status date makes it assessable', () => {
  const b = B.cleanChain();
  for (const p of rows(b.db, 'PROJECT')) p.last_recalc_date = '';
  const r = F.progressAnomalies(scopeOf(b));
  assert.equal(r.result, 'not_assessed');
  assert.match((r as { note: string }).note, /^CLEAN has no data date; pass status_date$/);
  const ok = assessed(F.progressAnomalies(scopeOf(b, { statusDate: parseP6Date('2026-01-05 00:00') })));
  assert.equal(ok.integrity_score, 100);
  assert.deepEqual(ok.projects_without_data_date, []);
  // a scope of two projects, one without a data date: the one with is examined, the other is named
  const two = B.cleanChain();
  applyOps(two.db, [{ op: 'add_project', currency: 'USD', id: 'NODD', start: '2026-02-02' }, { op: 'add_activity', id: 'Z', name: 'Z', duration_days: 3, project: 'NODD' }]);
  rows(two.db, 'PROJECT').find((p) => p.proj_short_name === 'NODD')!.last_recalc_date = '';
  const t = assessed(F.progressAnomalies(makeScope(two.db, { calendarDays: true })));
  assert.deepEqual(t.projects_without_data_date, ['NODD']);
  assert.equal(t.examined, 3);
});

// ------------------------------------------------------------------------------------------------ the grade and band tables

test('grades and bands: the source\'s tables, against the numbers it produced', () => {
  for (const f of ['cleanChain', 'withFloat', 'withLogicIssues', 'delayed', 'overAllocated', 'logicVariety']) {
    const a = G(f, 'logic_audit');
    assert.equal(F.gradeOf(a.data.logic_score), a.data.grade, f);
    assert.equal(scoreStatus(a.data.logic_score), a.status, f);
  }
  for (const f of ['cleanChain', 'withFloat', 'withLogicIssues', 'delayed', 'gamingCurrent', 'overAllocated']) {
    const r = G(f, 'risk_index_status'), idx = r.data.schedule_risk_index;
    assert.equal(F.riskLevelOf(idx.score), idx.risk_level, `${f} level`);
    assert.equal(F.riskGradeOf(idx.score), idx.grade, `${f} grade`);
    assert.equal(F.riskStatusOf(idx.score), r.status, `${f} status`);
    const ra = G(f, 'resource_analysis');
    assert.equal(F.riskStatusOf(100 - ra.score), ra.status, `${f} resource status`);
  }
  assert.deepEqual([95, 90, 89.9, 80, 79.9, 70, 69.9, 60, 59.9, 0].map(F.gradeOf), ['A', 'A', 'B', 'B', 'C', 'C', 'D', 'D', 'F', 'F']);
  assert.equal(F.gradeOf(null), null);
  assert.equal(F.gradeOf(NaN), null);
  assert.deepEqual([0, 19.9, 20, 39.9, 40, 59.9, 60, 79.9, 80, 100].map(F.riskLevelOf), ['low', 'low', 'moderate', 'moderate', 'elevated', 'elevated', 'high', 'high', 'critical', 'critical']);
  assert.deepEqual([[89.9, 'warning'], [90, 'pass'], [69.9, 'fail'], [70, 'warning']].map(([v]) => scoreStatus(v as number)), ['warning', 'pass', 'fail', 'warning']);
  assert.deepEqual([19.9, 20, 49.9, 50].map(F.riskStatusOf), ['pass', 'warning', 'warning', 'fail']);
});

