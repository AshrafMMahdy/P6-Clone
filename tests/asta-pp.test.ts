// Item 61: Asta Powerproject .pp read through MPXJ (the reader ScheduleCraft ships for .mpp; a .pp of Powerproject 13 on is a SQLite database, so
// the pinned sqlite-jdbc jar), as the Microsoft Project XML MPXJ makes of it. ScheduleCraft writes no .pp: a save to one is refused, naming the
// formats Asta imports. The file is tests/fixtures/asta/synthetic.pp (made by make-synthetic-pp.mjs: Asta's tables, a programme of our own),
// and every date below is worked out by hand from it: reported to 16 March 2026, foundations half done, the frame 20 working days over Good
// Friday (the calendar's one holiday). tests/fixtures/asta/real-anonymised.pp is a real programme saved by Asta and progressed to 30 November
// 2026, anonymised (anonymise-pp.py); what the read must give is recomputed from its own rows (node:sqlite), not by ScheduleCraft's code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setRoots } from '../mcp/runtime.ts';
import { detectFormat, exportFile, parseFile, readRaw } from '../renderer/io.ts';
import { mpxjHome } from '../core/msp/mpp.ts';
import { skipWithoutReference } from './mpxj-reference.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'asta', 'synthetic.pp');
const REAL = join(import.meta.dirname, 'fixtures', 'asta', 'real-anonymised.pp');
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

/** Whether MPXJ and the pinned sqlite-jdbc jar are here (a release run requires them: SCHEDULECRAFT_REQUIRE_REFERENCE=1). */
const noReader = (t: { skip: (m: string) => void }): boolean => {
  if (skipWithoutReference(t as never)) return true;
  const home = mpxjHome()!;
  if ([join(home, 'sqlite-jdbc-3.51.2.0.jar'), join(home, 'lib', 'sqlite-jdbc-3.51.2.0.jar')].some((f) => existsSync(f))) return false;
  if (process.env.SCHEDULECRAFT_REQUIRE_REFERENCE === '1') assert.fail('the pinned sqlite-jdbc jar is not beside MPXJ (fetchMpxj puts it there)');
  t.skip('the pinned sqlite-jdbc jar is not here (fetchMpxj from scripts/mpxj-files.mjs fetches it)');
  return true;
};

test('open_file reads a .pp without Asta: the report date as the data date, progress, links, the calendar\'s holiday; F9 follows from there; P6 XML and Microsoft Project XML written back carry the data date; a save to .pp is refused with the formats Asta imports', { timeout: 300_000 }, async (t) => {
  if (noReader(t)) return;
  const file = join(root, 'Programme.pp');
  copyFileSync(FIXTURE, file);
  const o = await call('open_file', { path: file });
  assert.equal(o.err, false, JSON.stringify(o.d).slice(0, 400));
  assert.equal(o.d.format, 'pp');
  const H = { handle: o.d.handle, owner_key: o.d.owner_key };
  const notes = JSON.stringify(o.d.diagnostics);
  assert.match(notes, /PP_READ/);
  assert.match(notes, /Not read: Asta's own % complete .*the project's title .*task pools \(template networks .*baselines \(Asta keeps each in a \.ppb file of its own beside the project\)/);

  const rows = async (table: string, columns: string[]) => {
    const r = (await call('read_table', { handle: H.handle, table, columns })).d;
    return r.rows.map((x: unknown[]) => Object.fromEntries(columns.map((c, i) => [c, x[i]])));
  };
  const [proj] = await rows('PROJECT', ['proj_short_name', 'last_recalc_date']);
  assert.deepEqual(proj, { proj_short_name: 'ASTA-TEST', last_recalc_date: '2026-03-16 00:00' }, 'Asta\'s report date is the data date');
  // the project is named by its Project ID (MPXJ does not read Asta's title, and its guess is not taken)
  assert.equal((await rows('PROJWBS', ['wbs_name', 'proj_node_flag'])).find((w: Record<string, string>) => w.proj_node_flag === 'Y').wbs_name, 'ASTA-TEST');
  const T = await rows('TASK', ['task_code', 'task_name', 'task_type', 'status_code', 'act_start_date', 'act_end_date', 'remain_drtn_hr_cnt', 'phys_complete_pct']);
  const by = (n: string) => T.find((x: Record<string, string>) => x.task_name === n);
  assert.equal(T.length, 4);
  // Asta's unique task IDs are the Activity IDs (as Asta's own export to Primavera writes them); the milestone has none, so it gets one, as from Asta
  assert.deepEqual(['Site set-up', 'Foundations', 'Frame'].map((n) => by(n).task_code), ['201', '202', '203']);
  assert.match(by('Frame complete').task_code, /^A\d+$/);
  assert.deepEqual([by('Site set-up').status_code, by('Site set-up').act_start_date, by('Site set-up').act_end_date], ['TK_Complete', '2026-03-02 08:00', '2026-03-06 17:00']);
  assert.deepEqual([by('Foundations').status_code, by('Foundations').act_start_date, Number(by('Foundations').remain_drtn_hr_cnt)], ['TK_Active', '2026-03-09 08:00', 40]);
  assert.equal(by('Frame').status_code, 'TK_NotStart');
  assert.match(by('Frame complete').task_type, /Mile/);
  assert.equal((await rows('TASKPRED', ['pred_type'])).filter((x: Record<string, string>) => x.pred_type === 'PR_FS').length, 3);

  // a plain F9 keeps the dates Asta calculated, and says whose they are
  const kept = await call('schedule', H);
  assert.equal(kept.err, false);
  assert.match(JSON.stringify(kept.d.notes), /ASTA-TEST keeps the dates Asta Powerproject calculated/);
  // F9 at the data date calculates: the foundations' 40 hours left run 16-20 March, the frame its 20 days from 23 March, over Good Friday, to Monday 20 April
  const f9 = await call('schedule', { ...H, data_date: '2026-03-16' });
  assert.equal(f9.err, false, JSON.stringify(f9.d).slice(0, 300));
  assert.ok(!f9.d.kept_msp_dates, 'the dates were calculated, not kept');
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
  // nor another format under a .pp name: it would be taken for an Asta file
  const named = await call('save', { ...H, path: join(root, 'back2.pp'), format: 'p6xml' });
  assert.equal(named.err, true);
  assert.match(JSON.stringify(named.d), /ends in the extension of Asta Powerproject's own files.*would be taken for one/);
  assert.equal((await call('save', { ...H, path: join(root, 'back.xml') })).err, false);
  assert.match(readFileSync(join(root, 'back.xml'), 'utf8'), /<DataDate>2026-03-16T00:00:00<\/DataDate>/);
  const msp = await call('save', { ...H, path: join(root, 'back-msp.xml'), format: 'mspdi' });
  assert.equal(msp.err, false);
  assert.match(readFileSync(join(root, 'back-msp.xml'), 'utf8'), /<StatusDate>2026-03-16T00:00:00<\/StatusDate>/);
  assert.doesNotMatch(JSON.stringify(msp.d), /moved task/, 'nothing moved: no task is reported as moved');
});

test('the desktop import reads a .pp as open_file does: Asta\'s IDs, the note of what is not read, Asta named as the dates\' source', { timeout: 300_000 }, async (t) => {
  if (noReader(t)) return;
  const { mppToMspdi, astaTaskIds } = await import('../core/msp/mpp.ts');
  const { parseFileAsync } = await import('../renderer/io.ts');
  // the main process's asta:ppToXml (main/main.ts), run here
  const ppToXml = async () => ({ xml: new TextEncoder().encode((await mppToMspdi(FIXTURE, 'pp')).slice()), ids: [...(await astaTaskIds(FIXTURE))] as [string, string][] });
  const p = await parseFileAsync('Programme.pp', readFileSync(FIXTURE), 'pp', { mppToXml: async () => new Uint8Array(), ppToXml });
  assert.equal(p.format, 'pp');
  assert.ok(p.findings.some((f) => f.code === 'PP_READ'));
  assert.deepEqual(p.db.tables.TASK.rows.filter((r) => r.task_type !== 'TT_Mile' && r.task_type !== 'TT_FinMile').map((r) => r.task_code).sort(), ['201', '202', '203']);
  assert.ok(p.db.tables.PROJECT.rows.every((r) => r._source_app === 'Asta Powerproject'));
});

test('a file only named .pp is told for what it is; a missing SQLite driver is the installation\'s fault, not the file\'s', { timeout: 120_000 }, async (t) => {
  if (noReader(t)) return;
  const pdf = join(root, 'Report.pp');
  writeFileSync(pdf, '%PDF-1.7\n%binary\n');
  const r = await call('open_file', { path: pdf });
  assert.equal(r.err, true);
  assert.match(JSON.stringify(r.d), /the file is a PDF/);
  assert.doesNotMatch(JSON.stringify(r.d), /Asta Powerproject's own format/);
  // MPXJ without the sqlite-jdbc jar beside it
  const lib = join(mkdtempSync(join(tmpdir(), 'p6-mpxj-')), 'lib');
  mkdirSync(lib);
  const home = mpxjHome()!, from = existsSync(join(home, 'lib')) ? join(home, 'lib') : home;
  for (const f of readdirSync(from)) if (f.endsWith('.jar') && !f.startsWith('sqlite-jdbc')) copyFileSync(join(from, f), join(lib, f));
  const was = process.env.SCHEDULECRAFT_MPXJ;
  process.env.SCHEDULECRAFT_MPXJ = dirname(lib);
  try {
    const file = join(root, 'NoDriver.pp');
    copyFileSync(FIXTURE, file);
    const o = await call('open_file', { path: file });
    assert.equal(o.err, true);
    assert.equal(o.d.error.code, 'mpp_reader_missing', JSON.stringify(o.d).slice(0, 300));
    assert.match(o.d.error.reason, /SQLite driver MPXJ reads it through \(sqlite-jdbc/);
  } finally { if (was == null) delete process.env.SCHEDULECRAFT_MPXJ; else process.env.SCHEDULECRAFT_MPXJ = was; }
});

test('a real .pp saved by Asta (progressed, anonymised) reads as its own rows say: every live task and milestone, none of the task pools Asta keeps beside the programme, the completed ones, the links between them (a link to a summary is dropped and said), the report date; F9 keeps Asta\'s dates', { timeout: 300_000 }, async (t) => {
  if (noReader(t)) return;
  // what the file holds, from its rows: Asta's task pools (template networks shown under "Task Pools" in its project view, excluded from its
  // calculations, reports and exports) sit under a top-level bar that is its own parent (SUBPROJECT_ID = ID); MPXJ leaves them out (it calls
  // them deleted items: "Improve identification of deleted items when reading certain Asta Powerproject PP files", MPXJ 16.5.0)
  const db = new DatabaseSync(REAL, { readOnly: true });
  const all = (sql: string) => db.prepare(sql).all() as Array<Record<string, any>>;
  const barOfExpanded = new Map(all('SELECT ID, BAR FROM EXPANDED_TASK').map((r) => [r.ID, r.BAR]));
  const bars = all('SELECT ID, EXPANDED_TASK, SUBPROJECT_ID FROM BAR');
  const pooled = new Set(bars.filter((b) => b.SUBPROJECT_ID === b.ID).map((b) => b.ID));
  for (let grew = true; grew;) { grew = false; for (const b of bars) if (!pooled.has(b.ID) && pooled.has(barOfExpanded.get(b.EXPANDED_TASK))) { pooled.add(b.ID); grew = true; } }
  const live = (table: string) => all(`SELECT * FROM ${table}`).filter((r) => !pooled.has(r.BAR));
  const tasks = live('TASK'), miles = live('MILESTONE');
  const leaf = new Set([...tasks, ...miles].map((r) => r.ID));
  const sectionOf = new Map(all('SELECT ID, TASK FROM TASK_COMPLETED_SECTION').map((r) => [r.ID, r.TASK]));   // a link may end on a completed section of a task
  const summary = new Set([...barOfExpanded.keys(), ...bars.map((b) => b.ID)]);
  const end = (id: number) => (leaf.has(id) ? 'leaf' : leaf.has(sectionOf.get(id)) ? 'leaf' : summary.has(id) ? 'summary' : 'pool');
  const links = all('SELECT START_TASK, END_TASK FROM LINK').map((l) => [end(l.START_TASK), end(l.END_TASK)]);
  const leafLinks = links.filter(([a, b]) => a === 'leaf' && b === 'leaf').length;
  const summaryLinks = links.filter(([a, b]) => a !== 'pool' && b !== 'pool' && (a === 'summary' || b === 'summary')).length;
  const done = new Set([...tasks.filter((r) => r.OVERALL_PERCENT_COMPLETE === 100), ...miles.filter((r) => r.COMPLETED === 1)].map((r) => String(r.ID)));
  const [{ REPORT_DATE }] = all('SELECT p.REPORT_DATE FROM PROGRESS_PERIOD p JOIN USERR u ON u.CURRENT_PROGRESS_PERIOD = p.ID');
  const [{ PROJECT_END }] = all('SELECT PROJECT_END FROM PROJECT_SUMMARY');
  db.close();
  assert.ok(pooled.size > 0 && tasks.length > 500 && done.size > 100 && summaryLinks > 0, 'the fixture holds task pools, progress and links to summaries');

  const file = join(root, 'Real.pp');
  copyFileSync(REAL, file);
  const o = await call('open_file', { path: file });
  assert.equal(o.err, false, JSON.stringify(o.d).slice(0, 400));
  assert.equal(o.d.format, 'pp');
  const H = { handle: o.d.handle, owner_key: o.d.owner_key };
  const rows = async (table: string, columns: string[]) => {
    const out: Array<Record<string, string>> = [];
    for (let offset = 0; ;) {
      const r = (await call('read_table', { handle: H.handle, table, columns, offset })).d;
      out.push(...r.rows.map((x: unknown[]) => Object.fromEntries(columns.map((c, i) => [c, x[i]]))));
      if (!r.next_offset) return out;
      offset = r.next_offset;
    }
  };
  const [proj] = await rows('PROJECT', ['last_recalc_date']);
  assert.equal(proj.last_recalc_date, String(REPORT_DATE).slice(0, 16), 'Asta\'s report date is the data date');
  const T = await rows('TASK', ['task_id', 'task_code', 'task_type', 'status_code']);
  assert.deepEqual(new Set(T.map((x) => x.task_id)), new Set([...leaf].map(String)), 'every live task and milestone, nothing of a task pool');
  const uniqueId = new Map([...tasks, ...miles].map((r) => [String(r.ID), r.UNIQUE_TASK_ID]));
  assert.ok(T.every((x) => x.task_code === uniqueId.get(x.task_id)), 'each activity\'s ID is Asta\'s unique task ID');
  assert.equal(T.filter((x) => /Mile/.test(x.task_type)).length, miles.length);
  assert.deepEqual(new Set(T.filter((x) => x.status_code === 'TK_Complete').map((x) => x.task_id)), done);
  assert.equal((await rows('TASKPRED', ['task_id'])).length, leafLinks);
  const said = (o.d.diagnostics.findings as Array<{ code: string }>).filter((f) => f.code === 'MSP_SUMMARY_LINK').length;
  assert.equal(said, summaryLinks, 'each link to a summary task is said as dropped');

  const f9 = (await call('schedule', H)).d;
  assert.equal(f9.data_date, String(REPORT_DATE).slice(0, 16));
  assert.equal(f9.finish, String(PROJECT_END).slice(0, 16), 'F9 keeps the finish Asta calculated');
  assert.match(JSON.stringify(f9.notes), /keeps the dates Asta Powerproject calculated/);
  const mspBack = await call('save', { ...H, path: join(root, 'real-back-msp.xml'), format: 'mspdi' });
  assert.equal(mspBack.err, false);
  assert.doesNotMatch(JSON.stringify(mspBack.d), /moved task/, 'nothing moved: no task is reported as moved');
  assert.equal((await call('save', { ...H, path: join(root, 'real-back.xml') })).err, false);
  assert.match(readFileSync(join(root, 'real-back.xml'), 'utf8'), new RegExp(`<DataDate>${String(REPORT_DATE).slice(0, 10)}T00:00:00</DataDate>`));
});
