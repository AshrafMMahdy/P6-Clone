// Item 76, the blind review of ScheduleCraft's limits work: what was cut, clamped or left unsaid is refused or said, each
// check against the data itself (the rows, the dates), never against the helper the code uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rows, type Db } from '../core/db.ts';
import { applyOps } from '../core/project/ops.ts';
import { scheduleProjects } from '../core/schedule/cpm.ts';
import { expandLob } from '../core/lob/expand.ts';
import type { LobModel, LobTask } from '../core/lob/model.ts';
import { createPeriods, listPeriods, periodRange } from '../core/timesheet/timesheet.ts';
import { cycles } from '../core/project/integrity.ts';
import { lobImportNotes, shortCodes } from '../core/notes.ts';
import { progressCurves } from '../core/analysis/curves.ts';
import { parseXer } from '../core/xer/parse.ts';
import { SAMPLE } from '../core/encoding.ts';
import { marginsLeaveNoRoom } from '../renderer/print/layout.ts';
import { printProblem } from '../renderer/print/check.ts';
import { runTool } from '../core/query/tools.ts';
import { lintSchedule } from '../core/analysis/lint.ts';
import { parseMpx } from '../core/msp/mpx.ts';
import { makeCtx } from '../renderer/model.ts';
import * as B from './benchmark-fixtures.ts';

const ok = (db: Db, ops: unknown[]) => { const r = applyOps(db, ops as never); assert.ok(r.ok, JSON.stringify(r.error)); return r; };
const pid = (db: Db) => rows(db, 'PROJECT').find((p) => !p._baseline_of)!.proj_id;

// ------------------------------------------------------------------------------------------------ LOB: P6's code and name lengths

function lob(tasks: LobTask[]): { db: Db; projId: string; m: LobModel } {
  const db: Db = { tables: {} };
  ok(db, [{ op: 'add_project', currency: 'USD', id: 'LOB', start: '2026-03-02' }]);
  const locations: LobModel['locations'] = [{ code: 'F1', name: 'Floor 1', level: 1, parent: null }, { code: 'F2', name: 'Floor 2', level: 1, parent: null }];
  return { db, projId: pid(db), m: { version: 1, project: 'LOB', levels: ['Floor'], locations, tasks, links: [] } };
}
const task = (code: string, name: string, trade: string): LobTask => ({ code, name, trade, precision: 1, order: ['F1', 'F2'], items: [{ name, unit: 'm2', consumption: 1, quantities: [{ location: 'F1', quantity: 8 }, { location: 'F2', quantity: 8 }] }], segments: [{ from: 'F1', to: 'F2', crews: 1, crewSize: 1, productivity: 1, driver: 'crew', timing: 'asap' }] });

test('LOB trades longer than a P6 code value are shortened and kept apart, said; names past 120 characters are cut and said; a second expansion adds nothing again', () => {
  const long = 'Mechanical, electrical and plumbing first fix including sleeves and hangers';
  const { db, projId, m } = lob([task('A', 'Rough-in', `${long} (north)`), task('B', 'Rough-in', `${long} (south)`), task('C', 'x'.repeat(130), 'Tiling')]);
  const r = expandLob(db, projId, m, { hoursPerDay: 8 });
  assert.ok(r.ok, String(r.error));
  const type = rows(db, 'ACTVTYPE').find((t) => t.actv_code_type === 'Trade')!;
  const values = rows(db, 'ACTVCODE').filter((v) => v.actv_code_type_id === type.actv_code_type_id);
  // every value within P6's 60 characters, the two long trades kept as two values, each whole name as its description
  assert.ok(values.every((v) => v.short_name.length <= 60), values.map((v) => v.short_name).join(' | '));
  assert.equal(new Set(values.map((v) => v.short_name.toLowerCase())).size, 3);
  assert.deepEqual(values.map((v) => v.actv_code_name).sort(), [`${long} (north)`, `${long} (south)`, 'Tiling'].sort());
  const codeOf = (activity: string) => { const t = rows(db, 'TASK').find((x) => x.task_code === activity)!; const a = rows(db, 'TASKACTV').find((x) => x.task_id === t.task_id && x.actv_code_type_id === type.actv_code_type_id)!; return values.find((v) => v.actv_code_id === a.actv_code_id)!.actv_code_name; };
  assert.equal(codeOf('A-F1'), `${long} (north)`);
  assert.equal(codeOf('B-F2'), `${long} (south)`);
  // said: both trades shortened past 60 (the second also told apart), and the long activity names cut at P6's 120
  const said = r.notes.join(' ');
  assert.match(said, /2 trades’ Trade codes were longer than 60 characters and shortened/);
  assert.match(said, /2 activity names .* passed P6's 120 characters and were cut there: C-F1, C-F2/);
  const name = rows(db, 'TASK').find((t) => t.task_code === 'C-F1')!.task_name;
  assert.equal(name.length, 120);
  // the same plan again: nothing to add (the shortened values are found, not added a second time and refused)
  const again = expandLob(db, projId, m, { hoursPerDay: 8, previous: m });
  assert.ok(again.ok, String(again.error));
  assert.equal(rows(db, 'ACTVCODE').filter((v) => v.actv_code_type_id === type.actv_code_type_id).length, 3);
  assert.equal(again.added, 0);
});

test('short codes: a clash told from a cut, and caseless where P6 compares codes without case', () => {
  const s = shortCodes(4, true);
  assert.equal(s.code('ABCDEF'), 'ABCD');
  assert.equal(s.code('abcd'), 'ab-2');
  assert.deepEqual(s.shortened, ['ABCDEF → ABCD']);
  assert.deepEqual(s.renamed, ['abcd → ab-2']);
  const exact = shortCodes(4);
  exact.code('ABCD');
  assert.equal(exact.code('abcd'), 'abcd');
});

test('a Tactplan grid gives no hours a day: the note says each task works 8 (P6\'s default)', () => {
  const n = lobImportNotes({ start: '2026-01-05', ownStart: true, vico: false, tactplanHours: 8 }).join(' ');
  assert.match(n, /each task works 8 hours a day \(P6's default\)/);
});

// ------------------------------------------------------------------------------------------------ timesheet periods

test('batch-created timesheet periods skip only those overlapping an existing one; 50,000 are made in one pass', () => {
  const db: Db = { tables: {} };
  const day = (s: string) => Date.parse(`${s}T00:00:00Z`) / 60000;
  // an existing period in the middle (the 3rd week) and one long one later (weeks 6 and 7)
  createPeriods(db, day('2026-01-19'), 1, 7);
  createPeriods(db, day('2026-02-09'), 1, 14);
  const made = createPeriods(db, day('2026-01-05'), 8, 7);
  const starts = made.map((r) => r.start_date.slice(0, 10));
  assert.deepEqual(starts, ['2026-01-05', '2026-01-12', '2026-01-26', '2026-02-02', '2026-02-23']);
  // none overlaps another, recomputed from the rows themselves
  const all = listPeriods(db).map(periodRange).sort((a, b) => a.start - b.start);
  for (let i = 1; i < all.length; i++) assert.ok(all[i].start >= all[i - 1].end);
  const big: Db = { tables: {} };
  const t0 = Date.now();
  assert.equal(createPeriods(big, day('2026-01-05'), 50000, 1).length, 50000);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  assert.equal(new Set(rows(big, 'TSDATES').map((r) => r.ts_id)).size, 50000);
});

// ------------------------------------------------------------------------------------------------ integrity, financial periods

test('a row naming itself as parent is a cycle even when its id is shared; each key said once', () => {
  const db: Db = { tables: { PROJWBS: { name: 'PROJWBS', fields: ['wbs_id', 'parent_wbs_id', 'wbs_short_name'], rows: [{ wbs_id: '1', parent_wbs_id: '', wbs_short_name: 'A' }, { wbs_id: '2', parent_wbs_id: '', wbs_short_name: 'B' }, { wbs_id: '1', parent_wbs_id: '1', wbs_short_name: 'A2' }] } } };
  const c = cycles(db, 'PROJWBS');
  assert.equal(c.length, 1, JSON.stringify(c));
  assert.match(c[0].message, /own ancestor/);
});

test('a financial period overlapping any existing one is refused, however the existing ones nest', () => {
  const db: Db = { tables: {} };
  ok(db, [{ op: 'add_project', currency: 'USD', id: 'F', start: '2026-01-05' }]);
  // a file's own periods may overlap one another (nothing checks them when it opens): a year, and a month inside it
  ok(db, [{ op: 'add_financial_periods', periods: [{ name: 'Y2026', start: '2026-01-01', end: '2026-12-31' }] }]);
  const y = rows(db, 'FINDATES')[0];
  db.tables.FINDATES.rows.push({ ...y, fin_dates_id: String(Number(y.fin_dates_id) + 1), fin_dates_name: 'M03', start_date: '2026-03-01 00:00', end_date: '2026-03-31 00:00' });
  const r = applyOps(db, [{ op: 'add_financial_periods', periods: [{ name: 'JUN', start: '2026-06-01', end: '2026-06-30' }] }] as never);
  assert.equal(r.ok, false);
  assert.match(r.error!.message, /overlap/i);
  ok(db, [{ op: 'add_financial_periods', periods: [{ name: 'Y2027', start: '2027-01-01', end: '2027-12-31' }] }]);
});

// ------------------------------------------------------------------------------------------------ charts and print

test('progress curves over more periods than the bound are refused naming the activity that sets each end', () => {
  const b = B.project('W', [{ id: 'A', duration_days: 2 }, { id: 'Z', duration_days: 2, predecessors: ['A'] }]);
  ok(b.db, [{ op: 'update_activity', id: 'Z', constraint: { type: 'start_on_or_after', date: '2999-01-04' } }]);
  scheduleProjects(b.db, [pid(b.db)]);
  assert.throws(() => progressCurves(b.db, [pid(b.db)], { period: 'week' }), (e: Error & { code?: string; hint?: string }) => {
    assert.equal(e.code, 'dates_out_of_range');
    assert.match(`${e.message} ${e.hint}`, /activity Z's \(2999/);
    return true;
  });
  // the call's own from / to: said as the ones passed
  assert.throws(() => progressCurves(b.db, [pid(b.db)], { period: 'week', from: Date.parse('2026-01-05T00:00:00Z') / 60000, to: Date.parse('2900-01-05T00:00:00Z') / 60000 }), (e: Error & { hint?: string }) => /the from you passed .* the to you passed|from you passed/.test(`${e.message} ${e.hint}`));
});

test('margins that leave no room on the paper are refused; a side not sent counts as its default, not 0', () => {
  // A4 portrait is 297 mm tall
  assert.match(marginsLeaveNoRoom('A4', false, { top: 290, bottom: 10, left: 10, right: 10 }) ?? '', /leave no room on A4 paper \(210 x 297 mm\)/);
  assert.equal(marginsLeaveNoRoom('A4', false, { top: 280, bottom: 10, left: 10, right: 10 }), null);
  assert.match(marginsLeaveNoRoom('A4', true, { top: 10, bottom: 10, left: 150, right: 150 }) ?? '', /297 x 210 mm, landscape/);
  const b = B.project('M', [{ id: 'A', duration_days: 2 }]);
  // top 290 alone: with the default bottom margin it passes the paper's height, so nothing is printed
  const p = printProblem(b.db, { settings: { paper: 'A4', landscape: false, margins: { top: 290 } } } as never, 'schedule');
  assert.match(p?.message ?? '', /margins leave no room on A4/);
  assert.equal(printProblem(b.db, { settings: { paper: 'A4', landscape: false, margins: { top: 290, bottom: 0 } } } as never, 'schedule'), null);
});

// ------------------------------------------------------------------------------------------------ trace logic

test('trace logic: one note a direction, naming the activities whose logic goes on past the levels traced', () => {
  const ids = Array.from({ length: 12 }, (_, i) => ({ id: `A${i + 1}`, duration_days: 1, predecessors: i ? [`A${i}`] : [] }));
  const b = B.project('T', ids);
  const ctx = makeCtx(b.db, { hoursPerDay: 8, dateFormat: 'dd-MMM-yy', showTime: false, durationDecimals: 0 } as never);
  const r = runTool('trace_logic', { activity_ids: ['A5', 'A6', 'A7'] }, b.db, ctx, [pid(b.db)], 8) as { notes: string[] };
  assert.equal(r.notes.length, 2, JSON.stringify(r.notes));
  assert.match(r.notes[0], /^Predecessors go on past level 3 for A5, A6, A7 \(the levels traced when predecessors is not given\); pass predecessors for more\.$/);
  assert.match(r.notes[1], /^Successors go on past level 3 for A5, A6, A7/);
  const one = runTool('trace_logic', { activity_id: 'A2' }, b.db, ctx, [pid(b.db)], 8) as { notes?: string[] };
  assert.deepEqual(one.notes, ['Successors go on past level 3 (the levels traced when successors is not given); pass successors for more.']);
});

// ------------------------------------------------------------------------------------------------ a code page read from part of the file

test('Windows-1252 recognised from the first part of a large file is said; from the whole text it is not', () => {
  const line = (n: number) => `%R\t${n}\tCaf\xe9 r\xe9sum\xe9 ${'x'.repeat(60)}\n`;
  const head = 'ERMHDR\t19.12\t2026-01-05\tProject\tadmin\tdbx\tProject Management\tUSD\n%T\tMEMTYPE\n%F\tmemo_type_id\tmemo_type\n';
  const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const small = latin(head + line(1) + '%E\n');
  assert.ok(!parseXer(small).findings.some((f) => f.code === 'ENCODING_CODEPAGE'));
  let body = '';
  for (let n = 0; body.length < SAMPLE + 1048576; n++) body += line(n);
  const big = parseXer(latin(head + body + '%E\n'));
  const f = big.findings.find((x) => x.code === 'ENCODING_CODEPAGE');
  assert.ok(f, 'said');
  assert.match(f!.message, /recognised from the first 4 MB of its 5 MB of lines with non-ASCII text/);
});

// ------------------------------------------------------------------------------------------------ counts that are gone

test('every row on a parent cycle is listed (no stop at 21); a child under a cycle is not blamed', () => {
  const R: Record<string, string>[] = [];
  for (let i = 0; i < 30; i++) R.push({ wbs_id: `x${i}`, parent_wbs_id: `y${i}`, wbs_short_name: `X${i}` }, { wbs_id: `y${i}`, parent_wbs_id: `x${i}`, wbs_short_name: `Y${i}` });
  R.push({ wbs_id: 'z', parent_wbs_id: 'x0', wbs_short_name: 'Z' });
  const c = cycles({ tables: { PROJWBS: { name: 'PROJWBS', fields: ['wbs_id', 'parent_wbs_id', 'wbs_short_name'], rows: R } } } as Db, 'PROJWBS');
  assert.equal(c.length, 60);
  assert.ok(!c.some((p) => p.key.endsWith('|z')));
});

test('a redundant FS link reached only past 3,000 steps of other logic is found', () => {
  const n = 3500;
  const b = B.project('R', Array.from({ length: n }, (_, i) => ({ id: `A${i + 1}`, duration_days: 1, predecessors: i ? [`A${i}`] : [] })), { schedule: false });
  ok(b.db, [{ op: 'add_relationship', pred: 'A1', succ: `A${n}` }]);
  const r = lintSchedule(b.db, { profile: 'platform', checks: ['redundant_links'] });
  const red = r.checks.find((c) => c.id === 'redundant_links')!;
  assert.equal(red.fixes_total, 1, JSON.stringify(red).slice(0, 400));
});

// ------------------------------------------------------------------------------------------------ Microsoft Project files

const mpxWith = (lines: string[]) => [
  'MPX,Microsoft Project for Windows,4.0,ANSI', '10,$,0,2,",",.', '11,2,1,1,8,40,$0.00/h,$0.00/h,1,1', '12,0,0,480,/,:,am,pm,0,0',
  '20,Standard,0,1,1,1,1,1,0', '25,2,8:00am,12:00pm,1:00pm,5:00pm', ...lines.filter((l) => l.startsWith('26,')),
  '30,Warehouse,,,Standard,03/02/26 8:00am,,0,03/02/26 8:00am', '41,40,49,1', ...lines.filter((l) => l.startsWith('50,')),
  '61,90,98,1,3,40', '70,1,1,Dig,1,5d',
].join('\r\n');

test('an MPX calendar exception past Microsoft Project\'s dates is read within them and said (MSP_CAL_RANGE)', () => {
  const { findings } = parseMpx(mpxWith(['26,12/25/2026,12/26/2026,0', '26,12/20/2150,12/31/2150,0']));
  const f = findings.filter((x) => x.code === 'MSP_CAL_RANGE');
  assert.equal(f.length, 1, JSON.stringify(findings.map((x) => x.code)));
  assert.match(f[0].message, /2150/);
});

test('MPX resource IDs past 20 characters are shortened, kept apart and said (MSP_RESOURCE_ID); the whole name stays the name', () => {
  const { db, findings } = parseMpx(mpxWith(['50,1,1,Tower crane operator north', '50,2,2,Tower crane operator south', '50,3,3,Crane']));
  const ids = rows(db, 'RSRC').map((r) => r.rsrc_short_name).sort();
  assert.deepEqual(ids, ['Crane', 'Tower crane oper-2', 'Tower crane operator']);
  assert.deepEqual(rows(db, 'RSRC').map((r) => r.rsrc_name).sort(), ['Crane', 'Tower crane operator north', 'Tower crane operator south']);
  const f = findings.find((x) => x.code === 'MSP_RESOURCE_ID');
  assert.match(f?.message ?? '', /2 resource IDs were made from the first 20 characters/);
});
