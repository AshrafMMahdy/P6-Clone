// Item 29.4 (owner 2026-11-29: "Yes to A and B. Remove all C"): the tools an agent is given — one tool per job, each running the engine's own
// implementation of that job, so an agent's call answers what the implementation answers. The desktop app's panels call the
// implementations themselves (callEngineTool), the agent the merged tools (callTool).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { callEngineTool, callTool, instructions, toolResult, toolsList } from '../mcp/server.ts';
import { setRoots } from '../mcp/runtime.ts';
import { readFileSync } from 'node:fs';
import { reasonerModelPath } from '../core/analysis/hrmRuntime.ts';

const writeRoot = mkdtempSync(join(tmpdir(), 'p6-agent-tools-'));
setRoots(join(import.meta.dirname, '..'), writeRoot);
const SAMPLE = join(import.meta.dirname, '..', 'Sample XERs', 'cairo festival city.xer');

const out = (r: { out: unknown; isError: boolean }) => toolResult(r.out, r.isError).structuredContent as any;
const agent = async (name: string, args: Record<string, unknown>) => { const r = await callTool(name, args); return { err: r.isError, d: out(r) }; };
const engine = async (name: string, args: Record<string, unknown>) => { const r = await callEngineTool(name, args); return { err: r.isError, d: out(r) }; };
/** An answer without what differs between two runs of the same work (where its result files went, the unsaved flag, the notes). */
const core = (d: any) => { const { exported: _e, notes: _n, unsaved_changes: _u, ...rest } = d ?? {}; return JSON.parse(JSON.stringify(rest, (k, v) => (/_note$|^file$|^path$|^saved$|written_at/.test(k) ? undefined : v))); };
const open = async () => (await agent('open_file', { path: SAMPLE })).d.handle as string;

const AGENT_TOOLS = ['open_file', 'new_project', 'server_status', 'job_status', 'cancel_job', 'edit', 'activity_table', 'read_table', 'schedule', 'import_file',
  'level_resources', 'monte_carlo', 'check_schedule', 'float_paths', 'open_model', 'list_elements', 'quantities', 'simulate_4d',
  'render_4d', 'lob_view', 'project_summary', 'get_activity', 'undo', 'redo', 'save', 'compare', 'evaluate', 'close', 'usage', 'report',
  'optimize_schedule'];   // (the HRM reasoner, the agent's again: owner 2026-11-30, item 29.6)

test('the agent is given 31 tools, one a job; the removed and merged names are gone from its list and its calls', async () => {
  const names = toolsList().map((t) => t.name);
  assert.deepEqual([...names].sort(), [...AGENT_TOOLS].sort());
  for (const gone of ['dcma_14', 'decm', 'lint', 'validate', 'review', 'schedule_health', 'compute_schedule', 'list_open', 'find_activities', 'critical_path', 'trace_logic',
    'list_tables', 'list_projects', 'list_wbs', 'list_dictionaries', 'progress_curves', 'earned_value', 'resource_histogram', 'resource_summary', 'evaluate_batch',
    'change_tracking', 'baseline_variance', 'update_progress', 'import_excel', 'lob_import', 'import_4d', 'transfer_progress', 'export_excel', 'export_pdf', 'lob_export',
    'export_4d', 'export_glb', 'list_reports', 'run_report', 'create_report', 'relink_model', 'element_info', 'link_by_rules', 'link_status', 'compare_4d', 'set_4d_keys', 'lob_create',
    'lob_takt', 'lob_forecast', 'tia', 'windows_analysis', 'planning_horizon', 'schedule_index', 'crash_schedule', 'synchro_cloud',
    // (item 64 C: edit's operations now, sent alone)
    'lob_edit', 'link_elements', 'set_element_status']) {
    const r = await agent(gone, {});
    assert.equal(r.d.error?.code, 'unknown_tool', gone);
  }
  // the desktop's panels still run the ones they show (C: removed for the agent, kept in the app)
  const h = await open();
  for (const panel of ['tia', 'windows_analysis', 'crash_schedule', 'review']) assert.notEqual((await engine(panel, { handle: h })).d.error?.code, 'unknown_tool', panel);
  // removed everywhere: no implementation left
  for (const gone of ['compute_schedule', 'schedule_health', 'synchro_cloud', 'schedule_index', 'planning_horizon', 'list_open']) assert.equal((await engine(gone, { handle: h })).d.error?.code, 'unknown_tool', gone);
});

test('the result-files paragraph is said once, in the instructions; no agent-visible description names a tool the agent does not have', () => {
  const list = toolsList();
  assert.match(instructions(), /Result files: an analysis writes its whole result to files every time/);
  for (const t of list) assert.ok(!t.description.includes('The whole result is written to files every time'), t.name);
  const old = /(?<![\w./{-])(dcma_14|evaluate_batch|find_activities|critical_path|trace_logic|list_tables|list_projects|list_wbs|list_dictionaries|progress_curves|resource_histogram|resource_summary|change_tracking|baseline_variance|import_excel|lob_import|import_4d|transfer_progress|export_excel|export_pdf|lob_export|export_4d|list_reports|run_report|relink_model|element_info|link_status|compare_4d|lob_takt|lob_forecast|windows_analysis|crash_schedule|schedule_health|compute_schedule|schedule_index|planning_horizon|synchro_cloud|list_open)(?![\w-]|\.\w)/;
  for (const t of list) { const m = old.exec(t.description); assert.equal(m, null, `${t.name}: ${m && t.description.slice(Math.max(0, m.index - 80), m.index + 40)}`); }
  // no internal tags (a ledger item, an owner's date) in what the agent reads
  for (const t of list) assert.equal(/item \d+\.\d|owner,? 20\d\d/.test(t.description), false, t.name);
  for (const t of list) for (const [k, p] of Object.entries((t.inputSchema as { properties: Record<string, { description?: string }> }).properties)) { const m = old.exec(p.description ?? ''); assert.equal(m, null, `${t.name}.${k}`); }
});

test('check_schedule runs each standard as its implementation answers it; lint has no platform profile for the agent', async () => {
  const h = await open();
  for (const [standard, impl] of [['p6', 'check_schedule'], ['dcma14', 'dcma_14'], ['decm', 'decm'], ['lint', 'lint'], ['import', 'validate']] as const) {
    const a = await agent('check_schedule', { handle: h, ...(standard === 'p6' ? {} : { standard }) }), e = await engine(impl, { handle: h });
    assert.equal(a.err, false, `${standard}: ${JSON.stringify(a.d).slice(0, 300)}`);
    assert.deepEqual(core(a.d), core(e.d), standard);
  }
  const l = await agent('check_schedule', { handle: h, standard: 'lint', profile: 'platform' });
  assert.equal(l.d.error?.code, 'bad_input', 'the platform profile is not the agent\'s: refused in words, nothing run');
  assert.match(l.d.error.reason, /^check_schedule \{standard: lint\} does not take profile \(check_schedule \{standard: dcma14\} takes it\); it takes /);
  const bad = await agent('check_schedule', { handle: h, standard: 'nope' });
  assert.equal(bad.d.error.code, 'bad_input');
  assert.match(bad.d.error.reason ?? bad.d.error.message, /check_schedule.*standard.*p6, dcma14, decm, lint, import/);
  const dc = await agent('check_schedule', { handle: h, standard: 'dcma14', profile: 'gao' });
  assert.equal(dc.d.profile, 'gao', 'dcma14 keeps its profiles');
});

test('activity_table with a filter is the table of what find_activities finds; critical: true is what critical_path gave', async () => {
  const h = await open();
  await agent('schedule', { handle: h });
  const f = await engine('find_activities', { handle: h, text: 'a', status: 'not_started', sort: 'finish' });
  const t = await agent('activity_table', { handle: h, text: 'a', status: 'not_started', sort: 'finish', names: true });
  assert.equal(t.d.total, f.d.total_matches);
  assert.deepEqual(t.d.rows.map((r: unknown[]) => r[0]), f.d.activities.map((x: { id: string }) => x.id));
  const cp = await engine('critical_path', { handle: h });
  const c = await agent('activity_table', { handle: h, critical: true });
  assert.deepEqual([...c.d.rows.map((r: unknown[]) => r[0])].sort(), [...cp.d.activities.map((x: { id: string }) => x.id)].sort());
  assert.equal(c.d.longest_path_flags_present, cp.d.longest_path_flags_present);
  // names: the name and the WBS path, as find_activities gave them
  const nm = await agent('activity_table', { handle: h, text: 'a', status: 'not_started', sort: 'finish', names: true });
  assert.deepEqual(nm.d.columns.slice(0, 3), ['id', 'name', 'wbs']);
  assert.deepEqual(nm.d.rows.map((r: unknown[]) => [r[1], r[2]]), f.d.activities.map((x: { name: string; wbs: string }) => [x.name, x.wbs]));
  assert.ok(!nm.d.columns.includes('source_uid'), 'source_uid only for a file read from Microsoft Project');
  const all = await agent('activity_table', { handle: h });
  assert.equal(all.d.rows.length, all.d.total);
  const page = await agent('activity_table', { handle: h, status: 'not_started', limit: 3 });
  assert.equal(page.d.rows.length, 3);
  assert.equal(page.d.next_offset, 3);
});

test('read_table without table lists the tables; project_summary and get_activity add the parts asked for', async () => {
  const h = await open();
  assert.deepEqual((await agent('read_table', { handle: h })).d, (await engine('list_tables', { handle: h })).d);
  const s = await agent('project_summary', { handle: h, all_projects: true, wbs: { depth: 2 }, dictionaries: true });
  assert.deepEqual(core(s.d.all_projects), core((await engine('list_projects', { handle: h })).d));
  assert.deepEqual(core(s.d.wbs), core((await engine('list_wbs', { handle: h, depth: 2 })).d));
  assert.deepEqual(core(s.d.dictionaries), core((await engine('list_dictionaries', { handle: h })).d));
  // the overview keeps its own projects (the open project's dates): every project in the file is all_projects, never over it
  assert.deepEqual(core(s.d.projects), core((await engine('project_summary', { handle: h })).d.projects));
  // a section's own arguments are in the schema, and one it does not have is said, with what it takes
  const schema = toolsList().find((t) => t.name === 'get_activity')!.inputSchema as { properties: Record<string, { properties?: Record<string, unknown> }> };
  assert.ok(schema.properties.trace.properties?.predecessors && !schema.properties.trace.properties?.handle);
  const odd = await agent('project_summary', { handle: h, wbs: { deep: 3 } });
  assert.equal(odd.err, true);
  assert.match(odd.d.error.reason, /^project_summary \{wbs\} does not take wbs\.deep; it takes .*depth.* Nothing was run\.$/);
  // a section refused refuses the call, its argument named (never an error inside an answer that is not one)
  const bad = await agent('project_summary', { handle: h, dictionaries: { only: ['calendars'] } });
  assert.equal(bad.err, true, JSON.stringify(bad.d).slice(0, 300));
  assert.match(JSON.stringify(bad.d.error), /dictionaries: /);
  const id = (await agent('activity_table', { handle: h, limit: 1 })).d.rows[0][0];
  const g = await agent('get_activity', { handle: h, activity_id: id, trace: { predecessors: 2, successors: 2 } });
  assert.deepEqual(core(g.d.trace), core((await engine('trace_logic', { handle: h, activity_id: id, predecessors: 2, successors: 2 })).d));
  assert.equal(core(g.d).activity?.id ?? g.d.id ?? id, id);
});

test('usage, evaluate, compare, report and server_status route to the implementations', async () => {
  const h = await open();
  await agent('schedule', { handle: h });
  for (const [args, impl] of [[{}, 'progress_curves'], [{ period: 'none' }, 'earned_value'], [{ of: 'resources' }, 'resource_histogram'], [{ of: 'resources', period: 'none' }, 'resource_summary']] as const) {
    const a = await agent('usage', { handle: h, ...args }), e = await engine(impl, { handle: h });
    assert.deepEqual(core(a.d), core(e.d), impl);
  }
  const id = (await agent('activity_table', { handle: h, status: 'not_started', limit: 1 })).d.rows[0][0];
  const ov = [{ op: 'update_activity', id, duration_days: 40 }];
  assert.deepEqual(core((await agent('evaluate', { handle: h, overrides: ov })).d), core((await engine('evaluate', { handle: h, overrides: ov })).d));
  const sc = [{ name: 'longer', overrides: ov }];
  assert.deepEqual(core((await agent('evaluate', { handle: h, scenarios: sc })).d), core((await engine('evaluate_batch', { handle: h, scenarios: sc })).d));
  assert.deepEqual(core((await agent('report', { handle: h })).d), core((await engine('list_reports', { handle: h })).d));
  // export (a caller such as the platform names the folder of every call of an analysis tool) applies to the calls that write result files:
  // usage {of: resources, period: none} writes none and says nothing of it; check_schedule {standard: import} writes its findings there
  const rs = await agent('usage', { handle: h, of: 'resources', period: 'none', export: 'mine/a' });
  assert.equal(rs.d.exported, undefined);
  assert.ok(!(rs.d.notes ?? []).some((n: string) => /export/.test(n)), JSON.stringify(rs.d.notes));
  const imp = await agent('check_schedule', { handle: h, standard: 'import', export: 'mine/b' });
  assert.match(imp.d.exported.folder, /mine[\\/]b$/);
  assert.ok(imp.d.exported.files.some((f: { path: string }) => /validate-findings\.csv$/.test(f.path)));
  // overwrite (the platform sets it on every save) applies to the project-file save; a spreadsheet replaces its file and says nothing of it
  const xl = await agent('save', { handle: h, format: 'xlsx', path: join(writeRoot, 'ow.xlsx'), overwrite: true });
  assert.equal(xl.err, false, JSON.stringify(xl.d).slice(0, 300));
  assert.ok(!(xl.d.notes ?? []).some((n: string) => /overwrite|format|was not used/.test(n)), JSON.stringify(xl.d.notes));
  const pdf = await agent('save', { handle: h, format: 'pdf', path: join(writeRoot, 'ow.pdf') });
  assert.ok(!(pdf.d.notes ?? []).some((n: string) => /was not used/.test(n)), `format picks the part, never a note: ${JSON.stringify(pdf.d.notes)}`);
  const st = await agent('server_status', {});
  assert.ok(st.d.open.find((o: { handle: string }) => o.handle === h).projects.length >= 1, 'server_status names each handle\'s projects, as list_open did');
});

test('edit and lob_edit run an operation that is its own implementation alone, and refuse it mixed with others', async () => {
  const h = await open();
  const mixed = await agent('edit', { handle: h, operations: [{ op: 'set_4d_keys', from: 'activity_id' }, { op: 'add_calendar', name: 'X' }] });
  assert.equal(mixed.d.error.code, 'bad_input');
  assert.match(mixed.d.error.reason, /set_4d_keys is an operation of its own: send it alone/);
  const keys = await agent('edit', { handle: h, operations: [{ op: 'set_4d_keys', from: 'activity_id' }] });
  assert.equal(keys.err, false, JSON.stringify(keys.d).slice(0, 300));
  // a report definition is a change to the project: the edit operation create_report; report itself only reads (listed, run), so Plan mode and review workers keep it
  const made = await agent('edit', { handle: h, operations: [{ op: 'create_report', name: 'Mine', subject: 'activities', columns: ['task_code', 'finish'], group_by: 'none' }] });
  assert.equal(made.err, false, JSON.stringify(made.d).slice(0, 300));
  assert.ok((await agent('report', { handle: h })).d.reports.some((e: { name: string }) => e.name === 'Mine'));
  // an argument of another part is said, with the part that takes it (report without action lists, as its default)
  const listed = await agent('report', { handle: h, report: 'Mine' });
  assert.ok(listed.d.error?.reason.startsWith('report {action: list} does not take report (report {action: run} takes it); it takes '), JSON.stringify(listed.d));
  assert.equal(toolsList().find((t) => t.name === 'report')!.annotations.readOnlyHint, true);
  // (point 144) opening a file to read it changes no file: open_file is a reader, as every engine's open
  assert.equal(toolsList().find((t) => t.name === 'open_file')!.annotations.readOnlyHint, true);
  assert.equal((await agent('report', { handle: h, action: 'create', name: 'X' })).d.error.code, 'bad_input');
  const unknownArg = await agent('usage', { handle: h, colour: 'red' });
  assert.match(unknownArg.d.error.reason, /does not take colour; it takes /, 'an argument the tool does not have is refused in words');
  // (item 64 C) the LOB plan's changes, the 4D links and the site status are edit's operations: alone, never mixed; a field the operation's
  // implementation does not take is refused, named
  const lobMixed = await agent('edit', { handle: h, operations: [{ op: 'lob_edit', operations: [{ op: 'set_takt', takt_days: 5 }] }, { op: 'add_calendar', name: 'Y' }] });
  assert.match(lobMixed.d.error.reason, /lob_edit is an operation of its own: send it alone/);
  const lobOdd = await agent('edit', { handle: h, operations: [{ op: 'link_elements', links: [], colour: 'red' }] });
  assert.match(lobOdd.d.error.reason, /^edit \{op: link_elements\} does not take colour; it takes /, JSON.stringify(lobOdd.d));
  // (review of item 64) what the operation's implementation is set to is not the agent's to change: refused with the way that gives it
  const dry = await agent('edit', { handle: h, operations: [{ op: 'link_by_rules', rules: [], dry_run: true }] });
  assert.match(dry.d.error.reason, /does not take dry_run \(this operation links; what the rules would link, without linking, is list_elements \{rules\}\)/, JSON.stringify(dry.d));
  const apply = await agent('edit', { handle: h, operations: [{ op: 'lob_apply_takt', apply: false }] });
  assert.match(apply.d.error.reason, /does not take apply \(this operation applies the takt; the check alone is lob_view \{takt: true\}\)/, JSON.stringify(apply.d));
  // anything on edit but its operations is refused when an operation of its own is sent (it was dropped without a word)
  const top = await agent('edit', { handle: h, colour: 'red', operations: [{ op: 'link_elements', links: [] }] });
  assert.match(top.d.error.reason, /^edit \{op: link_elements\} does not take colour/, JSON.stringify(top.d));
  // list_elements only reads (its rules are the dry run), and reads one thing per call: two were answered as one, the other dropped
  assert.equal(toolsList().find((t) => t.name === 'list_elements')!.annotations.readOnlyHint, true);
  const two = await agent('list_elements', { handle: h, guids: ['g'], links: true });
  assert.match(two.d.error.reason, /^list_elements reads one thing per call: guids .*, links: true .* or rules/, JSON.stringify(two.d));
  const two2 = await agent('lob_view', { handle: h, takt: true, forecast: {} });
  assert.match(two2.d.error.reason, /^lob_view reads one thing per call: takt: true .* or forecast/, JSON.stringify(two2.d));
  const fc = await agent('lob_view', { handle: h, forecast: { window: 10 } });
  assert.match(fc.d.error.reason, /^lob_view \{forecast\} does not take forecast\.window; it takes window_days\./, JSON.stringify(fc.d));
});

test('each argument a description names is one the tool takes (compare tracking: periods; read_table: table optional; usage: each default)', () => {
  const t = (n: string) => toolsList().find((x) => x.name === n)!;
  const cmp = t('compare');
  assert.match(cmp.description, /periods: latest/);
  assert.doesNotMatch(cmp.description, /\bmode: latest\b/);
  assert.ok(((cmp.inputSchema as { properties: Record<string, unknown> }).properties).periods);
  assert.ok(!(((t('read_table').inputSchema as { required?: string[] }).required) ?? []).includes('table'));
  assert.match(JSON.stringify((t('usage').inputSchema as { properties: Record<string, unknown> }).properties.period), /month of activities, week of resources/);
});

test('the blind review of item 29.4: switches and values checked, save by format and extension, notes per part, lob_view read-only, owner_key kept, no "did you mean"', async () => {
  const h = await open();
  const t = (n: string) => toolsList().find((x) => x.name === n)!;
  // a switch is true or false; a value in any case is the value the tool names
  const sw = await agent('schedule', { handle: h, update_progress: 'true', data_date: '2010-08-01' });
  assert.equal(sw.err, true); assert.match(sw.d.error.message, /update_progress must be true or false/);
  assert.equal((await agent('lob_view', { handle: h, takt: 'yes' })).err, true);
  assert.equal((await agent('open_model', { handle: h, relink: 1, path: 'x.ifc' })).err, true);
  const up = await agent('check_schedule', { handle: h, standard: 'DCMA14' });
  assert.equal(up.err, false, JSON.stringify(up.d).slice(0, 200));
  // save: format in any case or by the path's extension; never one format under another's extension
  const dir = mkdtempSync(join(writeRoot, 'save-'));
  const pdf = await agent('save', { handle: h, format: 'PDF', path: join(dir, 'a.pdf') });
  assert.equal(pdf.err, false, JSON.stringify(pdf.d).slice(0, 300));
  const byExt = await agent('save', { handle: h, path: join(dir, 'b.xlsx') });
  assert.equal(byExt.err, false, JSON.stringify(byExt.d).slice(0, 300));
  const wrong = await agent('save', { handle: h, format: 'pdf', path: join(dir, 'c.xer') });
  assert.equal(wrong.err, true); assert.match(wrong.d.error.message, /format pdf is written to a \.pdf file, and path .* ends \.xer/);
  assert.deepEqual(t('save').inputSchema.properties && Object.keys(t('save').inputSchema.properties as object).includes('owner_key'), true);
  assert.match(JSON.stringify((t('save').inputSchema as { properties: Record<string, unknown> }).properties.format), /"enum":\["xer","p6xml","mspdi","mpx","xlsx","pdf","tactplan","4d","glb"\]/);
  // the note names the part that ran and the part that takes the argument
  const u = await agent('usage', { handle: h, cost: true });
  assert.match(u.d.error.reason, /^usage \(of activities, per period: .*\) does not take cost \(usage \(of resources, per period: .*\) takes it\); it takes .*\bperiod\b/, JSON.stringify(u.d));
  // lob_view reads only (its takt check's apply is lob_edit's)
  assert.equal(t('lob_view').annotations.readOnlyHint, true);
  // a removed tool is simply unknown
  const gone = await agent('evaluate_batch', { handle: h });
  assert.equal(gone.err, true); assert.equal(gone.d.error.next_step, 'tools/list shows the tools.'); assert.equal(gone.d.error.closest, undefined);
});

test('get_activity {project, trace} traces the activity of that project (a file with two projects of the same Activity IDs)', async () => {
  const h = await open();
  const first = (await agent('project_summary', { handle: h })).d.projects[0].id as string;
  const c = await agent('edit', { handle: h, operations: [{ op: 'copy_project', from: first, id: 'TWIN' }] });
  assert.equal(c.err, false, JSON.stringify(c.d).slice(0, 300));
  const r = await agent('edit', { handle: h, operations: [{ op: 'update_activity', project: 'TWIN', id: 'A2390', name: 'CHANGED IN TWIN' }] });
  assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 300));
  const g = await agent('get_activity', { handle: h, project: 'TWIN', activity_id: 'A1010', trace: { predecessors: 1 } });
  assert.match(JSON.stringify(g.d.trace), /CHANGED IN TWIN/);
  const other = await agent('get_activity', { handle: h, project: first, activity_id: 'A1010', trace: { predecessors: 1 } });
  assert.doesNotMatch(JSON.stringify(other.d.trace), /CHANGED IN TWIN/);
});

test('optimize_schedule for the agent (item 29.6): an apply-only writer, no field_data, the removed objective refused in words, changes and ops cut to 25 with totals and the file', { skip: !reasonerModelPath() && 'models/reasoner.onnx is not present' }, async () => {
  const t = toolsList().find((x) => x.name === 'optimize_schedule')! as unknown as { inputSchema: { properties: Record<string, unknown> }; _meta?: Record<string, unknown> };
  assert.deepEqual(t._meta?.['whiq/writes_when'], ['apply']);
  assert.ok(!('field_data' in t.inputSchema.properties) && ['samples', 'seed', 'activities', 'apply'].every((k) => k in t.inputSchema.properties), JSON.stringify(Object.keys(t.inputSchema.properties)));
  // a chain of 30 activities under a crew limit their crashed modes still fit: every crash shortens the finish, so the best proposal crashes all 30
  const np = (await agent('new_project', { currency: 'USD', id: 'OPT30', start: '2026-06-01' })).d;
  const h = np.handle, owner_key = np.owner_key;
  const ids = Array.from({ length: 30 }, (_, i) => `T${i + 1}`);
  const ops: unknown[] = [{ op: 'add_resource', id: 'crew', name: 'Crew', max_units_per_hour: 2 }];
  for (const id of ids) ops.push({ op: 'add_activity', id, name: id, duration_days: 4 }, { op: 'assign_resource', activity: id, resource: 'crew', units_per_day: 8 });
  ids.slice(1).forEach((id, i) => ops.push({ op: 'add_relationship', pred: ids[i], succ: id }));
  assert.equal((await agent('edit', { handle: h, owner_key, operations: ops })).err, false);
  await agent('schedule', { handle: h, owner_key });
  const refused = await agent('optimize_schedule', { handle: h, seed: 1, samples: 3, activities: ids.map((id) => ({ id, crash_days: 2, crash_cost: 10 })), field_data: true, objective: 'min_crash_cost', target_days: 5 });
  assert.match(refused.d.error?.reason ?? '', /^optimize_schedule does not take field_data, objective, target_days; it takes .*\bsamples\b.* Nothing was run\.$/, JSON.stringify(refused.d).slice(0, 400));
  const r = await agent('optimize_schedule', { handle: h, seed: 1, samples: 3, activities: ids.map((id) => ({ id, crash_days: 2, crash_cost: 10 })) });
  assert.equal(r.err, false, JSON.stringify(r.d).slice(0, 400));
  assert.equal(r.d.field_data, undefined);
  for (const k of ['changes', 'ops']) {
    assert.equal(r.d[k].length, 25, k);
    assert.equal(r.d[`${k}_total`], 30, k);
    // the note names the file that holds every one, and the file does
    const file = /in (\S+\.(?:csv|json))/.exec(r.d[`${k}_note`])?.[1];
    assert.ok(file, `${k}_note: ${r.d[`${k}_note`]}`);
    if (file!.endsWith('.json')) assert.equal(JSON.parse(readFileSync(file!, 'utf8'))[k].length, 30, k);
    else assert.equal(readFileSync(file!, 'utf8').trim().split('\n').length, 31, k);
  }
  // a list of 25 or fewer is whole, with no total (the list rule)
  const few = await agent('optimize_schedule', { handle: h, seed: 1, samples: 3, activities: ids.slice(0, 3).map((id) => ({ id, crash_days: 2, crash_cost: 10 })) });
  assert.ok(few.d.changes.length > 0 && few.d.changes.length <= 3 && !('changes_total' in few.d) && !('ops_total' in few.d), JSON.stringify(few.d).slice(0, 400));
});
