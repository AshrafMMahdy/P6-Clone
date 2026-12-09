// Item 61: Asta Powerproject .pp read through MPXJ (the reader the clone ships for .mpp; a .pp of Powerproject 13 on is a SQLite database, so
// the pinned sqlite-jdbc jar), as the Microsoft Project XML MPXJ makes of it. The clone writes no .pp: a save to one is refused, naming the
// formats Asta imports. The file is tests/fixtures/asta/synthetic.pp (made by make-synthetic-pp.mjs: Asta's tables, a programme of our own),
// and every date below is worked out by hand from it: reported to 16 March 2026, foundations half done, the frame 20 working days over Good
// Friday (the calendar's one holiday).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setRoots } from '../mcp/runtime.ts';
import { detectFormat, exportFile, parseFile, readRaw } from '../renderer/io.ts';
import { mpxjHome } from '../core/msp/mpp.ts';
import { skipWithoutReference } from './mpxj-reference.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'asta', 'synthetic.pp');
const root = mkdtempSync(join(tmpdir(), 'p6-asta-'));
setRoots(null, root);
const call = async (name: string, args: Record<string, unknown>) => {
  const { callEngineTool: callTool, toolResult } = await import('../mcp/server.ts');
  const r = await callTool(name, args);
  return { err: r.isError, d: toolResult(r.out, r.isError).structuredContent as any };
};
const SQLITE = new TextEncoder().encode('SQLite format 3\0');

test('a .pp is known by its name or by its first bytes (a SQLite database), and the readers that cannot run MPXJ say where to turn', () => {
  assert.equal(detectFormat('plan.pp', new Uint8Array(8)), 'pp');
  assert.equal(detectFormat('plan.PPB', new Uint8Array(8)), 'pp');
  assert.equal(detectFormat('renamed.dat', SQLITE), 'pp');
  assert.equal(detectFormat('a.mpp', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])), 'mpp'); // (unchanged)
  const p = parseFile('plan.pp', SQLITE);
  assert.equal(p.findings[0].severity, 'fatal');
  assert.equal(p.findings[0].code, 'PP_NEEDS_READER');
  assert.throws(() => readRaw(SQLITE, 'pp'), /Asta Powerproject .pp files are read through MPXJ/);
  assert.throws(() => exportFile({ tables: {} }, 'pp', { version: '', projIds: [] }), /does not write Asta Powerproject files/);
});

test('the synthetic .pp is a SQLite database, as a real .pp of Powerproject 13 on is', () => {
  const b = readFileSync(FIXTURE);
  assert.deepEqual([...b.subarray(0, 16)], [...SQLITE]);
});

test('open_file reads a .pp without Asta: the report date as the data date, progress, links, the calendar\'s holiday; F9 follows from there; P6 XML and Microsoft Project XML written back carry the data date; a save to .pp is refused with the formats Asta imports', { timeout: 300_000 }, async (t) => {
  if (skipWithoutReference(t)) return;
  const home = mpxjHome()!;
  const sqlite = [join(home, 'sqlite-jdbc-3.51.2.0.jar'), join(home, 'lib', 'sqlite-jdbc-3.51.2.0.jar')].some((f) => existsSync(f));
  if (!sqlite) {
    if (process.env.P6CLONE_REQUIRE_REFERENCE === '1') assert.fail('the pinned sqlite-jdbc jar is not beside MPXJ (fetchMpxj puts it there)');
    return t.skip('the pinned sqlite-jdbc jar is not here (fetchMpxj from scripts/mpxj-files.mjs fetches it)');
  }
  const file = join(root, 'Programme.pp');
  copyFileSync(FIXTURE, file);
  const o = await call('open_file', { path: file });
  assert.equal(o.err, false, JSON.stringify(o.d).slice(0, 400));
  assert.equal(o.d.format, 'pp');
  const H = { handle: o.d.handle, owner_key: o.d.owner_key };
  const notes = JSON.stringify(o.d.diagnostics);
  assert.match(notes, /PP_READ/);
  assert.match(notes, /\.ppb file of its own beside the project: none is in the \.pp/);

  const rows = async (table: string, columns: string[]) => {
    const r = (await call('read_table', { handle: H.handle, table, columns })).d;
    return r.rows.map((x: unknown[]) => Object.fromEntries(columns.map((c, i) => [c, x[i]])));
  };
  const [proj] = await rows('PROJECT', ['proj_short_name', 'last_recalc_date']);
  assert.deepEqual(proj, { proj_short_name: 'ASTA-TEST', last_recalc_date: '2026-03-16 00:00' }, 'Asta\'s report date is the data date');
  const T = await rows('TASK', ['task_name', 'task_type', 'status_code', 'act_start_date', 'act_end_date', 'remain_drtn_hr_cnt', 'phys_complete_pct']);
  const by = (n: string) => T.find((x: Record<string, string>) => x.task_name === n);
  assert.equal(T.length, 4);
  assert.deepEqual([by('Site set-up').status_code, by('Site set-up').act_start_date, by('Site set-up').act_end_date], ['TK_Complete', '2026-03-02 08:00', '2026-03-06 17:00']);
  assert.deepEqual([by('Foundations').status_code, by('Foundations').act_start_date, Number(by('Foundations').remain_drtn_hr_cnt)], ['TK_Active', '2026-03-09 08:00', 40]);
  assert.equal(by('Frame').status_code, 'TK_NotStart');
  assert.match(by('Frame complete').task_type, /Mile/);
  assert.equal((await rows('TASKPRED', ['pred_type'])).filter((x: Record<string, string>) => x.pred_type === 'PR_FS').length, 3);

  // F9 at the data date: the foundations' 40 hours left run 16-20 March, the frame its 20 days from 23 March, over Good Friday, to Monday 20 April
  assert.equal((await call('schedule', H)).err, false);
  const S = await rows('TASK', ['task_name', 'early_start_date', 'early_end_date']);
  const at = (n: string) => S.find((x: Record<string, string>) => x.task_name === n);
  assert.deepEqual([at('Foundations').early_start_date, at('Foundations').early_end_date], ['2026-03-16 08:00', '2026-03-20 17:00']);
  assert.deepEqual([at('Frame').early_start_date, at('Frame').early_end_date], ['2026-03-23 08:00', '2026-04-20 17:00']);
  assert.equal(at('Frame complete').early_end_date, '2026-04-20 17:00');

  // back to Asta: never as .pp; as P6 XML or Microsoft Project XML, each carrying the data date
  const pp = await call('save', { ...H, path: join(root, 'back.pp') });
  assert.equal(pp.err, true);
  assert.match(JSON.stringify(pp.d), /does not write Asta Powerproject files/);
  assert.match(JSON.stringify(pp.d), /Save as P6 XML \(a path ending \.xml\), which Asta Powerproject imports/);
  assert.equal((await call('save', { ...H, path: join(root, 'back.xml') })).err, false);
  assert.match(readFileSync(join(root, 'back.xml'), 'utf8'), /<DataDate>2026-03-16T00:00:00<\/DataDate>/);
  assert.equal((await call('save', { ...H, path: join(root, 'back-msp.xml'), format: 'mspdi' })).err, false);
  assert.match(readFileSync(join(root, 'back-msp.xml'), 'utf8'), /<StatusDate>2026-03-16T00:00:00<\/StatusDate>/);
});
