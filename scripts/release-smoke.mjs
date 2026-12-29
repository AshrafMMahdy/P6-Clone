// Release smoke for the MCP bundle, run on the EXTRACTED release archive (whiq-release.yml) or on dist-cli/:
//   node scripts/release-smoke.mjs <folder with schedulecraft-mcp.cjs>
// Every analysis tool is called on a small resourced project; the schedule reasoner must load from the folder's
// models/ and ort/ (server_status reasoner.loaded) and optimize_schedule (the HRM reasoner) must answer. Exit code 1 on any failure.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const folder = resolve(process.argv[2] ?? 'dist-cli');
// a small IFC4 model (buildingSMART, CC BY 4.0) for the 4D tools: next to this script's repository
const ifcFixture = resolve(process.argv[3] ?? join(import.meta.dirname, '..', 'tests', 'fixtures', '4d', 'construction-scheduling-task.ifc'));
const dir = mkdtempSync(join(tmpdir(), 'p6smoke-'));
const child = spawn(process.execPath, [join(folder, 'schedulecraft-mcp.cjs')], { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] });
child.on('exit', (code) => { console.error(`the MCP server exited (code ${code}) before the smoke finished`); process.exit(1); });
let buf = '', id = 0;
const waiting = new Map();
child.stdout.on('data', (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) { if (!l.trim()) continue; const m = JSON.parse(l); waiting.get(m.id)?.(m); } });
const rpc = (method, params) => new Promise((res) => { const i = ++id; waiting.set(i, res); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
const timer = setTimeout(() => { console.error('smoke timed out'); process.exit(1); }, 600000);
const failures = [];
const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const out = r.result?.structuredContent ?? (r.result?.content?.[0]?.text ? JSON.parse(r.result.content[0].text) : undefined);
  if (r.error || r.result?.isError) failures.push(`${name}: ${JSON.stringify(r.error ?? out).slice(0, 300)}`);
  // a call still working after the soft timeout goes on as a job (a slow runner, a video): its result is the job's
  if (out?.job_id && out.status === 'running' && name !== 'job_status' && name !== 'cancel_job') {
    for (const t0 = Date.now(); Date.now() - t0 < 10 * 60_000;) {
      const j = await call('job_status', { job_id: out.job_id, wait_seconds: 20 });
      if (j.status === 'done') return j.result ?? {};
      if (j.status !== 'running') { failures.push(`${name} (as a job): ${JSON.stringify(j).slice(0, 300)}`); return {}; }
    }
    failures.push(`${name}: still running after 10 minutes`);
  }
  return out ?? {};
};

const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'whiq-release-smoke', version: '1' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const tools = (await rpc('tools/list', {})).result?.tools ?? [];
const names = tools.map((t) => t.name);
// the agent's 31 tools (item 29.4; optimize_schedule again since 29.6; item 64: the LOB plan's changes, the 4D links and site status are edit's
// operations): one tool per job, its parts chosen by its arguments
const FOURD = ['open_model', 'list_elements', 'quantities', 'simulate_4d', 'render_4d'];
const LOB = ['lob_view'];
const ANALYSIS = ['check_schedule', 'float_paths', 'usage', 'evaluate', 'compare', 'monte_carlo', 'level_resources', 'optimize_schedule'];
for (const need of ['open_file', 'read_table', 'new_project', 'edit', 'schedule', 'import_file', 'save', 'report', 'server_status', 'project_summary', 'activity_table', 'get_activity', ...ANALYSIS, ...FOURD, ...LOB]) if (!names.includes(need)) failures.push(`missing tool ${need}`);
const GONE = ['dcma_14', 'lint', 'list_tables', 'export_pdf', 'evaluate_batch', 'crash_schedule', 'windows_analysis', 'tia', 'lob_create', 'synchro_cloud', 'lob_edit', 'link_elements', 'set_element_status'];
for (const g of GONE) if (names.includes(g)) failures.push(`${g} is still a tool of its own`);
if (!JSON.stringify(tools.find((t) => t.name === 'compare')?._meta?.['whiq/files']?.read ?? []).includes('updates[].path')) failures.push('compare has no _meta["whiq/files"] for its updates');

let status = await call('server_status', {});
// (the model is loaded in a worker thread in the background: the first answer may say checking)
for (let k = 0; k < 150 && status.reasoner?.checking; k++) { await new Promise((r) => setTimeout(r, 200)); status = await call('server_status', {}); }
if (!status.reasoner?.loaded) failures.push(`the reasoner did not load: ${JSON.stringify(status.reasoner)}`);

const np = await call('new_project', { id: 'SMOKE', name: 'Release smoke', start: '2026-03-02', currency: 'EUR' });
const { handle, owner_key } = np;
const ops = [{ op: 'add_resource', id: 'crew', name: 'Crew', max_units_per_hour: 1 }];
for (const [a, d] of [['A', 5], ['B', 4], ['C', 3], ['D', 6]]) ops.push({ op: 'add_activity', id: a, name: a, duration_days: d }, { op: 'assign_resource', activity: a, resource: 'crew', units_per_day: 8 });
ops.push({ op: 'add_activity', id: 'F', name: 'Finish', type: 'finish_milestone' }, { op: 'add_relationship', pred: 'A', succ: 'B' }, { op: 'add_relationship', pred: 'B', succ: 'F' }, { op: 'add_relationship', pred: 'C', succ: 'D' }, { op: 'add_relationship', pred: 'D', succ: 'F' });
await call('edit', { handle, owner_key, operations: ops });
await call('schedule', { handle, owner_key, log: true });
await call('edit', { handle, owner_key, operations: [{ op: 'save_baseline', name: 'Plan', assign_as: 'project' }] });

await call('check_schedule', { handle });
await call('check_schedule', { handle, standard: 'dcma14' });
await call('check_schedule', { handle, standard: 'lint' });
await call('float_paths', { handle, count: 3 });
await call('usage', { handle });
await call('usage', { handle, of: 'resources' });
await call('evaluate', { handle, scenarios: [{ name: 'D shorter', overrides: [{ op: 'update_activity', id: 'D', duration_days: 3 }] }] });
// (crash_schedule, windows_analysis and tia are the desktop app's panels, not tools of this server: item 29.4)
// the HRM reasoner on a project that has not started (item 29.6)
const opt = await call('optimize_schedule', { handle, seed: 1, samples: 20 });
if (!opt.reasoner_finish) failures.push(`optimize_schedule: ${JSON.stringify(opt).slice(0, 200)}`);
await call('compare', { handle, baseline: 'project' });

// 4D: the IFC engine (ifc/ beside the bundle: web-ifc and the geometry worker in its own process)
for (const f of ['geomWorker.mjs', 'meshClosed.mjs', 'heartbeat.mjs', 'nwdWorker.mjs', 'indexWorker.mjs', 'read4dWorker.mjs', 'geomChunk.mjs', 'geomTiles.mjs', 'web-ifc/web-ifc-node.wasm', 'rvtWorker.mjs', 'rvt/rvt.js', 'rvt/rvt_bg.wasm', 'rvt/LICENSE']) if (!existsSync(join(folder, 'ifc', f))) failures.push(`the archive has no ifc/${f}`);
// Revit: the reader's WebAssembly loads in its own process (a file that is not Revit is refused in words, exit 3)
{ const r = spawnSync(process.execPath, [join(folder, 'ifc', 'rvtWorker.mjs'), join(folder, 'ifc', 'rvtWorker.mjs'), join(tmpdir(), 'p6-smoke-rvt.ifc'), join(tmpdir(), 'p6-smoke-rvt.json')], { encoding: 'utf8' }); if (r.status !== 3 || !/magic bytes/.test(r.stderr)) failures.push(`ifc/rvtWorker.mjs did not load rvt-rs: ${r.status} ${r.stderr.slice(0, 200)}`); }
if (!existsSync(ifcFixture)) failures.push(`no IFC fixture at ${ifcFixture}`);
else {
  const m4 = await call('new_project', { id: 'S4D', start: '2026-03-02', currency: 'EUR' });
  const ops4 = ['Slab #1', 'Wall #1', 'Wall #2', 'Wall #3', 'Wall #4'].map((n) => ({ op: 'add_activity', id: n.replace(/\W/g, ''), name: n, duration_days: 2 }));
  await call('edit', { handle: m4.handle, owner_key: m4.owner_key, operations: ops4 });
  await call('schedule', { handle: m4.handle, owner_key: m4.owner_key });
  const om = await call('open_model', { handle: m4.handle, owner_key: m4.owner_key, path: ifcFixture });
  if (om.geometry !== 'ok') failures.push(`open_model geometry: ${JSON.stringify(om).slice(0, 200)}`);
  // Navisworks (ScheduleCraft's own reader, in the bundle), opened without a schedule
  const nwFixture = resolve('tests/fixtures/navisworks/hello.nwc');
  if (existsSync(nwFixture)) {
    const nw = await call('open_model', { path: nwFixture });
    if (nw?.source?.format !== 'Navisworks' || nw.elements !== 4 || !nw.handle) failures.push(`open_model .nwc: ${JSON.stringify(nw).slice(0, 200)}`);
    // read as it is by ifc/nwdWorker.mjs in its own process (which reports its peak memory), with no IFC in between
    if (!(nw?.source?.peak_memory_mb > 0)) failures.push(`open_model .nwc was not read by ifc/nwdWorker.mjs: ${JSON.stringify(nw?.source).slice(0, 200)}`);
    // every 4D export of a Navisworks model carries the IFC4 it was made into (N-37-1), never the .nwc's own bytes
    const NH = { handle: nw.handle, owner_key: nw.owner_key };
    await call('edit', { ...NH, operations: [{ op: 'add_activity', id: 'W1', name: 'Walls', duration_days: 5 }] });
    const walls = (await call('list_elements', { handle: nw.handle })).elements ?? [];
    await call('edit', { ...NH, operations: [{ op: 'link_elements', links: [{ activity: 'W1', guids: walls.map((e) => e.guid) }] }] });
    for (const target of ['navisworks', 'synchro', 'ifc4d', 'csv']) {
      const x = await call('save', { handle: nw.handle, format: '4d', target, path: join(dir, `nwc-4d-${target}`) });
      const ifc = (x.written ?? []).find((f) => /\.ifc$/i.test(f));
      if (!x.written?.length || (target !== 'csv' && (!ifc || !/^ISO-10303-21;/.test(readFileSync(ifc, 'latin1').slice(0, 40))))) failures.push(`save {format: 4d} ${target} of an .nwc: ${JSON.stringify(x).slice(0, 200)}`);
    }
    await call('close', { ...NH, discard: true });
  }
  const H = { handle: m4.handle, owner_key: m4.owner_key };
  const els = await call('list_elements', { handle: m4.handle });
  if (els.total !== 5) failures.push(`list_elements: ${JSON.stringify(els).slice(0, 200)}`);
  const g0 = els.elements?.[0]?.guid;
  const info = await call('list_elements', { handle: m4.handle, guids: [g0] });
  if (!info.elements?.length) failures.push(`list_elements {guids}: ${JSON.stringify(info).slice(0, 200)}`);
  const imp4 = await call('import_file', { ...H, kind: '4d', path: ifcFixture });
  if (imp4.added !== 5) failures.push(`import_file {kind: 4d} (IFC4 4D): ${JSON.stringify(imp4).slice(0, 200)}`);
  const le = await call('edit', { ...H, operations: [{ op: 'link_elements', links: [{ activity: 'Slab1', guids: [g0], role: 'temporary' }] }] });
  if (le.added == null) failures.push(`edit {op: link_elements}: ${JSON.stringify(le).slice(0, 200)}`);
  const rules = await call('list_elements', { handle: m4.handle, rules: [{ type: 'scope', activity: 'Wall1', class: 'IfcWall' }] });
  if (!rules.rules?.length && !rules.preview?.length) failures.push(`list_elements {rules}: ${JSON.stringify(rules).slice(0, 200)}`);
  await call('list_elements', { handle: m4.handle, links: true });
  await call('quantities', { handle: m4.handle, group_by: 'activity' });
  const keys = await call('edit', { ...H, operations: [{ op: 'set_4d_keys', from: 'activity_id' }] });
  if (!keys.set) failures.push(`edit {op: set_4d_keys}: ${JSON.stringify(keys).slice(0, 200)}`);
  const st4 = await call('edit', { ...H, operations: [{ op: 'set_element_status', guids: [g0], status: 'installed', date: '2026-03-03' }] });
  if (st4.recorded !== 1) failures.push(`edit {op: set_element_status}: ${JSON.stringify(st4).slice(0, 200)}`);
  // every export, and ScheduleCraft's own packages read back
  const ex = {};
  for (const target of ['navisworks', 'synchro', 'ifc4d', 'csv']) {
    ex[target] = await call('save', { handle: m4.handle, format: '4d', target, path: join(dir, `4d-${target}`) });
    if (!ex[target].written?.length) failures.push(`save {format: 4d} ${target}: ${JSON.stringify(ex[target]).slice(0, 200)}`);
  }
  if (ex.ifc4d.tasks !== 5) failures.push(`save {format: 4d} ifc4d tasks: ${JSON.stringify(ex.ifc4d).slice(0, 200)}`);
  const sets = ex.navisworks.written?.find((f) => f.endsWith('-sets.xml')), tl = ex.navisworks.written?.find((f) => f.endsWith('timeliner.csv'));
  const is = await call('import_file', { ...H, kind: '4d', path: sets, link: false });
  if (is.source !== 'search_sets' || is.sets?.length !== 5) failures.push(`import_file {kind: 4d} (search sets): ${JSON.stringify(is).slice(0, 200)}`);
  const it = await call('import_file', { ...H, kind: '4d', path: tl, link: false });
  if (it.source !== 'timeliner_csv' || it.matched_activities !== 5) failures.push(`import_file {kind: 4d} (TimeLiner CSV): ${JSON.stringify(it).slice(0, 200)}`);
  const i4 = await call('import_file', { ...H, kind: '4d', path: ex.ifc4d.written?.[0], link: false });
  if (i4.source !== 'ifc4d') failures.push(`import_file {kind: 4d} (ScheduleCraft's IFC4 4D): ${JSON.stringify(i4).slice(0, 200)}`);
  const sim4 = await call('simulate_4d', { handle: m4.handle });
  if (!sim4.frames?.length) failures.push(`simulate_4d: ${JSON.stringify(sim4).slice(0, 200)}`);
  const cmp4 = await call('simulate_4d', { handle: m4.handle, against: 'planned' });
  if (!cmp4.totals) failures.push(`simulate_4d {against}: ${JSON.stringify(cmp4).slice(0, 200)}`);
  const view4 = await call('render_4d', { handle: m4.handle, kind: 'viewer', path: join(dir, '4d-viewer') });
  // the page (its viewer script inside it) and its model folder beside it: the manifest and the tiles (docs/4d-tiles-contract.md)
  const page4 = view4.written?.[0] ?? '', html4 = page4 && existsSync(page4) ? readFileSync(page4, 'utf8') : '';
  if (!/-4D\.html$/.test(page4) || !/WHIQ_4D viewer/.test(html4) || /<script src=/.test(html4)
    || !view4.written.some((f) => /model-[0-9a-f]{16}[\\/]manifest\.json$/.test(f)) || !view4.written.some((f) => /model-[0-9a-f]{16}[\\/]tile-\d{5}\.glb$/.test(f))) failures.push(`render_4d viewer: ${JSON.stringify(view4).slice(0, 200)}`);
  // video where the runner has a Chromium (SCHEDULECRAFT_CHROMIUM); MP4 through ffmpeg where it has one (SCHEDULECRAFT_FFMPEG,
  // with SCHEDULECRAFT_RECORD_WEBM=1 so the page records WebM as Chromium for Testing does)
  const vid = await call('render_4d', { handle: m4.handle, kind: 'video', step: 30, width: 320, height: 180, path: join(dir, '4d-video') });
  if (process.env.SCHEDULECRAFT_CHROMIUM) {
    // (the whole answer: on 2026-11-14 the Windows runner failed the MP4 step once and passed on a re-run, and the first 300 characters did not hold the reason)
    if (vid.rendered !== true || !vid.frames) failures.push(`render_4d video: ${JSON.stringify(vid)}`);
    if (process.env.SCHEDULECRAFT_FFMPEG && vid.mime !== 'video/mp4') failures.push(`render_4d video as MP4 through ffmpeg: ${JSON.stringify(vid)}`);
  } else if (vid.rendered !== false || !vid.client_render) failures.push(`render_4d video without Chromium: ${JSON.stringify(vid).slice(0, 200)}`);
  const rel4 = await call('open_model', { handle: m4.handle, relink: true, path: ifcFixture, dry_run: true });
  if (rel4.lost !== 0) failures.push(`open_model {relink}: ${JSON.stringify(rel4).slice(0, 200)}`);
}
// LOB: a plan of 2 parts x 3 floors beside the CPM project, edited, on a takt, forecast, to Tactplan and back
{
  const L = { handle, owner_key };
  const c = await call('edit', { ...L, operations: [{ op: 'lob_create', id: 'SLOB', start: '2026-03-02', locations: { levels: ['Part', 'Floor'], grid: [2, 3] }, tasks: [{ code: 'CS', name: 'Concrete', consumption: 9, quantity: 60, crew_size: 18 }, { code: 'PW', name: 'Plaster', consumption: 0.5, quantity: 1000, crew_size: 10 }], links: [{ pred: 'CS', succ: 'PW', location_lag: 1 }] }] });
  if (c.activities?.added !== 12) failures.push(`edit {op: lob_create}: ${JSON.stringify(c).slice(0, 200)}`);
  const e = await call('edit', { ...L, project: 'SLOB', operations: [{ op: 'lob_edit', operations: [{ op: 'split', task: 'PW', at: 'P2F1' }, { op: 'set_crew', task: 'PW', segment: 2, crew_size: 20 }, { op: 'set_takt', takt_days: 5 }] }] });
  if (!e.changes?.some((x) => x.field === 'crew_size')) failures.push(`edit {op: lob_edit}: ${JSON.stringify(e).slice(0, 200)}`);
  const v = await call('lob_view', { handle, project: 'SLOB', svg: join(dir, 'lob.svg') });
  if (v.tasks?.length !== 2 || !existsSync(join(dir, 'lob.svg'))) failures.push(`lob_view: ${JSON.stringify(v).slice(0, 200)}`);
  const k = await call('lob_view', { handle, project: 'SLOB', takt: true });
  if (typeof k.fits !== 'boolean') failures.push(`lob_view {takt}: ${JSON.stringify(k).slice(0, 200)}`);
  const f = await call('lob_view', { handle, project: 'SLOB', forecast: {} });
  if (!f.forecast) failures.push(`lob_view {forecast}: ${JSON.stringify(f).slice(0, 200)}`);
  const slob = JSON.stringify((await call('lob_view', { handle, project: 'SLOB' })).tasks?.map((t) => [t.code, t.start, t.finish]));
  const x = await call('save', { handle, project: 'SLOB', format: 'tactplan', path: join(dir, 'tactplan') });
  if (x.written?.length !== 4) failures.push(`save {format: tactplan}: ${JSON.stringify(x).slice(0, 200)}`);
  const i = await call('import_file', { ...L, kind: 'lob', path: join(dir, 'tactplan'), id: 'SLOB2' });
  if (i.tasks !== 2) failures.push(`import_file {kind: lob} (Tactplan): ${JSON.stringify(i).slice(0, 200)}`);
  const again = JSON.stringify((await call('lob_view', { handle, project: 'SLOB' })).tasks?.map((t) => [t.code, t.start, t.finish]));
  if (again !== slob) failures.push(`lob_import moved the first plan: ${slob} -> ${again}`);
}
// .mpp without Microsoft Project and .pp without Asta: MPXJ and the Java runtime for this machine in mpxj/ beside the bundle
{
  const jre = join(folder, 'mpxj', 'jre', `${process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  for (const f of [join(folder, 'mpxj', 'lib', 'mpxj-16.10.0.jar'), join(folder, 'mpxj', 'lib', 'sqlite-jdbc-3.51.2.0.jar'), join(folder, 'mpxj', 'README.txt'), join(folder, 'mpxj', 'LICENSE-LGPL-2.1.txt'), jre]) if (!existsSync(f)) failures.push(`the archive has no ${f.slice(folder.length + 1)}`);
  const mpp = resolve(process.argv[4] ?? join(import.meta.dirname, '..', 'Sample MPPs', 'Schedule 1 Gemma 1B Instruct.mpp'));
  if (!existsSync(mpp)) failures.push(`no .mpp fixture at ${mpp}`);
  else {
    const m = await call('open_file', { path: mpp });
    const t = m.handle ? await call('read_table', { handle: m.handle, table: 'TASK', limit: 1 }) : {};
    if (m.format !== 'mpp' || !(t.total > 0)) failures.push(`open_file .mpp: ${JSON.stringify(m).slice(0, 200)}`);
    if (m.handle) await call('close', { handle: m.handle, owner_key: m.owner_key, discard: true });
  }
  // item 61: an Asta Powerproject .pp (a SQLite database: the sqlite-jdbc jar, and its native library for this machine)
  const pp = join(import.meta.dirname, '..', 'tests', 'fixtures', 'asta', 'synthetic.pp');
  if (!existsSync(pp)) failures.push(`no .pp fixture at ${pp}`);
  else {
    const a = await call('open_file', { path: pp });
    const t = a.handle ? await call('read_table', { handle: a.handle, table: 'TASK', limit: 1 }) : {};
    if (a.format !== 'pp' || !(t.total > 0)) failures.push(`open_file .pp: ${JSON.stringify(a).slice(0, 200)}`);
    if (a.handle) await call('close', { handle: a.handle, owner_key: a.owner_key, discard: true });
  }
}
await call('save', { handle, owner_key, path: 'smoke.xer' });
if (!existsSync(join(dir, 'smoke.xer'))) failures.push('save wrote no smoke.xer');

clearTimeout(timer);
child.removeAllListeners('exit'); child.kill();
if (failures.length) { console.error(`smoke FAILED on node ${process.version} (${process.platform}):\n- ${failures.join('\n- ')}`); process.exit(1); }
console.log(`ok: ${init.result?.serverInfo?.name} ${init.result?.serverInfo?.version}, ${names.length} tools, ${ANALYSIS.length} analysis tools and ${FOURD.length} 4D tools and ${LOB.length} LOB tools answered (video: ${process.env.SCHEDULECRAFT_CHROMIUM ? (process.env.SCHEDULECRAFT_FFMPEG ? 'MP4 through ffmpeg' : 'rendered') : 'client render request'}), reasoner loaded (${status.reasoner.runtime}), saved smoke.xer on node ${process.version} (${process.platform})`);
