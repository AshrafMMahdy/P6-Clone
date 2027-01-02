// Rendering the 4D viewer without a screen: the Chromium named by SCHEDULECRAFT_CHROMIUM (the environment only: a tool
// argument never chooses a program to run), driven over the DevTools protocol on a pipe (--remote-debugging-pipe: no
// WebSocket, so Node 18/20 work too). WebGL runs in software (SwiftShader), slower than a GPU but the same frames.
// Without a Chromium the caller gets the viewer and renders it on a GPU instead (the platform's client render, or the
// desktop app). A WebM (browsers without an H.264 encoder) becomes an MP4 with the ffmpeg named by SCHEDULECRAFT_FFMPEG.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { stuckData, stuckMessage, treeCpuMs, unitWatch, type StuckData, type StuckInfo } from './liveness.ts';
import { childTail } from './jobWorker.ts';
import { machineMemBytes } from '../machine.ts';

/** A program from the environment, if it names an existing file. */
const fromEnv = (name: string): string | null => { const p = process.env[name]; return p && existsSync(p) ? p : null; };
export const chromiumPath = (): string | null => fromEnv('SCHEDULECRAFT_CHROMIUM');
export const ffmpegPath = (): string | null => fromEnv('SCHEDULECRAFT_FFMPEG');

/** The headless browser could not be started or talked to, or could not hold the model: a clean failure for the tool
 *  to report, never a crash. code: what stopped it (the page's own code, e.g. webgl_context_lost, when it said). */
export class RenderFailed extends Error {
  code?: string;
  /** set when the render was ended as frozen: the structured facts (step, how long, processor time, tried, alternatives) */
  stuck?: StuckData;
  constructor(message: string, code?: string, stuck?: StuckData) { super(message); if (code) this.code = code; if (stuck) this.stuck = stuck; }
}
/** A render ended as frozen: the words and the structured facts. */
export const stuckRender = (i: StuckInfo, o: { what: string; tried?: string; next: string }) => new RenderFailed(stuckMessage(i, o), 'render_stuck', stuckData(i, o));

/** The failures that are the graphics card's or WebGL's (the software renderer may draw what they could not):
 *  webgl_context_lost (the driver reset), gpu_out_of_memory (the card's own memory), gpu_process_crashed (Chromium's
 *  graphics process died) and webgl_unavailable (no WebGL context). Everything else (the machine's memory, the disk,
 *  a stuck browser, a missing tile) would fail in software too, or worse, and is reported, not retried. */
export const GPU_FAILURES = new Set(['webgl_context_lost', 'gpu_out_of_memory', 'gpu_process_crashed', 'webgl_unavailable']);
export const isGpuFailure = (e: unknown): e is RenderFailed => e instanceof RenderFailed && !!e.code && GPU_FAILURES.has(e.code);

/** What the render reports to its watch (inChromium): a unit of progress arrived (done of total frames or tiles). The first
 *  beat of a phase is the baseline; the first unit completed after it is the first measured gap. */
export interface Alive { beat(done: number, total?: number): void; step(name: string, o?: { expectMs?: number; total?: number }): void }

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.glb': 'model/gltf-binary', '.txt': 'text/plain; charset=utf-8', '.bin': 'application/octet-stream' };
/** The page's folder over HTTP on the loopback, under a random path (the page fetches its tiles relative to itself,
 *  as it does from the platform's files route; a file:// page cannot fetch). Only files inside the folder are served. */
function serveFolder(dir: string): Promise<{ server: Server; base: string }> {
  const token = randomBytes(12).toString('hex'), root = resolve(dir);
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.shift() !== token) { res.writeHead(404).end(); return; }
    const file = resolve(root, ...parts.map(decodeURIComponent));
    if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream', 'content-length': statSync(file).size, 'cache-control': 'no-store' });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', () => { const a = server.address(); ok({ server, base: `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/${token}/` }); }); });
}

export type Progress = (done: number, total: number, note: string) => Promise<void>;
export type Evaluate = (expression: string, awaitPromise?: boolean) => Promise<unknown>;

/** Load the viewer page headless and run work against it (evaluate expressions in the page). onProgress may throw (a
 *  cancelled job): the browser is closed and the error passes through.
 *  There is no fixed time limit (owner rules 2026-10-27, 2026-10-28). The render is alive while tiles load and frames arrive
 *  (work reports them through `alive`) or while the browser's process tree uses the processor (the platform's rule, owner decision
 *  2026-11-08: a render is never ended while it works). It is frozen (code render_stuck) after two windows in a row with neither
 *  (liveness.ts). frameMs (renderplan.ts's estimate per frame) is only shown in the message. The error names the step, how long,
 *  what was tried and the alternatives (stuckMessage). */
// AGREED LIMIT (owner, 2026-11-30, item 29.7): half the machine's memory — the headless Chromium's JavaScript heap (it was a fixed 8,192 MB) — why: the
// window's and the 3D model readers' rule (main/heap.ts: "link the limits to the measured compute"), applied in item 76 — the half arbitrary by agreement.
const CHROMIUM_HALF_MB = () => Math.floor(machineMemBytes() / 1048576 / 2);
// AGREED LIMIT (owner, 2026-11-28): 4,096 MB — the most a Chromium page's JavaScript heap holds, whatever the flag asks — why: item 26 rule 4 (classified
// in item 76) — necessary because Chromium builds V8 with pointer compression, whose heap lives in one 4 GB cage (a window measured 3,586 MB at most,
// main/heap.ts); the agreed half applies below it.
const V8_CAGE_MB = 4096;
const CHROMIUM_HEAP_MB = () => Math.min(CHROMIUM_HALF_MB(), V8_CAGE_MB);
export async function inChromium<T>(chromium: string, page: string, work: (evaluate: Evaluate, alive: Alive) => Promise<T>, o: { width?: number; height?: number; frameMs?: number; onLoad?: (loaded: number, total: number) => Promise<void> | void; what?: string; gpu?: boolean; tried?: () => string; next?: string } = {}): Promise<T> {
  const profile = mkdtempSync(join(tmpdir(), 'p6c4d-chrome-'));
  const http = await serveFolder(dirname(page));
  // the renderer's heap may grow with the model (a tile at a time); the GPU process (SwiftShader) holds the geometry
  // gpu (a render_4d whose probe found a graphics card): ANGLE's default backend; else SwiftShader, the processor draws
  // (any machine; slow on a big model). A Chromium told to use a graphics card it does not have may hang, not fail
  const gl = o.gpu ? ['--use-angle=default', '--enable-gpu'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  const args = ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, ...gl, '--ignore-gpu-blocklist', `--js-flags=--max-old-space-size=${CHROMIUM_HEAP_MB()}`, `--window-size=${o.width ?? 1280},${o.height ?? 760}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank'];
  // (Chromium refuses to start as root with its sandbox: a server run as root, a container, gets it without)
  let died: Error | null = null;
  const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const failAll = (e: Error) => { died ??= e; for (const w of waiting.values()) w.rej(e); waiting.clear(); };
  const child = spawn(chromium, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '', gpuCrashed = false;
  child.on('error', (e) => failAll(new RenderFailed(`The Chromium at SCHEDULECRAFT_CHROMIUM could not be started: ${e.message}`)));
  child.on('exit', (code) => failAll(new RenderFailed(`The Chromium at SCHEDULECRAFT_CHROMIUM exited (code ${code}) before the render finished.${stderr ? ` ${stderr.trim()}` : ''}`, /No space left on device|ENOSPC/i.test(stderr) ? 'disk_full' : o.gpu && gpuCrashed ? 'gpu_process_crashed' : undefined)));
  // Chromium logs "GPU process exited unexpectedly" / "GPU process isn't usable" when its graphics process dies
  child.stderr?.on('data', (d) => { stderr = childTail(stderr + String(d)); if (/GPU process (exited unexpectedly|crashed|launch failed|isn't usable)/i.test(stderr)) gpuCrashed = true; });
  const write = child.stdio[3] as NodeJS.WritableStream, read = child.stdio[4] as NodeJS.ReadableStream;
  // a program that is not Chromium closes the pipes at once: those errors end the render, not the server
  write.on('error', (e: Error) => failAll(new RenderFailed(`The Chromium at SCHEDULECRAFT_CHROMIUM does not speak the DevTools protocol: ${e.message}`)));
  read.on('error', (e: Error) => failAll(new RenderFailed(`The Chromium at SCHEDULECRAFT_CHROMIUM does not speak the DevTools protocol: ${e.message}`)));
  let buf = Buffer.alloc(0), id = 0, pageSession = '', loaded = ' while loading the viewer';
  read.on('data', (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (let z = buf.indexOf(0); z >= 0; z = buf.indexOf(0)) {
      let msg: any;
      try { msg = JSON.parse(buf.subarray(0, z).toString('utf8')); } catch { failAll(new RenderFailed('The program at SCHEDULECRAFT_CHROMIUM sent something that is not the DevTools protocol.')); return; } finally { buf = buf.subarray(z + 1); }
      const w = msg.id != null ? waiting.get(msg.id) : undefined;
      if (w) { waiting.delete(msg.id); if (msg.error) w.rej(new Error(msg.error.message)); else w.res(msg.result); }
      // the page's process gone (killed for memory, most often): its calls never answer, so the render ends here
      else if (msg.method === 'Inspector.targetCrashed' || msg.method === 'Target.targetCrashed' || (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId && msg.params.sessionId === pageSession)) {
        failAll(o.gpu && gpuCrashed
          ? new RenderFailed(`The headless Chromium's graphics process crashed${loaded}${o.what ? ` (${o.what})` : ''}.`, 'gpu_process_crashed')
          : new RenderFailed(`The headless Chromium's page crashed${loaded}${o.what ? ` (${o.what})` : ''}: most often memory: the page's model passed what its JavaScript may hold (${CHROMIUM_HEAP_MB() < CHROMIUM_HALF_MB() ? 'under 4 GB, the most a Chromium page holds' : `${CHROMIUM_HEAP_MB().toLocaleString('en')} MB, half the machine`}), or the machine ran out beside the server.`, 'browser_out_of_memory'));
      }
    }
  });
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((res, rej) => {
    if (died) return rej(died);
    const i = ++id; waiting.set(i, { res, rej });
    write.write(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
  });
  // liveness, not a time limit (see above): the browser's whole process tree (renderer, graphics process) is what works
  const watch = unitWatch({
    step: 'starting the browser and loading the viewer', cpu: async () => (child.pid ? treeCpuMs(child.pid) : null),
    onStuck: (i: StuckInfo) => failAll(stuckRender(i, {
      what: `The render${o.what ? ` of ${o.what}` : ''}`,
      tried: o.tried?.() ?? (o.gpu ? 'the graphics card' : 'the processor (software rendering)'),
      next: o.next ?? 'ask for quality "draft" or boxes: true (each element drawn as its bounding box); render on a machine with a working graphics card (the client_render route); split the model (by discipline or level) or export it as NWC or IFC in smaller parts',
    })),
  });
  const alive: Alive = { beat: (d, t) => watch.beat(d, t), step: (n, s) => watch.step(n, s) };
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    pageSession = sessionId;
    await send('Target.setDiscoverTargets', { discover: true });
    await send('Inspector.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: o.width ?? 1280, height: o.height ?? 760, deviceScaleFactor: 1, mobile: false }, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url: `${http.base}${encodeURIComponent(basename(page))}` }, sessionId);
    const evaluate: Evaluate = async (expression, awaitPromise = true) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId);
      // what the page threw is the render's failure (the viewer labels its own: "[code] message")
      if (r.exceptionDetails) { const d = String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'The page failed.').split('\n    at ')[0].replace(/^Error: /, ''); const m = /^\[([a-z_]+)\] ([\s\S]*)$/.exec(d); throw new RenderFailed(m ? m[2] : `The 4D viewer failed in the headless Chromium: ${d}`, m?.[1]); }
      return r.result?.value;
    };
    // wait for every tile to be on the GPU (the viewer's status): as long as tiles keep arriving (or the browser works), it
    // waits; a page that could not hold the model says why, and that is the render's error
    let seen = -1, noApi = 0, webglChecked = false, loading = false;
    for (;;) {
      const st = (await evaluate('window.P6C4D_API ? window.P6C4D_API.status() : null', false)) as { state: string; tiles: { loaded: number; total: number }; error?: { code: string; message: string } } | null;
      if (st?.state === 'ready') break;
      if (st?.state === 'failed') throw new RenderFailed(st.error?.message ?? 'The 4D viewer could not load the model.', st.error?.code);
      if (st && !loading) { loading = true; alive.step('loading the model\u2019s tiles into the browser', { total: st.tiles.total }); } // the page is up: the start-up window is over
      const n = st ? st.tiles.loaded : -1;
      if (st && n !== seen) { seen = n; alive.beat(n, st.tiles.total); loaded = ` after loading ${st.tiles.loaded} of ${st.tiles.total} tiles`; await o.onLoad?.(st.tiles.loaded, st.tiles.total); }
      // a page that never started: no WebGL context at all is the graphics side's failure, and says so
      if (!st && ++noApi === 20 && !webglChecked) {
        webglChecked = true;
        if (!(await evaluate(`(() => { try { return !!(document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl')); } catch { return false; } })()`, false))) throw new RenderFailed(`WebGL is not available in the headless Chromium (${o.gpu ? 'on the graphics card' : 'in software'}), so the 4D viewer could not start.`, 'webgl_unavailable');
      }
      await new Promise((r2) => setTimeout(r2, 250));
    }
    loaded = ' while drawing frames, with every tile loaded';
    // the estimate per frame is shown if it is ever ended (never a limit)
    alive.step('drawing frames in the browser', { expectMs: o.frameMs ?? 0 });
    return await work(evaluate, alive);
  } finally {
    watch.stop();
    // AGREED LIMIT (owner, 2026-11-28): 2 s — Chromium's own close, before it is killed — why: item 26 rule 5 (classified in item 76) — necessary because a browser
    // that does not close must still be ended; the render is finished by then, so nothing is lost.
    if (!died) try { await Promise.race([send('Browser.close'), new Promise((r) => setTimeout(r, 2000))]); } catch { /* closing */ }
    child.removeAllListeners('exit');
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
    http.server.close();
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* a locked profile file is left to the temp cleaner */ }
  }
}

/** SCHEDULECRAFT_RENDER_GPU: auto (the default: the graphics card when Chrome finds one, else the processor draws), on, off
 *  (always the processor: SwiftShader). */
export const renderGpu = (): 'auto' | 'on' | 'off' => { const v = process.env.SCHEDULECRAFT_RENDER_GPU; return v === 'on' || v === 'off' ? v : 'auto'; };
/** The renderer that draws: the graphics card, or software (SwiftShader, Mesa's llvmpipe, Windows' WARP: the processor). */
export interface Renderer { kind: 'gpu' | 'software'; name: string }
const SOFTWARE = /SwiftShader|llvmpipe|softpipe|Basic Render|WARP|Software/i;
/** The page expression naming WebGL's renderer. */
export const RENDERER_JS = `(() => { try { const g = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl'); if (!g) return ''; const d = g.getExtension('WEBGL_debug_renderer_info'); return String(d ? g.getParameter(d.UNMASKED_RENDERER_WEBGL) : g.getParameter(g.RENDERER)); } catch { return ''; } })()`;
export const rendererOf = (name: string, gpu: boolean): Renderer => ({ kind: gpu && name && !SOFTWARE.test(name) ? 'gpu' : 'software', name: name || 'none' });
const probes = new Map<string, Promise<{ renderer: Renderer; keep: boolean }>>();
// what the graphics card has failed at in this process (by Chromium): the driver-level failures stop it for good, the
// card running out of memory only for models as big as the one that did it
const gpuDown = new Map<string, string>(), gpuTooBig = new Map<string, number>();
const DRIVER_LEVEL = new Set(['webgl_context_lost', 'gpu_process_crashed', 'webgl_unavailable']);
/** A render on the graphics card failed with a GPU failure: remember it, so the next renders do not repeat the attempt.
 *  Only a GPU failure is remembered (isGpuFailure): the machine's memory, the disk or a stuck browser say nothing about
 *  the card. modelBytes: the size of the model that ran the card out of memory. */
export function noteGpuFailure(chromium: string, e: RenderFailed, modelBytes: number): void {
  if (!isGpuFailure(e)) return;
  if (DRIVER_LEVEL.has(e.code!)) gpuDown.set(chromium, e.code!);
  else gpuTooBig.set(chromium, Math.min(gpuTooBig.get(chromium) ?? Infinity, modelBytes));
}
/** Forget what the probes and failures said (a test; a changed SCHEDULECRAFT_RENDER_GPU needs nothing: it is in the key). */
export function resetRendererMemory(): void { probes.clear(); gpuDown.clear(); gpuTooBig.clear(); }
/** What renders on this machine (asked once per Chromium and setting): Chromium started as a render starts it, on an
 *  empty page, naming its WebGL renderer. A card that failed before (noteGpuFailure) is reported as software, for any
 *  model the failure applies to (modelBytes: the model about to be drawn). A probe that failed for a reason other than
 *  the graphics side (the browser would not start, nothing answered) says nothing about the card and is not remembered. */
export async function probeRenderer(chromium: string, modelBytes = 0): Promise<Renderer> {
  const gpu = renderGpu() !== 'off', key = `${chromium}|${gpu}`;
  let p = probes.get(key);
  if (!p) {
    p = (async () => {
      if (!gpu) return { renderer: { kind: 'software' as const, name: 'SwiftShader (SCHEDULECRAFT_RENDER_GPU=off)' }, keep: true };
      // a Linux machine with no graphics device (a server, a container): software, without asking Chromium
      if (process.platform === 'linux' && !existsSync('/dev/dri') && renderGpu() === 'auto') return { renderer: { kind: 'software' as const, name: 'SwiftShader (no graphics device: /dev/dri)' }, keep: true };
      const dir = mkdtempSync(join(tmpdir(), 'p6c4d-probe-')), page = join(dir, 'probe.html');
      writeFileSync(page, '<!doctype html><script>window.P6C4D_API = { status: () => ({ state: "ready", tiles: { loaded: 0, total: 0 } }) };</script>');
      try { return { renderer: rendererOf(String(await inChromium(chromium, page, (ev) => ev(RENDERER_JS), { gpu, width: 64, height: 64 })), gpu), keep: true }; }
      catch (e) { return { renderer: { kind: 'software' as const, name: `unknown (the probe failed: ${childTail((e as Error).message)})` }, keep: isGpuFailure(e) }; }
      finally { rmSync(dir, { recursive: true, force: true }); }
    })();
    probes.set(key, p);
  }
  const r = await p;
  if (!r.keep && probes.get(key) === p) probes.delete(key);
  const down = gpuDown.get(chromium), small = gpuTooBig.get(chromium);
  if (r.renderer.kind === 'gpu' && gpu && down) return { kind: 'software', name: `SwiftShader (the graphics card failed earlier in this server's run: ${down})` };
  if (r.renderer.kind === 'gpu' && gpu && small != null && modelBytes >= small) return { kind: 'software', name: 'SwiftShader (the graphics card ran out of memory earlier on a model this size)' };
  return r.renderer;
}

/** PNG frames at the dates, one page call each, with progress (and cancellation) between frames. With `each`, a frame goes to it
 *  the moment it is made (and is not kept here: the answer is empty), and the frames in `skip` (already made) are not drawn. */
export async function renderPngs(evaluate: Evaluate, dates: string[], onProgress: Progress, alive?: Alive, o: { skip?: ReadonlySet<number>; each?: (i: number, png: Buffer) => void | Promise<void> } = {}): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for (const [i, d] of dates.entries()) {
    if (o.skip?.has(i)) continue;
    alive?.beat(i, dates.length);
    await onProgress(i, dates.length, `frame ${i + 1} of ${dates.length}`);
    const url = String(await evaluate(`window.P6C4D_API.png(${JSON.stringify(d)})`));
    const png = Buffer.from(url.replace(/^data:image\/png;base64,/, ''), 'base64');
    if (o.each) await o.each(i, png); else out.push(png);
  }
  return out;
}

/** Run `run` (a long call into the page: the encode) while the page's own progress is read every half second: each frame done is
 *  a tick for the watch, and the caller's onProgress hears of it (it may throw: a cancelled job). */
export async function whileEncoding<T>(run: Promise<T>, evaluate: Evaluate, onProgress: Progress, alive?: Alive): Promise<T> {
  let finished = false, finishing = false;
  const watch = (async () => {
    while (!finished) {
      await new Promise((r) => setTimeout(r, 500));
      if (finished) return;
      const p = (await evaluate('window.P6C4D_API.progress()', false).catch(() => null)) as { done: number; total: number } | null;
      if (p?.total) {
        alive?.beat(p.done, p.total);
        if (p.done >= p.total && !finishing) { finishing = true; alive?.step('finishing the video (the last frames, the muxer, handing the video back)'); }
        await onProgress(p.done, p.total, `frame ${p.done} of ${p.total}`);
      }
    }
  })();
  // a cancelled job (onProgress throws) ends the race; both promises are handled, so nothing is left unhandled
  const stop = new Promise<never>((_, rej) => { watch.catch(rej); });
  try { return await Promise.race([run, stop]); } finally { finished = true; }
}

/** What the page will encode, before any frame is drawn: the frame count and the codec. */
export interface VideoPlan { frames: number; mime: string; codec: 'avc' | 'vp9'; fps: number }
export const planVideo = (evaluate: Evaluate, o: object) => evaluate(`window.P6C4D_API.plan(${JSON.stringify(o)})`) as Promise<VideoPlan>;

/** One run of frames (o.first, o.count) encoded in the page as a stream: the page hands out the finished chunks of the video (the
 *  header, then each fragment or cluster, cut where the encoder has a key frame) and they are taken on each of the page's progress
 *  reads (the same poll as the frames done, in `onProgress`'s units), each to `onChunk` in order, awaited (it writes them to disk).
 *  Whatever the run ends in, the chunks already finished are taken once more before this returns or throws (best effort when it
 *  failed: a page that is gone cannot be asked); but never after a chunk that failed to be handled: a run has no holes, so what
 *  follows a lost chunk is drawn again, not kept. */
export async function renderRun(evaluate: Evaluate, o: object, onChunk: (chunk: Buffer) => void | Promise<void>, onProgress: Progress, alive?: Alive): Promise<{ mime: string; frames: number }> {
  let lost = false, queue: Promise<void> = Promise.resolve();
  const take = async () => {
    if (lost) return;
    for (const c of (await evaluate('window.P6C4D_API.drain()', false)) as string[]) { if (lost) return; try { await onChunk(Buffer.from(c, 'base64')); } catch (e) { lost = true; throw e; } }
  };
  const drain = () => (queue = queue.then(take, take)); // one at a time, in order (a read still running when the run ends is not overtaken)
  const run = evaluate(`window.P6C4D_API.encode(${JSON.stringify({ ...o, stream: true })})`) as Promise<{ mime: string; frames: number }>;
  run.catch(() => undefined); // (a failure that comes after the race has ended is already the render's)
  try {
    const v = await whileEncoding(run, evaluate, async (d, t, n) => { await drain(); await onProgress(d, t, n); }, alive);
    await drain();
    return v;
  } catch (e) {
    await drain().catch(() => undefined);
    throw e;
  }
}

/** A page that is already open (the desktop app's offscreen window on the user's graphics card), driven with the same watch as
 *  inChromium: alive while its tiles load and its frames are drawn, or while the app (its own process tree: the page's renderer and
 *  graphics processes) uses the processor; a page whose process is gone ends the render at once. The page's own failure
 *  ([code] message) is the render's. */
export interface PageHandle { evaluate(expression: string): Promise<unknown>; onGone(handler: (why: string) => void): void }
export async function inPage<T>(page: PageHandle, work: (evaluate: Evaluate, alive: Alive) => Promise<T>, o: { frameMs?: number; what?: string; tried?: string; next?: string; /** the app's processor time so far (ms); default its own process tree */ cpu?: () => Promise<number | null> } = {}): Promise<T> {
  let failure: Error | null = null, reject!: (e: Error) => void;
  const failed = new Promise<never>((_, rej) => { reject = rej; });
  failed.catch(() => { /* handled by the race below */ });
  const fail = (e: Error) => { failure ??= e; reject(failure); };
  const watch = unitWatch({
    step: 'starting the viewer page', cpu: o.cpu ?? (() => treeCpuMs(process.pid)),
    onStuck: (i: StuckInfo) => fail(stuckRender(i, {
      what: `The render${o.what ? ` of ${o.what}` : ''}`, tried: o.tried ?? 'this computer\u2019s graphics card (the app has no software fallback)',
      next: o.next ?? 'render the video on the server with render_4d (quality draft or boxes: true is much faster), or on a machine with a stronger graphics card; split the model (by discipline or level) or export it as NWC or IFC in smaller parts',
    })),
  });
  const alive: Alive = { beat: (d, t) => watch.beat(d, t), step: (n, s) => watch.step(n, s) };
  page.onGone((why) => fail(new RenderFailed(`The page's process ended (${why}): most often the computer ran out of memory, or the graphics driver reset.`, 'browser_out_of_memory')));
  // (a call that answers at once must not hide a failure already declared: it is looked at before and after)
  const evaluate: Evaluate = async (expression) => { if (failure) throw failure; const r = await Promise.race([page.evaluate(expression), failed]); if (failure) throw failure; return r; };
  try {
    let seen = -1, loading = false;
    for (;;) {
      const st = (await evaluate('(window.P6C4D_API && window.P6C4D_API.status()) || null')) as { state: string; tiles: { loaded: number; total: number }; error?: { code: string; message: string } } | null;
      if (st?.state === 'ready') break;
      if (st?.state === 'failed') throw new RenderFailed(st.error?.message ?? 'The 4D viewer could not load the model.', st.error?.code);
      if (st && !loading) { loading = true; alive.step('loading the model\u2019s tiles into the page', { total: st.tiles.total }); }
      if (st && st.tiles.loaded !== seen) { seen = st.tiles.loaded; alive.beat(seen, st.tiles.total); }
      await new Promise((r) => setTimeout(r, 250));
    }
    alive.step('drawing frames in the page', { expectMs: o.frameMs ?? 0 });
    const out = await Promise.race([work(evaluate, alive), failed]);
    if (failure) throw failure;
    return out;
  } finally { watch.stop(); }
}

/** WebM to MP4 (H.264) with ffmpeg; null when no ffmpeg is configured. ffmpeg reports its own progress (-progress: frame=N):
 *  alive while it writes frames or uses the processor; ended only when frozen (liveness.ts), with the cause. */
export async function webmToMp4(webm: Buffer, ffmpeg: string | null = ffmpegPath(), o: { frames?: number } = {}): Promise<Buffer | null> {
  if (!ffmpeg) return null;
  const dir = mkdtempSync(join(tmpdir(), 'p6c4d-ff-'));
  try {
    const src = join(dir, 'in.webm'), dst = join(dir, 'out.mp4');
    writeFileSync(src, webm);
    const err = await new Promise<RenderFailed | string | null>((resolve) => {
      const c = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', src, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', dst], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let e = '', rest = '', stuck: RenderFailed | null = null;
      const watch = unitWatch({ step: 'converting the WebM to MP4 (ffmpeg, frames written)', cpu: async () => (c.pid ? treeCpuMs(c.pid) : null), onStuck: (i) => { stuck = stuckRender(i, { what: 'ffmpeg', tried: 'one conversion of the recorded WebM to H.264', next: 'ask for format: "webm" (no conversion), a smaller quality or fewer frames, or convert the WebM on another machine' }); c.kill(); } });
      c.stdout.on('data', (d) => { const lines = (rest + String(d)).split('\n'); rest = lines.pop() ?? ''; for (const l of lines) { const m = /^frame=(\d+)/.exec(l.trim()); if (m) watch.beat(Number(m[1]), o.frames); } });
      c.stderr.on('data', (d) => { e = childTail(e + String(d)); });
      c.on('error', (x) => { watch.stop(); resolve(`ffmpeg could not be started: ${x.message}`); });
      c.on('exit', (code) => { watch.stop(); resolve(stuck ?? (code === 0 ? null : `ffmpeg failed (code ${code}): ${e.trim()}`)); });
    });
    if (err) throw typeof err === 'string' ? new RenderFailed(err) : err;
    return readFileSync(dst);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
