// render_4d drawn by Bob on this server (renderer: "bob"; owner decision D2, 2027-01-02): no browser, no graphics card, no open tab,
// so it runs unattended. The pictures follow the viewer's own rules (viewer4d/rules.ts: states, colours, growth, comparison) and its
// camera; Bob draws them fast (the diagram look). Only the date and legend overlays are drawn here (ffmpeg's text and boxes); the
// activity list, Gantt strip and S-curve are the viewer's (the browser route).
//
// How: every element's look is worked out for every frame and pane; elements that look the same through the whole render are one
// group, one node of one GLB (core/bim/tileGeom.ts); a Bob script per pane loads each group by name and gives it its look of the
// frame (Bob runs the script once per frame, `frame` set). The script is ScheduleCraft's own (no name in it comes from a person), so
// Bob needs no fence here. Bob is the one the platform ships with SceneCraft: SCHEDULECRAFT_BOB names it.
//
// Kept frames: Bob's frames go to the render's parts folder (<path>/<name>.parts/p<pane>/f_NNNNNN.png, beside its render.json) as
// they are drawn, so a render that fails or is cancelled part-way is continued with resume: only the frames missing are drawn. The
// overlays and the panes side by side are put on at the end (ffmpeg), when every frame is there; the parts go after.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Rules, iso, legendOf, toMin, type Growth, type Look, type Timeline } from '../../viewer4d/rules.ts';
import { GLB_MAX_BYTES, GlbTooLarge, groupMeshes, tileCentroids, writeGlb, type TileManifest } from './tileGeom.ts';
import { findUnicodeFontPath } from '../../renderer/print/system-font.ts';
import { RenderFailed, stuckRender } from './headless.ts';
import { treeCpuMs, unitWatch } from './liveness.ts';
import { moveInto } from './renderParts.ts';

const fromEnv = (k: string): string | null => { const v = process.env[k]; return v && existsSync(v) ? v : null; };
/** The Bob binary this server may draw with (the platform sets it to SceneCraft's), or null. */
export const bobPath = (): string | null => fromEnv('SCHEDULECRAFT_BOB');
// AGREED LIMIT (owner, 2026-11-30, item 29.7 — ScheduleCraft's levelled runs; applied to Bob's renders by the owner 2027-01-02): the CPU
// count less one, at least one — the threads a Bob render uses — why: the server and the other calls need a processor left (the hosted
// server has 2 vCPU) — necessary.
export const bobThreads = (): number => Math.max(1, availableParallelism() - 1);
// AGREED LIMIT (owner, 2027-01-02, the SceneCraft plan 1.5: Bob's own hard limits said up front and met in words): 10,000 pictures — the
// most one Bob run draws ("frames must be 1 to 10000") — why: Bob's own limit; a longer render is drawn in several runs, so it never
// limits a render — necessary.
export const BOB_MAX_FRAMES = 10000;
let versionOf: { path: string; v: string } | null = null;
/** Bob's version ("bob 2.0"), part of a kept render's fingerprint: a Bob changed between a render and its resume would mix two looks. */
export function bobVersion(): string {
  const b = bobPath();
  if (!b) return 'none';
  if (versionOf?.path !== b) { const r = spawnSync(b, ['version'], { encoding: 'utf8', windowsHide: true }); versionOf = { path: b, v: (r.stdout || '').split('\n')[0].trim() || `unknown (${r.error?.message ?? `exit ${r.status}`})` }; }
  return versionOf.v;
}
// AGREED LIMIT (owner, 2027-01-02, the SceneCraft plan 1.5: Bob's own hard limits said up front in the tool description and refused in
// words): 8192 x 4096 pixels in all and at least 8 each way — one picture (each pane) Bob draws, refused before drawing — why: Bob refuses a
// larger picture ("size is at most 8192x4096 pixels in all") and raises a side under 8 without a word — necessary because they are Bob's own.
export const BOB_MAX_PIXELS = 8192 * 4096, BOB_MIN_SIDE = 8;

export interface Bob4dPane { source: string; compare: boolean; label: string }
export interface Bob4dInput {
  tilesDir: string; manifest: TileManifest; timeline: Timeline;
  panes: Bob4dPane[]; against: string; growth: Growth; lateMeans?: 'start' | 'finish'; view: string;
  overlays: string[]; title?: string;
  /** the frames' dates, minutes */
  dates: number[]; width: number; height: number;
  kind: 'video' | 'images'; fps: number; format: 'mp4' | 'webm';
  /** the render's parts folder (its render.json is the caller's) */
  parts: string;
  ffmpeg: string | null;
  /** progress; it throws when the call is cancelled (the render then stops, its frames kept) */
  tick: (done: number, total: number, what: string) => Promise<void>;
  /** the memory a step needs, counted against the server's budget before it is taken (it refuses in words when it does not fit):
   *  answers the release */
  reserve: (bytes: number, what: string) => () => void;
}

const VIEWS: Record<string, [number, number]> = { iso: [0.8, 1.05], top: [0.8, 0.12], front: [Math.PI / 2, Math.PI / 2], side: [0, Math.PI / 2], orbit: [0.8, 1.05] };
const hex = (c: number) => `0x${c.toString(16).padStart(6, '0')}`;
const rgb = (c: number) => `(${(((c >> 16) & 255) / 255).toFixed(4)}, ${(((c >> 8) & 255) / 255).toFixed(4)}, ${((c & 255) / 255).toFixed(4)})`;

/** A kept frame of pane p. */
export const frameFile = (parts: string, p: number, f: number) => join(parts, `p${p}`, `f_${String(f).padStart(6, '0')}.png`);
/** The frames kept in a parts folder: 1 where every pane has it. */
export function framesKept(parts: string, panes: number, frames: number): Uint8Array {
  const have = new Uint8Array(frames).fill(1);
  for (let p = 0; p < panes; p++) {
    const mine = new Uint8Array(frames);
    let names: string[] = []; try { names = readdirSync(join(parts, `p${p}`)); } catch { /* none yet */ }
    for (const n of names) { const m = /^f_(\d{6})\.png$/.exec(n); if (m && Number(m[1]) < frames) mine[Number(m[1])] = 1; }
    for (let f = 0; f < frames; f++) have[f] &= mine[f];
  }
  return have;
}

// the programs this module runs, ended when the server leaves (its shutdown exits the process)
const live = new Set<ChildProcess>();
process.on('exit', () => { for (const c of live) try { c.kill('SIGKILL'); } catch { /* gone */ } });

/**
 * Runs a program to its end; each output line goes to `line`. Alive while it prints frames or uses the processor (liveness.ts, the
 * one rule that ends a stopped child); `tick` is asked at every frame and every window of that rule, so a cancelled call ends it.
 */
function run(cmd: string, args: string[], cwd: string, o: { what: string; tried: string; next: string; frames?: number; tick: () => Promise<void>; line?: (l: string) => void; missing: 'bob_unavailable' | 'ffmpeg_unavailable' }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    live.add(child);
    let err = '', out = '', pending = '', ended: Error | null = null;
    const end = (e: Error) => { if (!ended) { ended = e; child.kill('SIGKILL'); } };
    const ask = () => o.tick().catch(end);
    const watch = unitWatch({ step: o.what, cpu: async () => { await ask(); return child.pid ? treeCpuMs(child.pid) : null; }, onStuck: (i) => end(stuckRender(i, { what: o.what, tried: o.tried, next: o.next })) });
    let beats = 0;
    const onLine = (l: string) => { o.line?.(l); if (/^frame \d+\/\d+/.test(l) || /^frame=\s*\d+/.test(l)) { watch.beat(++beats, o.frames); void ask(); } };
    child.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; pending += d; let i; while ((i = pending.indexOf('\n')) >= 0) { onLine(pending.slice(0, i).trim()); pending = pending.slice(i + 1); } });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
    child.on('error', (e) => { watch.stop(); live.delete(child); reject(new RenderFailed(`${o.what} could not be started: ${e.message}`, o.missing)); });
    child.on('close', (code) => {
      watch.stop(); live.delete(child);
      if (ended) return reject(ended);
      if (code === 0) return resolve();
      const words = (err || out).split('\n').map((l) => l.trim()).filter((l) => l && !/^frame \d+\/\d+/.test(l)).join('\n');
      reject(new RenderFailed(`${o.what} stopped (exit ${code}): ${words || 'no message'}`, /No space left on device|ENOSPC/i.test(words) ? 'disk_full' : undefined));
    });
  });
}

/** The groups: elements that look the same in every frame of every pane (hidden throughout: none). Each picture's looks are worked
 *  out in turn, with a tick between (the server answers other calls meanwhile; a cancel stops it). */
async function groupLooks(rules: Rules, i: Bob4dInput, looks: Look[]): Promise<{ groupOf: Int32Array; seq: Uint16Array[]; reps: number[]; release: () => void }> {
  const n = i.manifest.elements, F = i.dates.length, P = i.panes.length;
  const lookIdx = new Map<string, number>(); looks.push([0, 0]);
  const idxOf = (lk: Look) => { if (lk[1] === 0) return 0; const k = `${lk[0]}:${lk[1]}`; let x = lookIdx.get(k); if (x == null) { x = looks.length; looks.push(lk); lookIdx.set(k, x); } return x; };
  // each element's looks through the render, hashed (two 32-bit hashes: elements whose sequences differ share both by a 1 in 2^64 chance)
  const h1 = new Uint32Array(n).fill(2166136261), h2 = new Uint32Array(n).fill(0x9e3779b9), seen = new Uint8Array(n);
  for (let p = 0; p < P; p++) for (let f = 0; f < F; f++) {
    const pane = i.panes[p];
    await i.tick(p * F + f, P * F, `working out each element\u2019s look: picture ${p * F + f + 1} of ${P * F}`);
    rules.paint(pane.source, pane.compare, i.against, i.dates[f], n, (o, lk) => {
      const x = idxOf(lk);
      if (x) seen[o] = 1;
      h1[o] = Math.imul(h1[o] ^ (x + 1), 16777619) >>> 0;
      h2[o] = (Math.imul(h2[o] + x + 0x632be5ab, 0x85ebca6b) ^ (h2[o] >>> 13)) >>> 0;
    });
  }
  const order = Array.from({ length: n }, (_, o) => o).filter((o) => seen[o]).sort((a, b) => h1[a] - h1[b] || h2[a] - h2[b]);
  const groupOf = new Int32Array(n).fill(-1), reps: number[] = [];
  for (let k = 0; k < order.length; k++) { const o = order[k], prev = order[k - 1]; if (!k || h1[o] !== h1[prev] || h2[o] !== h2[prev]) reps.push(o); groupOf[o] = reps.length - 1; }
  // each group's sequence, from its first element (pane by pane, frame by frame: P runs of F), 2 bytes a picture, counted first
  const release = i.reserve(reps.length * P * F * 2, `the looks of ${reps.length} groups of elements in ${P * F} pictures`);
  try {
    const seq = reps.map(() => new Uint16Array(P * F));
    for (let p = 0; p < P; p++) for (let f = 0; f < F; f++) {
      await i.tick(p * F + f, P * F, `each group\u2019s look: picture ${p * F + f + 1} of ${P * F}`);
      for (let k = 0; k < reps.length; k++) seq[k][p * F + f] = idxOf(rules.elementLook(reps[k], i.panes[p].source, i.panes[p].compare, i.against, i.dates[f])[0]);
    }
    return { groupOf, seq, reps, release };
  } catch (e) { release(); throw e; }
}

/** The camera of the viewer's view (viewer.ts fit / applyOrbit: the manifest's box, in metres), in Bob's axes (z up; a GLB's y up is Bob's z). */
function cameraOf(bbox: number[], view: string): { at: number[]; look: number[] } {
  const lo = bbox.slice(0, 3), hi = bbox.slice(3, 6);
  const r = (Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 30) * 1.25;
  const v = VIEWS[view];
  if (!v) throw new Error(`Unknown view "${view}" (render_4d refuses it before drawing).`);
  const [theta, phi] = v;
  const g = [r * Math.sin(phi) * Math.cos(theta), r * Math.cos(phi), r * Math.sin(phi) * Math.sin(theta)];
  return { at: [g[0], -g[2], g[1]], look: [0, 0, 0] };
}

interface Setup { work: string; looks: Look[]; seq: Uint16Array[]; drawn: number[]; groups: number; cam: { at: number[]; look: number[] }; ms: number; release: () => void }
/** The looks, the groups and the model as one GLB of groups, in a temporary folder. */
async function setUp(i: Bob4dInput): Promise<Setup> {
  const started = Date.now();
  const work = mkdtempSync(join(tmpdir(), 'p6c4d-bob-'));
  try {
    await i.tick(0, 1, 'working out each element\u2019s look in every frame');
    const rules = new Rules(i.timeline, { growth: i.growth, lateMeans: i.lateMeans });
    if (i.growth !== 'none') rules.rankGrowth(tileCentroids(i.tilesDir, i.manifest));
    const looks: Look[] = [];
    const { groupOf, seq, reps, release } = await groupLooks(rules, i, looks);
    try {
      const b = i.manifest.bbox, centre = [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
      await i.tick(0, 1, `writing the model as ${reps.length} groups of elements`);
      // the groups' geometry (every instance placed) is counted against the memory budget before it is made, and refused past what a GLB holds
      let meshRelease = () => {};
      try {
        const meshes = groupMeshes(i.tilesDir, i.manifest, groupOf, reps.map((_, g) => `g${g}`), centre, { before: (bytes) => { if (bytes > GLB_MAX_BYTES) throw new GlbTooLarge(bytes); meshRelease = i.reserve(bytes, `the model's geometry as ${reps.length} groups`); } });
        writeGlb(join(work, 'm.glb'), meshes);
        return { work, looks, seq, drawn: meshes.map((m, g) => (m.idx.length ? g : -1)).filter((g) => g >= 0), groups: reps.length, cam: cameraOf(b, i.view), ms: Date.now() - started, release };
      } finally { meshRelease(); }
    } catch (e) { release(); throw e; }
  } catch (e) { rmSync(work, { recursive: true, force: true }); throw e; }
}

/** The Bob script over the pictures `at`, each a pane and a frame (Bob's frame k is at[k]): the panes share the camera and the model,
 *  so one run draws them all, a frame's panes one after the other. */
function script(i: Bob4dInput, s: Setup, at: [number, number][]): string {
  const F = i.dates.length, w = i.panes.length > 1 ? Math.floor(i.width / 2) : i.width;
  const fmt = (v: number[]) => `(${v.map((x) => x.toFixed(4)).join(', ')})`;
  return [
    // the viewer's look: its plain background (#eef1f5) and no ground (Bob's ground sits under the lowest part drawn, so it would move
    // as parts appear and go); no tone mapping, so the colours are the viewer's
    `render(size=(${w}, ${i.height}), frames=${at.length}, threads=${bobThreads()}, ground=false, tonemap=none)`,
    'world(color="#eef1f5")',
    `camera(${fmt(s.cam.at)}, ${fmt(s.cam.look)}, fov=50)`,
    `_C = [${s.looks.map(([c]) => rgb(c)).join(', ')}]`,
    `_A = [${s.looks.map(([, a]) => a).join(', ')}]`,
    `_S = [${s.drawn.map((g) => `[${at.map(([p, f]) => s.seq[g][p * F + f]).join(',')}]`).join(',\n ')}]`,
    'def _g(i, n) = [] if _A[_S[i][frame]] == 0 else [inst(load("m.glb", part=n) | mat("look4d", color=_C[_S[i][frame]], roughness=0.85, metallic=0, alpha=_A[_S[i][frame]]), at=(0, 0, 0), name=n)]',
    ...s.drawn.map((g, k) => `_g(${k}, "g${g}")`),
  ].join('\n') + '\n';
}

const bobWords = { tried: 'Bob drawing the frames on this server (fast drawing)', next: 'render again with resume (the frames drawn are kept), with a smaller width and height, or with renderer "browser"' };
const noBob = () => new RenderFailed(`No Bob on this server (SCHEDULECRAFT_BOB ${process.env.SCHEDULECRAFT_BOB ? `names no file: "${process.env.SCHEDULECRAFT_BOB}"` : 'is not set'}; the platform sets it to the one SceneCraft ships).`, 'bob_unavailable');

/** What a render costs here, measured: the set-up (the looks, the model's groups), then the first run's script as the render would
 *  have it (every picture's looks in it) drawn for two pictures, the two with the most elements drawn first: Bob's start and load from
 *  the first picture's time, each further picture from the second's. Nothing is kept. */
export async function estimateBob4d(i: Bob4dInput): Promise<{ seconds_per_frame: number; estimated_minutes: number; groups: number }> {
  const bob = bobPath();
  if (!bob) throw noBob();
  const s = await setUp(i);
  try {
    const F = i.dates.length, P = i.panes.length, total = F * P;
    const count = (p: number, f: number) => { let k = 0; for (const g of s.drawn) if (s.looks[s.seq[g][p * F + f]][1] > 0) k++; return k; };
    const all: [number, number][] = []; for (let f = 0; f < F; f++) for (let p = 0; p < P; p++) all.push([p, f]);
    const busiest = all.map((x) => ({ x, n: count(x[0], x[1]) })).sort((a, b) => b.n - a.n).map((y) => y.x);
    // (the first run's table: as many pictures as one run draws, the busiest two first)
    const at = [...busiest.slice(0, 2), ...all.filter((x) => !busiest.slice(0, 2).includes(x))].slice(0, Math.min(total, BOB_MAX_FRAMES));
    writeFileSync(join(s.work, 'probe.pipe'), script(i, s, at));
    const t0 = Date.now(), seen: number[] = [];
    const n = Math.min(2, at.length);
    await run(bob, ['eval', '--fast', '--render', 'probe.png', '--frames', String(n), 'probe.pipe'], s.work, { what: `Bob (${n} picture${n === 1 ? '' : 's'}, timed)`, ...bobWords, frames: n, missing: 'bob_unavailable', tick: () => i.tick(seen.length, n, 'drawing with Bob to time it'), line: (l) => { if (/^frame \d+\/\d+/.test(l)) seen.push(Date.now() - t0); } });
    const first = (seen[0] ?? Date.now() - t0) / 1000, each = seen.length > 1 ? (seen[1] - seen[0]) / 1000 : first;
    const runs = Math.ceil(total / BOB_MAX_FRAMES), start = Math.max(0, first - each);
    return { seconds_per_frame: Math.round(each * 100) / 100, estimated_minutes: Math.round(((s.ms / 1000 + runs * start + total * each) / 60) * 10) / 10, groups: s.groups };
  } finally { s.release(); rmSync(s.work, { recursive: true, force: true }); }
}

/** What this server lacks for a Bob render of this shape (Bob; ffmpeg for a video, two panes or the overlays; a font for the words), or null. */
export function bobProblem(kind: 'images' | 'video', panes: number, overlays: number): RenderFailed | null {
  if (!bobPath()) return noBob();
  if ((kind === 'video' || panes > 1 || overlays > 0) && !fromEnv('SCHEDULECRAFT_FFMPEG')) return new RenderFailed(`No ffmpeg on this server (SCHEDULECRAFT_FFMPEG is not set): ${kind === 'video' ? 'the video is made with it' : panes > 1 ? 'the two panes are put side by side with it' : 'the overlays are drawn with it'}.`, 'ffmpeg_unavailable');
  if ((panes > 1 || overlays > 0) && !findUnicodeFontPath(new Set())) return new RenderFailed('No font on this server to write the overlays and pane names with (ScheduleCraft\'s fonts/ folder, SCHEDULECRAFT_FONT or a system font).', 'font_unavailable');
  return null;
}

/**
 * The render: the frames missing from the parts folder drawn by Bob (each moved into it once whole), then, with every frame there,
 * the overlays and panes put on by ffmpeg into the video (written to `video`, a temporary name the caller moves into place) or the
 * pictures (each moved to image(n)).
 */
export async function renderBob4d(i: Bob4dInput, o: { video?: string; image?: (n: number) => string }): Promise<{ written: string[]; groups: number; /** pictures drawn by this call (a frame's panes one each) */ drawn: number; notes: string[] }> {
  const P = i.panes.length, F = i.dates.length;
  const lacks = bobProblem(i.kind, P, i.overlays.length);
  if (lacks) throw lacks;
  const bob = bobPath()!;
  const notes: string[] = [];
  const s = await setUp(i);
  try {
    // the pictures still missing (a frame's panes together, frame by frame: a render stopped part-way keeps whole frames)
    const total = F * P, at: [number, number][] = [];
    for (let p = 0; p < P; p++) mkdirSync(join(i.parts, `p${p}`), { recursive: true });
    for (let f = 0; f < F; f++) for (let p = 0; p < P; p++) if (!existsSync(frameFile(i.parts, p, f))) at.push([p, f]);
    let done = total - at.length;
    const keptAtStart = done;
    // in runs of at most BOB_MAX_FRAMES pictures (Bob's own limit on one run)
    for (let from = 0; from < at.length; from += BOB_MAX_FRAMES) {
      const run1 = at.slice(from, from + BOB_MAX_FRAMES);
      writeFileSync(join(s.work, 'frames.pipe'), script(i, s, run1));
      const runDir = join(i.parts, 'run');
      rmSync(runDir, { recursive: true, force: true }); mkdirSync(runDir, { recursive: true });
      // Bob's picture k is whole once picture k + 2 is announced, or Bob has ended well: it is moved into the parts then
      const bobName = (k: number) => join(runDir, run1.length === 1 ? 'f.png' : `f_${String(k).padStart(4, '0')}.png`);
      let moved = 0;
      const keepUpTo = (k: number) => { for (; moved < k && moved < run1.length; moved++) { const f = bobName(moved); if (existsSync(f)) moveInto(f, frameFile(i.parts, run1[moved][0], run1[moved][1])); } };
      try {
        await run(bob, ['eval', '--fast', '--render', join(runDir, 'f.png'), '--frames', String(run1.length), 'frames.pipe'], s.work, {
          what: `Bob (${run1.length} picture${run1.length === 1 ? '' : 's'}${P > 1 ? `, ${P} panes a frame` : ''})`, ...bobWords, frames: run1.length, missing: 'bob_unavailable',
          tick: () => i.tick(done, total, `${done} of ${total} pictures drawn`),
          line: (l) => { const m = /^frame (\d+)\/\d+/.exec(l); if (m) { keepUpTo(Number(m[1]) - 2); done++; } },
        });
        keepUpTo(run1.length);
      } finally { rmSync(runDir, { recursive: true, force: true }); }
      const still = run1.filter(([p, f]) => !existsSync(frameFile(i.parts, p, f)));
      if (still.length) throw new RenderFailed(`Bob ended without writing ${still.length} of the ${run1.length} pictures it was asked for.`);
    }
    // every frame is there: the overlays and panes, then the video or the pictures
    const k = Math.max(1, i.width / 1280), pad = Math.round(12 * k);
    // every text is drawn from a file, as it is (expansion none: no %{…} and no escaping to get wrong), in a font that has its characters
    // (the font is copied beside them, so its path needs no escaping either)
    const dd = toMin(i.timeline.dataDate);
    const dateLabel = (d: number) => `${iso(d)}${dd != null && Math.abs(d - dd) < 1440 ? '  (data date)' : ''}`;
    const texts = [...(P > 1 ? i.panes.map((pn) => pn.label) : []), ...(i.overlays.includes('date') ? [dateLabel(i.dates[0]), ...(i.title ? [i.title] : []), '  (data date)'] : []), ...(i.overlays.includes('legend') ? i.panes.flatMap((pn) => legendOf(pn.compare).map(([t]) => t)) : [])];
    if (texts.length) {
      const chars = new Set<number>(); for (const t of texts) for (const ch of t) chars.add(ch.codePointAt(0)!);
      const font = findUnicodeFontPath(chars)!;   // (bobProblem checked that there is one)
      writeFileSync(join(s.work, 'font.ttf'), readFileSync(font.path));
      if (!font.complete) notes.push('Some characters of the overlay text are in no font on this server and show as boxes: set SCHEDULECRAFT_FONT to a font that has them.');
    }
    let nText = 0;
    const text = (t: string, x: string, y: string, size: number, extra = '') => { const f = `t${nText++}.txt`; writeFileSync(join(s.work, f), t); return `drawtext=fontfile=font.ttf:textfile=${f}:expansion=none:x=${x}:y=${y}:fontsize=${Math.round(size * k)}:fontcolor=0x1f2a3a${extra}`; };
    const filters: string[] = [];
    if (P > 1) filters.push('[0:v][1:v]hstack=inputs=2', `drawbox=x=iw/2-1:y=0:w=2:h=ih:color=0x8a97ab:t=fill`, ...i.panes.map((pn, p) => text(pn.label, String(p * Math.floor(i.width / 2) + pad), String(pad), 13)));
    if (i.overlays.includes('date')) {
      // the date of each frame (sendcmd: a new text at each frame's time), "(data date)" within a day of it, as the viewer writes it.
      // Its own text, not a text file: an ffmpeg before 5 refuses to re-init a drawtext that has both ("Both text and text file
      // provided"), and a date and "(data date)" (digits, letters, hyphens, spaces, brackets) need no escaping.
      writeFileSync(join(s.work, 'dates.cmd'), i.dates.map((d, f) => `${(f / i.fps).toFixed(6)} drawtext@date reinit text='${dateLabel(d)}';`).join('\n') + '\n');
      const b = Math.round(8 * k);
      filters.push('sendcmd=f=dates.cmd', `drawtext@date=fontfile=font.ttf:text='${dateLabel(i.dates[0])}':expansion=none:x=w-tw-${pad + b}:y=${pad + b}:fontsize=${Math.round(18 * k)}:fontcolor=0x1f2a3a:box=1:boxcolor=white@0.88:boxborderw=${b}`);
      if (i.title) filters.push(text(i.title, `w-tw-${pad + b}`, String(pad + Math.round(40 * k)), 12, ':fontcolor=0x4a5568'));
    }
    if (i.overlays.includes('legend')) {
      // one legend, or one in each pane when their colours differ (a comparison beside the schedule it is compared with), as the viewer
      const own = i.panes.some((pn) => pn.compare !== i.panes[0].compare) ? i.panes.map((pn, p) => ({ pn, p })) : [{ pn: i.panes[0], p: 0 }];
      for (const { pn, p } of own) {
        const items = legendOf(pn.compare), x0 = (own.length > 1 ? p * Math.floor(i.width / 2) : 0) + pad, y0 = P > 1 ? Math.round(34 * k) : pad;
        const w = Math.round((Math.max(...items.map(([t]) => t.length)) * 6.8 + 34) * k), h = Math.round((items.length * 18 + 10) * k);
        filters.push(`drawbox=x=${x0}:y=${y0}:w=${w}:h=${h}:color=white@0.88:t=fill`, `drawbox=x=${x0}:y=${y0}:w=${w}:h=${h}:color=0xc4cfe0:t=1`);
        items.forEach(([t, c], n) => {
          filters.push(`drawbox=x=${x0 + Math.round(8 * k)}:y=${y0 + Math.round((8 + n * 18) * k)}:w=${Math.round(12 * k)}:h=${Math.round(12 * k)}:color=${hex(c)}:t=fill`);
          filters.push(text(t, String(x0 + Math.round(26 * k)), String(y0 + Math.round((6 + n * 18) * k)), 12));
        });
      }
    }
    const inputs = i.panes.flatMap((_, p) => ['-framerate', String(i.fps), '-start_number', '0', '-i', join(i.parts, `p${p}`, 'f_%06d.png')]);
    const ff = (what: string, args: string[]) => run(i.ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', ...inputs, ...args], s.work, { what, tried: 'ffmpeg putting the frames together', next: 'render again with resume (every frame is kept, nothing is drawn again)', frames: F, missing: 'ffmpeg_unavailable', tick: () => i.tick(total, total, what) });
    const drawn = total - keptAtStart; // (pictures: a frame's panes count one each)
    if (i.kind === 'video') {
      // (an H.264 or VP9 picture has even sides)
      await i.tick(total, total, 'making the video');
      // (the encode the platform's client route uses for the same video, renderFaults.ts encodeArgs: H.264, or VP9 at constant quality
      // 34; 4:2:0 either way, which every player decodes)
      await ff('ffmpeg (the video)', ['-filter_complex', [...filters, 'pad=ceil(iw/2)*2:ceil(ih/2)*2'].join(','), ...(i.format === 'webm' ? ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-b:v', '0', '-crf', '34', '-f', 'webm'] : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4']), '-r', String(i.fps), o.video!]);
      return { written: [o.video!], groups: s.groups, drawn, notes };
    }
    let src = (f: number) => frameFile(i.parts, 0, f);
    if (filters.length) {
      await i.tick(total, total, 'putting the overlays on the pictures');
      rmSync(join(i.parts, 'out'), { recursive: true, force: true }); mkdirSync(join(i.parts, 'out'), { recursive: true });
      await ff('ffmpeg (the pictures)', ['-filter_complex', filters.join(','), '-start_number', '0', join(i.parts, 'out', 'f_%06d.png')]);
      src = (f: number) => join(i.parts, 'out', `f_${String(f).padStart(6, '0')}.png`);
    }
    const missing = i.dates.map((_, f) => f).filter((f) => !existsSync(src(f)));
    if (missing.length) throw new RenderFailed(`ffmpeg wrote ${F - missing.length} of the ${F} pictures.`);
    const written = i.dates.map((_, f) => { const to = o.image!(f); moveInto(src(f), to); return to; });
    return { written, groups: s.groups, drawn, notes };
  } finally { s.release(); rmSync(s.work, { recursive: true, force: true }); }
}

/** A Bob render's kept parts: render.json says what it is. */
export interface BobManifest { format: 'p6c-4d-bob-render'; version: 1; kind: 'images' | 'video'; arguments: Record<string, unknown>; fingerprint: Record<string, unknown>; frames_total: number; panes: number }
export const BOB_MANIFEST = 'render.json';
/** The kept render at a resume path (a render.json or its folder): a Bob render's manifest, 'browser' (a render.json of the browser
 *  route), or null (nothing there). A file that is there but cannot be read now throws: it is never "nothing there". */
export function readBobManifest(file: string): { m: BobManifest; path: string } | 'browser' | null {
  let path = file, text: string;
  try { if (existsSync(file) && !/\.json$/i.test(file)) path = join(file, BOB_MANIFEST); text = readFileSync(path, 'utf8'); }
  catch (e) { const code = (e as NodeJS.ErrnoException).code; if (code === 'ENOENT' || code === 'ENOTDIR') return null; throw e; }
  let m: unknown; try { m = JSON.parse(text); } catch { return null; }
  const o = m as Omit<Partial<BobManifest>, 'format'> & { format?: string };
  if (o?.format === 'p6c-4d-render') return 'browser';
  if (o?.format !== 'p6c-4d-bob-render' || (o.kind !== 'images' && o.kind !== 'video') || !Number.isInteger(o.frames_total) || !Number.isInteger(o.panes) || typeof o.fingerprint !== 'object' || !o.fingerprint) return null;
  return { m: o as BobManifest, path };
}
