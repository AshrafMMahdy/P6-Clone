// IFC models in Node (MCP server, CLI, the desktop's main process): parsed once, cached by the file's content hash in
// memory and on disk (the index, its geometry fingerprints and the display tiles), so reopening a project or a file
// someone re-saved without changes costs nothing. The memory a model takes is reported so the MCP server can count it
// in its budget, and what reading one will take is estimated before it is read (loadNeeds).
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chunkBytesOf, keptChunkKey, meshIndex, parseIfc, productIdsOf, unitKey, INDEX_FORMAT, type IfcElement, type IfcIndex, type KeptChunk, type LengthUnit } from './parse.ts';
import { compactHeap, Element, ExtrasTable, noVolume, GEOM_STRIDE, geomStore, newGeomStore, type Extras, type GeomStore } from './element.ts';
import { elementsByGuid } from './lookup.ts';
import { readManifest, tileBytesOf } from './tiles.ts';
import { isRevit, revitNeed, rvtToIfc, type RevitSource } from './rvt.ts';
import { isSynchro, spToIfc, synchroNeed, type SynchroSource } from './synchroModel.ts';
import { cacheNavisworks, isNavisworks, navisworksKey, navisworksNeed, nwdToIfc, type NavisworksSource } from './nwd.ts';
import { readIndex, writeIndex } from './indexFile.ts';

export interface Model {
  hash: string; index: IfcIndex;
  /** the display tiles folder (manifest.json, tile-NNNNN.glb, elements.txt), or null when the model has no geometry */
  tiles: string | null;
  byGuid: Map<string, IfcElement>; bytes: number;
  /** a Revit file (read through IFC) or a Navisworks file (read as it is): what was read */
  source?: RevitSource | NavisworksSource | SynchroSource;
  /** a Revit or SYNCHRO model: the base path of its conversion in the cache (<hash>-rvtN, <hash>-spN; the .ifc and .json beside it), touched with the model's own files whenever the model is in use (liveHit) */
  conversion?: string;
}

const memory = new Map<string, Model>();
// the tiles depend on their size setting, so it is part of the name
const cacheName = (hash: string) => `${hash}-v${INDEX_FORMAT}-t${Math.round(tileBytesOf() / 1048576)}`;
const cacheDir = () => { const d = process.env.SCHEDULECRAFT_MODEL_CACHE || join(tmpdir(), 'schedulecraft-ifc-cache'); mkdirSync(d, { recursive: true }); return d; };
/** Caches of an older format are set aside here (renamed, then deleted with the rest once unused for more than 24 hours, see pruneCache): opening the model again reads it afresh. */
export const SUPERSEDED = 'superseded';

export function fileHash(path: string): Promise<string> {
  return new Promise((res, rej) => { const h = createHash('sha256'); createReadStream(path).on('data', (c) => h.update(c)).on('error', rej).on('end', () => res(h.digest('hex').slice(0, 32))); });
}

// ── what a model takes in memory (measured, scripts/measure-ifc.ts): the compact index ──────────────────────────────
/** Bytes per element of the index in memory: the element (64), its GlobalId and name, its entry in the GlobalId map. */
export const ELEMENT_BYTES = 250;
const indexBytes = (index: IfcIndex) => {
  const st = geomStore(index);
  return index.elements.length * ELEMENT_BYTES + (st?.rows?.byteLength ?? 0) + 8 * 1048576;
};
// an element rvt-rs could only place as a box (its bounding box, or a turned or oriented box of a family instance) has
// no volume worth a quantity (a 2023 project: doors 22x, railings 700x Revit's own IFC; walls drawn from their profile
// within 1%): placed and counted, never measured
// A wall rvt-rs drew as an axis-aligned box thicker than any wall (both horizontal sides over 1.2 m) is the bounding box
// of a wall it could not shape (skewed or curved; rac_basic 2023: 446.6 m3 for one wall), whatever its body source says;
// a straight wall along an axis is a box too, but a thin one
const boxedWall = (e: IfcElement) => {
  const g = e.geom;
  if (!g || g.triangles !== 12 || !/^IfcWall/i.test(e.ifcClass) || e.props['RvtElementRecordGeometry.BodySource'] == null) return false;
  const [x0, y0, z0, x1, y1, z1] = g.bbox, box = (x1 - x0) * (y1 - y0) * (z1 - z0);
  const sides = [x1 - x0, y1 - y0, z1 - z0].sort((a, b) => a - b); // the height is not the thin side of a wall
  return Math.abs(g.volume - box) <= 0.01 * box && sides[0] > 1.2 && sides[1] > 1.2;
};
const boxOnly = (e: IfcElement) => /box/i.test(String(e.props['RvtElementRecordGeometry.BodySource'] ?? '')) || e.props['ScheduleCraft.Geometry'] === 'bounding boxes' || boxedWall(e);
const wrap = (hash: string, index: IfcIndex, tiles: string | null): Model => {
  for (const e of index.elements) if (boxOnly(e)) noVolume(e);
  return { hash, index, tiles: index.geometryStatus === 'ok' && tiles && readManifest(tiles) ? tiles : null, byGuid: elementsByGuid(index), bytes: indexBytes(index) };
};

/** meshNote: said in the geometry note of a meshing this open does (why chunks kept from an earlier meshing were not used). */
type LoadOptions = { geometry?: boolean; chunkBytes?: number; hash?: string; meshNote?: string; lengthUnit?: LengthUnit; onProgress?: (done: number, total: number, note: string) => void | Promise<void> };
/** Parse (or take from the cache) the model at path: an IFC, a Revit file (made into IFC4 first, rvt.ts) or a
 *  Navisworks file (read as it is, nwd.ts). geometry: false skips meshing (faster; no tiles, no derived volumes). A model cached without
 *  geometry is meshed from its cached index when geometry is asked for. hash: the IFC's own content hash, when the
 *  caller has it (never a Revit or Navisworks file's: the IFC made from it is cached under its own). lengthUnit: the unit the caller says
 *  the file's lengths are in, in place of what it states (open_model length_unit): another model in the cache (unitKey). */
/** Loads in flight, by file: a second caller waits for the first (two meshing runs of one model would share its tiles
 *  folder and fingerprints), and reads on only when that load did not give it what it asked for. */
const inFlight = new Map<string, Promise<Model>>();
/** The IFC a model file is read as: the file itself, or the IFC4 a Revit or Navisworks file was made into (from the
 *  conversion cache, made again if it was pruned). Exports that carry the model's own file stream this one. */
export async function ifcOf(path: string, lengthUnit?: LengthUnit): Promise<string> {
  if (isNavisworks(path)) return (await nwdToIfc(path, lengthUnit)).ifc; // (made in metres by the caller's unit; the others state their own)
  if (isRevit(path)) return (await rvtToIfc(path)).ifc;
  if (isSynchro(path)) return (await spToIfc(path)).ifc;
  return path;
}

export async function loadModel(path: string, o: LoadOptions = {}): Promise<Model> {
  const key = `${resolve(path)}|${o.lengthUnit ?? ''}`; // another unit is another model
  for (let p = inFlight.get(key); p; p = inFlight.get(key)) {
    const m = await p.catch(() => null);
    if (m && (o.geometry === false || m.index.geometryStatus !== 'skipped')) return m;
    if (inFlight.get(key) === p) break;
  }
  const run = loadModelNow(path, o);
  inFlight.set(key, run);
  try { return await run; } finally { if (inFlight.get(key) === run) inFlight.delete(key); }
}

/** The formats read as they are, by name: a file so named whose bytes are not that format's is refused in its words. */
const NATIVE_NAMED: Array<[RegExp, string, string]> = [
  [/\.(rvt|rfa|rte|rft)$/i, 'a Revit file', 'a Revit file is an OLE compound file, and this one does not start as one does'],
  [/\.nw[dcf]$/i, 'a Navisworks file', 'a Navisworks file starts with #LcUStream, and this one does not'],
  [/\.sp$/i, 'a SYNCHRO project', 'its first bytes are not a SYNCHRO project\u2019s header'],
];

async function loadModelNow(path: string, o: LoadOptions): Promise<Model> {
  if (!existsSync(path)) throw new Error(`No file at ${path}.`);
  if (isNavisworks(path)) return loadNavisworks(path, o);
  if (isSynchro(path)) {
    // a SYNCHRO project: its 3D objects made into IFC4 (synchroModel.ts), then read like any IFC
    const { ifc, source } = await spToIfc(path);
    const m = await loadIfc(ifc, { ...o, hash: undefined });
    m.index.sourcePath = path; m.source = source; m.conversion = ifc.slice(0, -'.ifc'.length);
    return m;
  }
  // named as a format read as it is, but its bytes are not that format's: said as that format (an IFC's refusal would mislead)
  const named = NATIVE_NAMED.find(([re]) => re.test(path));
  if (named && !isRevit(path)) throw new Error(`${path} is named as ${named[1]} but is not one: ${named[2]} (a damaged or partly copied file, or another format renamed).`);
  if (!isRevit(path)) return loadIfc(path, o);
  const { ifc, source } = await rvtToIfc(path);
  const m = await loadIfc(ifc, { ...o, hash: undefined });
  m.index.sourcePath = path; m.source = source; m.conversion = ifc.slice(0, -'.ifc'.length);
  const boxes = m.index.elements.filter(boxOnly).length;
  source.geometry = { from_the_file: m.index.elements.length - boxes, bounding_box_only: boxes, note: 'bounding-box elements are placed for 4D but give no derived volume (quantities counts them as unquantified)' };
  return m;
}

/** A model held in memory that is in use: its cache files are touched FIRST (before any prune can age them out), because the viewer and
 *  render_4d read them from disk; a hit whose .ndjson, or whose tiles it holds, are gone is dropped (undefined) so the caller loads or
 *  rebuilds it. Shared by loadModel and cachedModel (every 4D tool reaches the model through one of them). */
function liveHit(name: string, base: string): Model | undefined {
  const hit = memory.get(name);
  if (!hit) return undefined;
  if (!existsSync(`${base}.ndjson`) || (hit.tiles && !existsSync(join(hit.tiles, 'manifest.json')))) { memory.delete(name); return undefined; }
  touch(base);
  if (hit.conversion) touchConversion(hit.conversion);
  return hit;
}

/** A Navisworks model: its index and tiles from the cache, else read from the file (in the reader's own process) into
 *  it; cached by the files' content and the reader's format. */
async function loadNavisworks(path: string, o: LoadOptions): Promise<Model> {
  const hash = unitKey(await navisworksKey(path), o.lengthUnit), name = cacheName(hash), base = join(cacheDir(), name);
  const want = o.geometry !== false;
  const hit = liveHit(name, base);
  if (hit && (!want || hit.tiles || (hit.index.geometryStatus === 'unavailable' && retried.has(hash)))) { hit.index.sourcePath = path; pruneCache(); return hit; }
  pruneCache();
  setAsideOld(hash);
  let index = existsSync(`${base}.ndjson`) && existsSync(`${base}.nw.json`) ? tryReadIndex(base)?.index ?? null : null;
  // a model read without geometry, or whose geometry failed (once a run of the app), is read again with it
  const retry = !!index && want && index.geometryStatus === 'unavailable' && !retried.has(hash);
  if (retry) retried.add(hash);
  if (!index || retry || (want && (index.geometryStatus === 'skipped' || (index.geometryStatus === 'ok' && !readManifest(`${base}.tiles`))))) {
    await cacheNavisworks(path, base, { geometry: want, ...(o.lengthUnit ? { lengthUnit: o.lengthUnit } : {}), onProgress: o.onProgress });
    index = readIndex(base);
  }
  index.sourcePath = path;
  touch(base);
  const m = wrap(hash, index, `${base}.tiles`);
  m.source = JSON.parse(readFileSync(`${base}.nw.json`, 'utf8')) as NavisworksSource;
  memory.set(name, m);
  return m;
}

async function loadIfc(path: string, o: LoadOptions): Promise<Model> {
  // an IFC is a STEP file with an IFC schema; anything else (an XER, a GLB, an .rvt) is refused before it replaces a model
  const head = (() => { const fd = openSync(path, 'r'); try { const b = Buffer.alloc(65536); return b.subarray(0, readSync(fd, b, 0, 65536, 0)).toString('latin1'); } finally { closeSync(fd); } })();
  if (!/^\s*ISO-10303-21\s*;/.test(head) || !/FILE_SCHEMA\s*\(\s*\(\s*'IFC/i.test(head)) throw new Error(`${path} is not an IFC file (an IFC starts with ISO-10303-21 and names an IFC schema). Revit (.rvt / .rfa), Navisworks (.nwd / .nwc / .nwf) and SYNCHRO (.sp) files are read as they are; other formats have to be exported to IFC first.`);
  const hash = unitKey(o.hash ?? await fileHash(path), o.lengthUnit);
  const want = o.geometry !== false;
  const base = join(cacheDir(), cacheName(hash));
  const hit = liveHit(cacheName(hash), base);
  if (hit && (!want || hit.tiles || (hit.index.geometryStatus === 'unavailable' && retried.has(hash)))) { hit.index.sourcePath = path; pruneCache(); return hit; }
  pruneCache();
  // a meshing that runs past the 24 hours must not lose its index or its kept chunks to the clean: they are touched at every chunk
  const working: LoadOptions = { ...o, onProgress: (...a: Parameters<NonNullable<LoadOptions['onProgress']>>) => { touch(base); return o.onProgress?.(...a); } };
  setAsideOld(hash);
  let cached = hit ? { index: hit.index } : existsSync(`${base}.ndjson`) ? tryReadIndex(base) : null;
  // a model indexed without geometry: meshed now from its cached index (the STEP pass is not run again); so is one whose
  // meshing failed, once a run of the app (a timeout, or memory short at the time, may not happen again)
  const retry = cached && want && cached.index.geometryStatus === 'unavailable' && !retried.has(hash);
  if (retry) retried.add(hash);
  if (cached && want && (cached.index.geometryStatus === 'skipped' || retry)) {
    const index = cached.index;
    // a cancel is the caller's choice, not a failure: a retry it stopped has not been tried (the next open tries it)
    try { await meshIndex(path, index, productIdsOf(index), { tilesOut: `${base}.tiles`, keepChunks: `${base}.chunks`, chunkBytes: o.chunkBytes, onProgress: working.onProgress }); }
    catch (e) { if (retry && (e as { code?: string } | null)?.code === 'cancelled') retried.delete(hash); throw e; }
    noteMeshing(index, o);
    writeIndex(base, index);
    dropKeptChunks(base, index);
    cached = { index };
  }
  if (cached && (!want || cached.index.geometryStatus !== 'ok' || readManifest(`${base}.tiles`))) {
    const { index } = cached;
    index.sourcePath = path;
    touch(base);
    const m = wrap(hash, index, `${base}.tiles`);
    memory.set(cacheName(hash), m);
    return m;
  }
  const { index } = await parseIfc(path, { geometry: false, ...(o.lengthUnit ? { lengthUnit: o.lengthUnit } : {}) });
  if (want) {
    // the index is cached before the meshing: a meshing that stops leaves it (the next open meshes from it, not indexing again), so the
    // chunks it kept are always of a known product list, matched by their full key before the next meshing is planned (keptChunkSets)
    writeIndex(base, index);
    await meshIndex(path, index, productIdsOf(index), { tilesOut: `${base}.tiles`, keepChunks: `${base}.chunks`, chunkBytes: o.chunkBytes, onProgress: working.onProgress });
    noteMeshing(index, o);
  }
  writeIndex(base, index);
  if (want) dropKeptChunks(base, index); // (an open without geometry meshed nothing: what a stopped meshing kept is still to be used)
  if (index.elements.length > 200_000) compactHeap(); // what reading it left behind goes before the next call takes memory
  const m = wrap(hash, index, want ? `${base}.tiles` : null);
  memory.set(cacheName(hash), m);
  return m;
}

/** After a pass that meshed the model, now cached with its geometry: the chunks a stopped meshing kept (parse.ts keepChunks) have done
 *  their work. A pass whose meshing failed as a whole (geometry unavailable: it is meshed again, once a run of the app) keeps them (review
 *  4L-13 M4: only a pass that meshed drops them; an open without geometry never comes here). */
function dropKeptChunks(base: string, index: IfcIndex): void {
  if (index.geometryStatus !== 'ok') return;
  try { rmSync(`${base}.chunks`, { recursive: true, force: true }); } catch { /* in use: pruned with the cache */ }
}

/** The caller's word on this meshing (meshNote) added to the model's geometry note. */
function noteMeshing(index: IfcIndex, o: LoadOptions): void {
  if (o.meshNote) index.geometryNote = index.geometryNote ? `${index.geometryNote}; ${o.meshNote}` : o.meshNote;
}

/** One way a model was cut for meshing (parse.ts: <chunk bytes>-<engine and products key>): the chunks kept whole there, the chunk
 *  size, how many chunks the model was cut into and the engine that meshed them (parse.ts meshEngine; null: kept before kept.json
 *  named them). */
export type KeptChunkSet = { kept: number; of: number | null; chunkBytes: number; engine: string | null; /** its folder's chunkKey (engine and products) */ key: string };
/** The chunks a stopped meshing of the IFC with this content (fileHash) kept in the model cache (parse.ts keepChunks), by the way the
 *  model was cut; null when none is kept. Read from the disk as it is now (the next meshing cut the same way takes them in). */
export function keptChunks(hash: string): KeptChunkSet[] | null {
  const dir = `${join(cacheDir(), cacheName(hash))}.chunks`;
  const sets: KeptChunkSet[] = [];
  let ways: string[];
  try { ways = readdirSync(dir); } catch { return null; }
  for (const w of ways) {
    const cut = /^(\d+(?:\.\d+)?)-([0-9a-f]+)$/.exec(w); // (the chunk bytes as given: SCHEDULECRAFT_GEOM_CHUNK_MB may be a fraction)
    if (!cut) continue;
    let names: string[];
    try { names = readdirSync(join(dir, w)); } catch { continue; }
    // a chunk is kept whole or absent (its folder renamed into place with its kept.json); <k>.<pid>.tmp is one a stop cut short
    let kept = 0, of: number | null = null, engine: string | null = null;
    for (const k of names) {
      if (!/^\d+$/.test(k)) continue;
      try { const m = JSON.parse(readFileSync(join(dir, w, k, 'kept.json'), 'utf8')) as KeptChunk; kept++; if (typeof m.of === 'number') of = m.of; if (typeof m.engine === 'string') engine = m.engine; } catch { /* not whole: not kept */ }
    }
    if (kept) sets.push({ kept, of, chunkBytes: Number(cut[1]), engine, key: cut[2] });
  }
  return sets.length ? sets : null;
}

/** The kept chunks the next meshing of this model takes in: those whose full key (chunkKey: this engine and the products of the model's
 *  cached index, in order) is the one it meshes with now; none when the model has no cached index (its products are not known before
 *  it is indexed: a meshing that keeps chunks caches its index first) or there is no geometry worker. */
export function keptChunkSets(hash: string): KeptChunkSet[] {
  const sets = keptChunks(hash);
  if (!sets) return [];
  const base = join(cacheDir(), cacheName(hash));
  const index = memory.get(cacheName(hash))?.index ?? (existsSync(`${base}.ndjson`) ? tryReadIndex(base)?.index : null);
  const key = index ? keptChunkKey(productIdsOf(index)) : null;
  return key ? sets.filter((k) => k.key === key) : [];
}

/** The chunks a stopped meshing of the IFC with this content kept, removed (the agent will not open the model again): what was kept
 *  (null: no whole chunk), and whether there was a folder to remove. An error removing it (a file in use) is thrown as it is. */
export function discardKeptChunks(hash: string): { sets: KeptChunkSet[] | null; removed: boolean } {
  const dir = `${join(cacheDir(), cacheName(hash))}.chunks`;
  const sets = keptChunks(hash);
  if (!existsSync(dir)) return { sets, removed: false };
  rmSync(dir, { recursive: true, force: true });
  return { sets, removed: true };
}

/** The cached index, or null when the cache is missing or damaged (then the IFC is read again). */
function tryReadIndex(base: string): { index: IfcIndex } | null { try { return { index: readIndex(base) } } catch { rmSync(`${base}.ndjson`, { force: true }); return null; } }


/** Caches of this model in an older format (another INDEX_FORMAT, the GLB of format 9, other tile settings): renamed
 *  into superseded/ (pruned after the cache's days), so opening the model reads it afresh. */
export function setAsideOld(hash: string): string[] {
  const dir = cacheDir(), keep = cacheName(hash), moved: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return moved; }
  for (const f of names) {
    if (!f.startsWith(`${hash}-`) || f.startsWith(`${keep}.`) || /\.\d+\.tmp$/.test(f)) continue;
    mkdirSync(join(dir, SUPERSEDED), { recursive: true });
    try { renameSync(join(dir, f), join(dir, SUPERSEDED, f)); moved.push(f); } catch { /* in use: tried again next time */ }
  }
  return moved;
}

/** A model by hash, from memory or the disk cache (null when it has to be opened again from its file). */
export function cachedModel(hash: string): Model | null {
  const base = join(cacheDir(), cacheName(hash));
  const hit = liveHit(cacheName(hash), base);
  if (hit) return hit;
  const c = existsSync(`${base}.ndjson`) ? tryReadIndex(base) : null;
  if (c) {
    touch(base);
    const m = wrap(hash, c.index, `${base}.tiles`);
    // a Revit or SYNCHRO model's index was written from its conversion's IFC (<cache>/<hash>-rvtN.ifc, -spN.ifc), and keeps that path: after a restart the conversion is found again from it, so it is touched with the model (an index of an IFC opened from anywhere else gives none)
    const conv = resolve(c.index.sourcePath);
    if (dirname(conv) === resolve(cacheDir()) && /-(rvt|sp)\d+\.ifc$/.test(conv)) { m.conversion = conv.slice(0, -'.ifc'.length); touchConversion(m.conversion); }
    memory.set(cacheName(hash), m);
    return m;
  }
  return null;
}

/** Drop models no open project uses (the MCP server calls this when a project is closed or moved out). */
export function releaseModels(keep: Set<string>): void { for (const [k, m] of [...memory]) if (!keep.has(m.hash)) memory.delete(k); }
export const modelBytes = (hashes?: Iterable<string>) => { const want = hashes ? new Set(hashes) : null; let n = 0; for (const m of memory.values()) if (!want || want.has(m.hash)) n += m.bytes; return n; };

// ── what reading a model will take, before it is read ─────────────────────────────────────────────────────────────
// Measured with scripts/measure-ifc.ts (peak RSS of the server process and its children, synthetic models of 7 MB to
// 1.7 GB and the sample models): see docs/4d-tiles-contract.md, "Memory". The estimate is the measured peak plus a margin.
/** Server-side peak while the STEP pass builds the index: about the file's size for a model of a few hundred MB (the
 *  pass's garbage between its collections), then INDEX_PER_BYTE of each byte past it (the live index is a quarter of
 *  the file; the pass collects every 128 MB read), whichever is less, plus INDEX_FIXED (the code it loads). */
export const INDEX_PER_BYTE = 0.4, INDEX_KNEE = 256 * 1048576, INDEX_FIXED = 160 * 1048576; // fixed: 160 MB, the most a 42 MB model took on Linux (Node 24.14.0) past its own size
/** The index worker's own Node runtime (indexWorker.ts): the tree of processes counts while the index is built, before any geometry process runs. */
// (measured in a fresh process on Linux: the worker's runtime and the tree of processes took 17 MB more on Node 24.14.0 than the 64 MB first set on Node 22)
export const INDEX_WORKER_FIXED = 96 * 1048576;
export const indexNeed = (bytes: number) => Math.round(Math.min(bytes, bytes * INDEX_PER_BYTE + INDEX_KNEE) + INDEX_FIXED);
/** A geometry run's peak (web-ifc's WebAssembly memory, the file's bytes, the meshes) per byte of IFC it meshes, and its
 *  fixed part (Node and web-ifc themselves). */
export const MESH_PER_BYTE = 3.8, MESH_FIXED = 330 * 1048576;
/** The smallest chunk a model is cut into to fit the memory left (smaller ones repeat the shared definitions too often). */
export const MIN_CHUNK = 16 * 1048576;

export interface LoadNeeds {
  /** bytes the index takes while it is built (0 when it is cached) */
  index: number;
  /** bytes a geometry run takes at its peak (0 without geometry, or when the tiles are cached) */
  mesh: number;
  /** IFC bytes per geometry run that fit: the default chunk, or smaller when the memory left is short */
  chunkBytes: number;
  total: number;
}
const meshNeed = (bytes: number) => Math.round(bytes * MESH_PER_BYTE + MESH_FIXED);

/** What reading the IFC at path needs, given the memory free for it: the index (unless cached), and one geometry run on
 *  a chunk sized to what is left (never more than SCHEDULECRAFT_GEOM_CHUNK_MB, never less than MIN_CHUNK). */
/** chunkBytes: the chunk size asked for (that of chunks kept from an earlier meshing), else the default, made smaller to fit free. */
export function loadNeeds(path: string, o: { geometry?: boolean; free?: number; hash?: string; chunkBytes?: number } = {}): LoadNeeds {
  const size = existsSync(path) ? statSync(path).size : 0;
  // a Revit file is made into an IFC first, by rvt-rs in its own process (revitNeed); reading and meshing the IFC it
  // makes is sized from that IFC (loadNeeds on it, once it is made)
  if (isRevit(path)) { const index = revitNeed(size); return { index, mesh: 0, chunkBytes: 0, total: index }; }
  // a SYNCHRO project likewise, in the 4D reader's process, its heap held to what it needs (synchroNeed: from the size of its geometry tables)
  if (isSynchro(path)) { const index = synchroNeed(path).total; return { index, mesh: 0, chunkBytes: 0, total: index }; }
  // a Navisworks model is read as it is, by its own process (its model trees as objects, a model at a time; the geometry
  // a stream at a time), then its index is held here: both, from the sizes of its sections (navisworksNeed)
  if (isNavisworks(path)) { const n = navisworksNeed(path, o.geometry !== false); return { index: n.index, mesh: n.reader, chunkBytes: 0, total: n.index + n.reader }; }
  const base = o.hash ? join(cacheDir(), cacheName(o.hash)) : null;
  const indexCached = !!(base && (memory.has(cacheName(o.hash!)) || existsSync(`${base}.ndjson`)));
  const tilesCached = !!(base && readManifest(`${base}.tiles`));
  const index = indexCached ? 0 : indexNeed(size);
  if (o.geometry === false || tilesCached) { const idx = index ? index + INDEX_WORKER_FIXED : 0; return { index: idx, mesh: 0, chunkBytes: 0, total: idx }; }
  let chunk = o.chunkBytes ?? Math.min(size, chunkBytesOf());
  if (o.free != null && o.chunkBytes == null) {
    // what fits beside the index (the index stays in memory while the runs go)
    const room = o.free - index - MESH_FIXED;
    const fits = Math.floor(room / MESH_PER_BYTE);
    if (fits < chunk) chunk = Math.max(Math.min(size, MIN_CHUNK), fits);
  }
  const mesh = meshNeed(chunk);
  return { index, mesh, chunkBytes: chunk, total: index + mesh };
}
/** The bytes loadNeeds would reserve with no memory limit (the default chunk). */
export function loadEstimate(path: string, o: { geometry?: boolean } = {}): number { return loadNeeds(path, o).total; }

// ── the disk cache (OS temp folder unless SCHEDULECRAFT_MODEL_CACHE): a cached model not used for more than 24 hours is deleted
// ("used" = the touch above, on every use). There is NO size limit: a cache of any size loses nothing that was used within
// 24 hours. Checked at most once an hour. The superseded/ folder (older formats, set aside) follows the same 24 hours.
//
// WHY 24 HOURS: it is the owner's own choice (Ashraf, 2026-11-11): he wants AGGRESSIVE cleaning, so the cache holds only
// what is in use now. The number is arbitrary by his own word, not derived from anything. This is the BACKUP to the main
// rule (the agent is told to delete what it no longer needs). It replaced "14 days, and the oldest first over 10 GB".
// If asked why it is 24 hours: because he wanted aggressive cleaning; change the number here if he wants it otherwise.
// AGREED LIMIT (owner, 2026-11-11): 24 hours — a cached model not used for longer is deleted (the check runs at most once an hour: also agreed, harmless) — why: the owner wants aggressive cleaning — arbitrary by agreement (his own word); replaces 14 days / 10 GB.
export const UNUSED_HOURS = 24;
const UNUSED_MS = UNUSED_HOURS * 3_600_000;
const touchConversion = (base: string) => { const now = new Date(); for (const x of ['.ifc', '.json']) try { utimesSync(`${base}${x}`, now, now); } catch { /* not there */ } };
const touch = (base: string) => { const now = new Date(); for (const x of ['.ndjson', '.geom', '.tiles/manifest.json', '.tiles', '.nw.json', '.chunks']) try { utimesSync(`${base}${x}`, now, now); } catch { /* not there */ } };
let pruned = 0;
const retried = new Set<string>();

export function pruneCache(now = Date.now()): number {
  if (now - pruned < 3_600_000) return 0;   // AGREED LIMIT (owner, 2026-11-11): once an hour — how often the clean looks — why: each thing goes 24 to 25 hours after its last use — arbitrary by agreement, harmless. `pruned` starts at 0: the first load of a process prunes (a process that loads no model prunes nothing: the platform's hourly sweep covers the server)
  pruned = now;
  const dir = cacheDir();
  let removed = 0;
  const goes = (p: string): boolean => { try { return now - statSync(p).mtimeMs > UNUSED_MS; } catch { return false; } };
  for (const f of readdirSync(dir).filter((f) => /\.(json|ndjson|geom|glb|tiles|ifc|chunks)$/.test(f))) {
    const p = join(dir, f);
    try { if (goes(p)) { rmSync(p, { recursive: true, force: true }); removed++; } } catch { /* in use */ }
  }
  // what was set aside (older formats) goes on the same 24 hours: it is never read again, only kept a while
  const old = join(dir, SUPERSEDED);
  for (const f of existsSync(old) ? readdirSync(old) : []) {
    const p = join(old, f);
    try { if (goes(p)) { rmSync(p, { recursive: true, force: true }); removed++; } } catch { /* in use */ }
  }
  return removed;
}
/** Bytes of the model's display tiles. */
export const tilesSize = (m: Model) => (m.tiles ? readManifest(m.tiles)?.bytes ?? 0 : 0);
export { readIndex, writeIndex };
