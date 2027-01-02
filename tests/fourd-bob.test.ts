// render_4d drawn by Bob (renderer: "bob", owner decision D2) and the model geometry export (save {format: glb}), on the Duplex sample.
// Needs Bob (SCHEDULECRAFT_BOB, or bin/bob-* of a SceneCraft checkout beside this repository) and ffmpeg (SCHEDULECRAFT_FFMPEG or
// /usr/bin/ffmpeg); without Bob the render tests are skipped, the GLB export still runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const FX = join(import.meta.dirname, 'fixtures', '4d');
const BOB = [process.env.SCHEDULECRAFT_BOB, join(import.meta.dirname, '..', '..', 'scenecraft-whiq', 'bin', 'bob-linux-x86_64')].find((p) => p && existsSync(p));
const FFMPEG = [process.env.SCHEDULECRAFT_FFMPEG, '/usr/bin/ffmpeg'].find((p) => p && existsSync(p));
if (BOB) process.env.SCHEDULECRAFT_BOB = BOB;
if (FFMPEG) process.env.SCHEDULECRAFT_FFMPEG = FFMPEG;
delete process.env.SCHEDULECRAFT_CHROMIUM; // the browser route is the client render here: these tests are about Bob's
const skip = !BOB || !FFMPEG ? 'no Bob or ffmpeg here' : false;

const call = async (name: string, args: Record<string, unknown>) => {
  const { callEngineTool: callTool, toolResult } = await import('../mcp/server.ts');
  const r = await callTool(name, args);
  let d = toolResult(r.out, r.isError).structuredContent as any, err = r.isError;
  while (!err && d?.job_id && d.status === 'running' && !args.async && !/^(job_status|cancel_job)$/.test(name)) {
    const j = toolResult((await callTool('job_status', { job_id: d.job_id, wait_seconds: 20 })).out, false).structuredContent as any;
    if (j.status === 'running') continue;
    if (j.status === 'done') d = j.result; else { err = true; d = j; }
  }
  return { err, d };
};

const ACTS = [['L1W', 'Level 1 walls', 'Level 1', 'IfcWall', 10], ['L2S', 'Level 2 slab', 'Level 2', 'IfcSlab', 6], ['L2W', 'Level 2 walls', 'Level 2', 'IfcWall', 10], ['ROOF', 'Roof', 'Roof', '', 8]] as const;
async function duplex() {
  const np = (await call('new_project', { currency: 'USD', id: 'D4', start: '2026-03-02' })).d;
  const h = np.handle, owner_key = np.owner_key;
  const ops: unknown[] = ACTS.map(([id, name, , , d]) => ({ op: 'add_activity', id, name, duration_days: d }));
  for (let i = 1; i < ACTS.length; i++) ops.push({ op: 'add_relationship', pred: ACTS[i - 1][0], succ: ACTS[i][0] });
  await call('edit', { handle: h, owner_key, operations: ops });
  await call('schedule', { handle: h, owner_key });
  await call('open_model', { handle: h, owner_key, path: join(FX, 'Duplex_A_20110907.ifc') });
  await call('link_by_rules', { handle: h, owner_key, rules: ACTS.map(([id, , storey, cls]) => ({ type: 'scope', activity: id, storey, ...(cls ? { class: cls } : {}) })) });
  return { h, owner_key };
}
const rgb = (png: string) => {
  const r = spawnSync(FFMPEG!, ['-v', 'error', '-i', png, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 });
  return new Uint8Array(r.stdout);
};
/** pixels of the "under construction" green (#2c9a4a, shaded): green well above red and blue */
const greens = (px: Uint8Array) => { let n = 0; for (let i = 0; i < px.length; i += 3) if (px[i + 1] > px[i] + 40 && px[i + 1] > px[i + 2] + 25) n++; return n; };

test('render_4d renderer bob: refusals in words, before anything is drawn', async () => {
  const { h } = await duplex();
  const dir = mkdtempSync(join(tmpdir(), 'bob4d-'));
  const refused = async (args: Record<string, unknown>, code: string, words: RegExp) => { const r = await call('render_4d', { handle: h, path: dir, ...args }); assert.equal(r.err, true, JSON.stringify(r.d)); assert.equal(r.d.error.code, code, JSON.stringify(r.d)); assert.match(`${r.d.error.message ?? r.d.error.reason} ${r.d.error.hint ?? r.d.error.next_step}`, words); };
  await refused({ kind: 'images', renderer: 'gpu' }, 'bad_input', /renderer "gpu" is not an accepted value.*browser, bob/);
  await refused({ kind: 'viewer', renderer: 'bob' }, 'bad_input', /for kind images and video/);
  await refused({ kind: 'images', estimate: true, overlays: ['date', 'clock'] }, 'bad_input', /overlays is a list of .*not "clock"/);
  await refused({ kind: 'video', renderer: 'bob', overlays: ['date', 'gantt_strip'] }, 'bad_input', /date and legend overlays only; gantt_strip is drawn by the browser route/);
  await refused({ kind: 'images', renderer: 'bob', boxes: true }, 'bad_input', /boxes is for the browser route/);
  await refused({ kind: 'images', renderer: 'bob', width: 9000, height: 5000 }, 'bad_input', /a picture of at most 8192 x 4096 pixels in all; 9000 x 5000 is more/);
  await refused({ kind: 'images', renderer: 'bob', layout: 'side_by_side', left: 'planned', width: 16000, height: 5000 }, 'bad_input', /8000 x 5000 \(each of the two panes\)/);
  await refused({ kind: 'images', renderer: 'bob', layout: 'side_by_side', left: 'planned', width: 14, height: 100 }, 'bad_input', /at least 8 pixels each way; 7 x 100 \(each of the two panes\) is less/);
  await refused({ kind: 'images', renderer: 'bob', from: 'soon' }, 'bad_input', /from "soon" is not a date/);
  await refused({ kind: 'video', to: 'later' }, 'bad_input', /to "later" is not a date/);
  await refused({ kind: 'images', renderer: 'bob', view: 'isometric' }, 'bad_input', /Unknown view "isometric".*iso \(the default\), top, front or side/s);
  // no Bob on the server: said before a parts folder is made
  const was = process.env.SCHEDULECRAFT_BOB; delete process.env.SCHEDULECRAFT_BOB;
  try { await refused({ kind: 'images', renderer: 'bob' }, 'bob_unavailable', /No Bob on this server.*renderer "browser"/s); } finally { if (was) process.env.SCHEDULECRAFT_BOB = was; }
  assert.deepEqual(readdirSync(dir), []);
});

test('render_4d estimate: each renderer, whether it draws here and its minutes; nothing rendered', { skip }, async () => {
  const { h } = await duplex();
  const dir = mkdtempSync(join(tmpdir(), 'bob4d-'));
  const r = await call('render_4d', { handle: h, kind: 'video', path: dir, estimate: true, step: 7 });
  assert.equal(r.err, false, JSON.stringify(r.d));
  assert.equal(r.d.rendered, false);
  assert.equal(r.d.routes.browser.available, true);
  assert.match(r.d.routes.browser.where, /client render/);
  assert.equal(r.d.routes.bob.available, true, JSON.stringify(r.d.routes.bob));
  assert.ok(r.d.routes.bob.seconds_per_frame > 0 && r.d.routes.bob.estimated_minutes >= 0);
  assert.equal(r.d.notes, undefined, 'estimate and renderer are arguments of the tool (no "has no argument" note)');
  assert.deepEqual(readdirSync(dir), []);
  // what the render would lack is said by the estimate too (no ffmpeg: a video cannot be made)
  const was = process.env.SCHEDULECRAFT_FFMPEG; process.env.SCHEDULECRAFT_FFMPEG = join(dir, 'no-ffmpeg');
  try {
    const e = await call('render_4d', { handle: h, kind: 'video', path: dir, estimate: true, step: 7 });
    assert.equal(e.d.routes.bob.available, false); assert.match(e.d.routes.bob.why, /No ffmpeg/);
  } finally { process.env.SCHEDULECRAFT_FFMPEG = was; }
});

test('render_4d renderer bob images: one picture a step, the viewer\u2019s states (green under construction only while an activity is under way)', { skip }, async () => {
  const { h } = await duplex();
  const dir = mkdtempSync(join(tmpdir(), 'bob4d-'));
  const r = await call('render_4d', { handle: h, kind: 'images', path: dir, renderer: 'bob', step: 7, from: '2026-03-02', to: '2026-05-04', overlays: [], width: 480, height: 270 });
  assert.equal(r.err, false, JSON.stringify(r.d));
  assert.equal(r.d.renderer.kind, 'bob'); assert.match(r.d.renderer.name, /^bob \d/);
  assert.deepEqual(r.d.drawn, { geometry: 'full', width: 480, height: 270 });
  // the dates, independently: 2026-03-02 to 2026-05-04 a week apart
  const want: string[] = []; for (let d = Date.parse('2026-03-02T00:00Z'); d <= Date.parse('2026-05-04T00:00Z'); d += 7 * 864e5) want.push(new Date(d).toISOString().slice(0, 10));
  assert.deepEqual(r.d.written.map((f: string) => /-(\d{4}-\d\d-\d\d)\.png$/.exec(f)![1]), want);
  assert.ok(r.d.written.every((f: string) => readFileSync(f).subarray(1, 4).toString() === 'PNG'));
  // green shows exactly on the dates some activity is under way (the schedule's own dates: simulate_4d counts)
  for (const [i, f] of r.d.written.entries()) {
    const sim = await call('simulate_4d', { handle: h, date: want[i] });
    const under = sim.d.frames[0].counts.in_progress;
    assert.equal(greens(rgb(f)) > 50, under > 0, `${want[i]}: ${under} elements under construction, ${greens(rgb(f))} green pixels`);
  }
  assert.equal(existsSync(join(dir, 'D4-4D.parts')), false, 'the parts go once the render is done');
});

test('render_4d renderer bob video: side by side against a baseline, the viewer\u2019s frame count, a whole MP4; continued with resume after a failure', { skip }, async () => {
  const { h, owner_key } = await duplex();
  // a baseline whose name holds what a text filter would take for syntax (%, a quote, a colon, a backslash, a comma)
  const BL = "Plan 50% 'A': C\\D, x";
  await call('edit', { handle: h, owner_key, operations: [{ op: 'save_baseline', name: BL, assign_as: 'project' }, { op: 'update_activity', id: 'L1W', duration_days: 16 }] });
  await call('schedule', { handle: h, owner_key });
  const dir = mkdtempSync(join(tmpdir(), 'bob4d-'));
  const args = { handle: h, kind: 'video', path: dir, renderer: 'bob', layout: 'side_by_side', left: BL, compare: true, step: 3, width: 641, height: 361 };
  const { testHooks } = await import('../mcp/fourd.ts');
  testHooks.failAtFrame = 9; // (pictures: two panes a frame)
  let first;
  try { first = await call('render_4d', args); } finally { testHooks.failAtFrame = null; }
  assert.equal(first.err, true, JSON.stringify(first.d));
  const e = first.d.error;
  assert.equal(e.code, 'render_failed', JSON.stringify(e));
  assert.ok(e.frames_done > 0 && e.frames_done < e.frames_total, JSON.stringify(e));
  assert.match(e.next_step ?? e.hint, /resume: ".*D4-4D\.parts[\\/]render\.json"/);
  // the browser route does not take Bob's kept render
  const wrong = await call('render_4d', { ...args, renderer: 'browser', resume: e.resume });
  assert.equal(wrong.d.error.code, 'resume_mismatch', JSON.stringify(wrong.d));
  assert.match(wrong.d.error.message, /drawn by Bob/);
  // another picture does not take it either
  const other = await call('render_4d', { ...args, step: 4, resume: e.resume });
  assert.equal(other.d.error.code, 'resume_mismatch');
  assert.match(other.d.error.message, /step/);
  const r = await call('render_4d', { ...args, resume: e.resume });
  assert.equal(r.err, false, JSON.stringify(r.d));
  assert.equal(r.d.resumed_frames, e.frames_done);
  assert.deepEqual(r.d.size, [640, 360]);
  assert.ok(r.d.notes.some((n: string) => /641 x 361 is drawn 640 x 360: two panes of one width; a video’s sides are even/.test(n)), JSON.stringify(r.d.notes));
  // both pane names are drawn (dark text in each pane's top-left corner), whatever characters the baseline's name holds
  const frame0 = join(dir, 'frame0.png');
  spawnSync(FFMPEG!, ['-v', 'error', '-y', '-i', r.d.written[0], '-frames:v', '1', frame0]);
  const px = rgb(frame0), dark = (x0: number) => { let n = 0; for (let y = 8; y < 30; y++) for (let x = x0 + 8; x < x0 + 300; x++) { const i = (y * 640 + x) * 3; if (px[i] < 90 && px[i + 1] < 90 && px[i + 2] < 110) n++; } return n; };
  assert.ok(dark(0) > 40 && dark(320) > 40, `label pixels: ${dark(0)}, ${dark(320)}`);
  // the frames, independently: the viewer's sweep from the project start to the schedule's finish, 3 days a frame
  // (the finish: the latest activity finish of the sources drawn, from the file's own rows: early and planned dates now, the baseline's were earlier)
  const t = (await call('read_table', { handle: h, table: 'TASK' })).d, col = (c: string) => t.columns.indexOf(c);
  const finish = t.rows.flatMap((r: string[]) => [r[col('early_end_date')], r[col('target_end_date')]]).filter(Boolean).sort().at(-1) as string;
  const a = Date.parse('2026-03-02T00:00Z') / 60000, b = Date.parse(`${finish.slice(0, 10)}T${finish.slice(11, 16) || '00:00'}:00Z`) / 60000;
  assert.equal(r.d.frames, Math.floor((b - a) / (3 * 1440) + 1e-6) + 1, `finish ${finish}`);
  const probe = spawnSync(FFMPEG!.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames,codec_name', '-of', 'json', r.d.written[0]], { encoding: 'utf8' });
  if (probe.status === 0) {
    const st = JSON.parse(probe.stdout).streams[0];
    assert.deepEqual([st.codec_name, st.width, st.height, Number(st.nb_read_frames)], ['h264', 640, 360, r.d.frames]);
  }
  assert.equal(existsSync(join(dir, 'D4-4D.parts')), false);
});

test('render_4d renderer bob, format webm: VP9 in 4:2:0 (every player decodes it)', { skip }, async () => {
  const { h } = await duplex();
  const dir = mkdtempSync(join(tmpdir(), 'bob4d-'));
  const r = await call('render_4d', { handle: h, kind: 'video', format: 'webm', path: dir, renderer: 'bob', step: 14, width: 320, height: 180, overlays: [] });
  assert.equal(r.err, false, JSON.stringify(r.d));
  const probe = spawnSync(FFMPEG!.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', r.d.written[0]], { encoding: 'utf8' });
  if (probe.status === 0) assert.equal(probe.stdout.trim(), 'vp9,yuv420p');
});

test('render_4d: a kept render of the browser route is not continued by Bob', { skip }, async () => {
  const { h } = await duplex();
  const dir = mkdtempSync(join(tmpdir(), 'bob4d-'));
  const parts = join(dir, 'D4-4D.parts');
  spawnSync('mkdir', ['-p', parts]);
  writeFileSync(join(parts, 'render.json'), JSON.stringify({ format: 'p6c-4d-render', version: 1, kind: 'images', fingerprint: {}, arguments: {}, frames_total: 3, segments: [], images: [] }));
  const r = await call('render_4d', { handle: h, kind: 'images', path: dir, renderer: 'bob', resume: join(parts, 'render.json') });
  assert.equal(r.d.error.code, 'resume_mismatch', JSON.stringify(r.d));
  assert.match(r.d.error.message, /drawn by the browser route/);
  assert.ok(existsSync(join(parts, 'render.json')), 'nothing removed');
});

test('save {format: glb}: the chosen elements, one node each named by its GlobalId, where they stand in the model', async () => {
  const { h } = await duplex();
  const dir = mkdtempSync(join(tmpdir(), 'glb-'));
  const walls = (await call('list_elements', { handle: h, storey: 'Level 1', class: 'IfcWall' })).d.elements.map((e: any) => e.guid).sort();
  assert.ok(walls.length > 3);
  const r = await call('export_glb', { handle: h, path: join(dir, 'walls.glb'), storey: 'Level 1', class: 'IfcWall' });
  assert.equal(r.err, false, JSON.stringify(r.d));
  const buf = readFileSync(join(dir, 'walls.glb'));
  assert.equal(buf.readUInt32LE(0), 0x46546c67);
  assert.equal(buf.readUInt32LE(8), buf.length);
  const json = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString());
  assert.deepEqual(json.nodes.map((n: any) => n.name).sort(), walls);
  assert.equal(r.d.elements, walls.length);
  // each wall where the model index says it stands (element_info's box, metres, the viewer's axes), read back from the file's own
  // bounds plus its node's translation
  const info = new Map<string, number[]>((await call('element_info', { handle: h, guids: walls })).d.elements.map((e: any) => [e.guid, e.bbox]));
  for (const n of json.nodes) {
    const acc = json.accessors[json.meshes[n.mesh].primitives[0].attributes.POSITION], t = n.translation as number[], box = info.get(n.name)!;
    for (let k = 0; k < 3; k++) { assert.ok(Math.abs(acc.min[k] + t[k] - box[k]) < 1e-3, `${n.name} min ${k}`); assert.ok(Math.abs(acc.max[k] + t[k] - box[k + 3]) < 1e-3, `${n.name} max ${k}`); }
  }
  // the agent's save routes a .glb path (or format glb) to it
  const { callTool } = await import('../mcp/server.ts');
  const { toolResult } = await import('../mcp/server.ts');
  const viaSave = toolResult((await callTool('save', { handle: h, path: join(dir, 'roof.glb'), storey: 'Roof' })).out, false).structuredContent as any;
  assert.ok(viaSave.elements > 0 && existsSync(join(dir, 'roof.glb')), JSON.stringify(viaSave));
  const xerAsGlb = toolResult((await callTool('save', { handle: h, format: 'glb', path: join(dir, 'a.xer') })).out, true).structuredContent as any;
  assert.match(xerAsGlb.error.message, /format glb is written to a \.glb file/);
  // by GlobalId, and the refusals
  const two = await call('export_glb', { handle: h, path: join(dir, 'two.glb'), guids: walls.slice(0, 2) });
  assert.equal(two.d.elements, 2);
  const bad = await call('export_glb', { handle: h, path: join(dir, 'x.glb'), guids: ['nope'] });
  assert.equal(bad.d.error.code, 'bad_input'); assert.match(bad.d.error.message, /not in the model: nope/);
  assert.equal((await call('export_glb', { handle: h, path: join(dir, 'x.obj') })).d.error.code, 'bad_input');
  assert.equal((await call('export_glb', { handle: h, path: join(dir, 'x.glb'), storey: 'Level 9' })).d.error.code, 'bad_input');
  assert.equal((await call('export_glb', { handle: h, path: join(dir, 'x.glb'), guids: walls.slice(0, 1), storey: 'Level 1' })).d.error.code, 'bad_input');
  // Bob reads it by name (SceneCraft's load(f, part=GlobalId))
  if (BOB) {
    writeFileSync(join(dir, 's.pipe'), `render(size=(64, 48), threads=1)\nload("walls.glb", part="${walls[0]}")\n`);
    const b = spawnSync(BOB, ['eval', '--json', '--fast', '--render', 's.png', 's.pipe'], { cwd: dir, encoding: 'utf8' });
    assert.equal(b.status, 0, b.stdout + b.stderr);
    assert.ok(existsSync(join(dir, 's.png')));
  }
});
