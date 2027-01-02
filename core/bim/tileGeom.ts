// Element geometry out of the model's display tiles (docs/4d-tiles-contract.md), for the two uses that need elements as
// meshes of their own: save {format: "glb"} (chosen elements, one node each, named) and the 4D render drawn by Bob (the elements
// grouped by how they look through the render, one node a group: core/bim/bob4d.ts). A tile is read the way the viewer reads it
// (viewer4d/viewer.ts addTile): a batch's elements are ranges of its vertices, an instanced mesh is placed once per element with
// its translation, rotation and scale; positions are relative to the node's translation. The tiles' axes are kept (y up, as glTF).
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export interface TileRec { file: string; bytes: number; elements: number; vertices: number; triangles: number; instances: number; bbox: number[] }
export interface TileManifest { elements: number; scale: number; bbox: number[]; tiles: TileRec[] }

interface BatchNode { kind: 'batch'; origin: number[]; pos: Float32Array; idx: Uint32Array; ranges: Uint32Array }
interface InstanceNode { kind: 'instances'; origin: number[]; pos: Float32Array; idx: Uint32Array; ordinals: Uint32Array; T: Float32Array; Q: Float32Array; S: Float32Array }
type TileNode = BatchNode | InstanceNode;

const SIZES: Record<string, number> = { SCALAR: 1, VEC3: 3, VEC4: 4 };
/** One tile's nodes (its buffers copied out, so the tile's bytes can go). */
export function readTile(file: string): TileNode[] {
  const buf = readFileSync(file);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const dv = new DataView(ab);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error(`${file} is not a GLB tile`);
  const jl = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 20, jl)));
  const binAt = 20 + jl + 8;
  const view = (i: number) => json.bufferViews[i];
  const acc = (i: number) => { const a = json.accessors[i], v = view(a.bufferView), n = a.count * SIZES[a.type]; return a.componentType === 5125 ? new Uint32Array(ab.slice(binAt + v.byteOffset, binAt + v.byteOffset + n * 4)) : new Float32Array(ab.slice(binAt + v.byteOffset, binAt + v.byteOffset + n * 4)); };
  const u32 = (i: number) => { const v = view(i); return new Uint32Array(ab.slice(binAt + v.byteOffset, binAt + v.byteOffset + v.byteLength)); };
  const out: TileNode[] = [];
  for (const node of json.nodes) {
    const p6 = node.extras?.p6c;
    const prim = json.meshes[node.mesh].primitives[0];
    const pos = acc(prim.attributes.POSITION) as Float32Array, idx = acc(prim.indices) as Uint32Array;
    const origin = node.translation ?? [0, 0, 0];
    if (p6?.kind === 'instances') {
      const ext = node.extensions.EXT_mesh_gpu_instancing.attributes;
      out.push({ kind: 'instances', origin, pos, idx, ordinals: u32(p6.ordinals), T: acc(ext.TRANSLATION) as Float32Array, Q: acc(ext.ROTATION) as Float32Array, S: acc(ext.SCALE) as Float32Array });
    } else out.push({ kind: 'batch', origin, pos, idx, ranges: u32(p6.ranges) });
  }
  return out;
}

/** A point placed by translation, rotation (a unit quaternion x, y, z, w) and scale, as three.js composes a matrix. */
function place(x: number, y: number, z: number, T: Float32Array, Q: Float32Array, S: Float32Array, k: number, out: number[]): void {
  const sx = x * S[k * 3], sy = y * S[k * 3 + 1], sz = z * S[k * 3 + 2];
  const qx = Q[k * 4], qy = Q[k * 4 + 1], qz = Q[k * 4 + 2], qw = Q[k * 4 + 3];
  // v' = q v q*
  const ix = qw * sx + qy * sz - qz * sy, iy = qw * sy + qz * sx - qx * sz, iz = qw * sz + qx * sy - qy * sx, iw = -qx * sx - qy * sy - qz * sz;
  out[0] = ix * qw + iw * -qx + iy * -qz - iz * -qy + T[k * 3];
  out[1] = iy * qw + iw * -qy + iz * -qx - ix * -qz + T[k * 3 + 1];
  out[2] = iz * qw + iw * -qz + ix * -qy - iy * -qx + T[k * 3 + 2];
}

/** Every element's centroid (per ordinal x, y, z, the tiles' axes), computed as the viewer computes it for growth: the mean of a batch
 *  element's vertices, an instance's mesh-box centre placed; an element in several meshes, their running mean. */
export function tileCentroids(tilesDir: string, m: TileManifest): Float32Array {
  const c = new Float32Array(m.elements * 3), n = new Uint32Array(m.elements);
  const add = (o: number, sx: number, sy: number, sz: number, k: number) => { if (o >= n.length) return; const j = o * 3, had = n[o]; c[j] = (c[j] * had + sx) / (had + k); c[j + 1] = (c[j + 1] * had + sy) / (had + k); c[j + 2] = (c[j + 2] * had + sz) / (had + k); n[o] = had + k; };
  const p = [0, 0, 0];
  for (const t of m.tiles) for (const node of readTile(join(tilesDir, t.file))) {
    const [ox, oy, oz] = node.origin;
    if (node.kind === 'instances') {
      let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity;
      for (let v = 0; v < node.pos.length; v += 3) { lx = Math.min(lx, node.pos[v]); hx = Math.max(hx, node.pos[v]); ly = Math.min(ly, node.pos[v + 1]); hy = Math.max(hy, node.pos[v + 1]); lz = Math.min(lz, node.pos[v + 2]); hz = Math.max(hz, node.pos[v + 2]); }
      for (let k = 0; k < node.ordinals.length; k++) { place((lx + hx) / 2, (ly + hy) / 2, (lz + hz) / 2, node.T, node.Q, node.S, k, p); add(node.ordinals[k], p[0] + ox, p[1] + oy, p[2] + oz, 1); }
    } else {
      for (let r = 0; r < node.ranges.length; r += 3) {
        const o = node.ranges[r], v0 = node.ranges[r + 1], vn = node.ranges[r + 2];
        let sx = 0, sy = 0, sz = 0; for (let v = v0; v < v0 + vn; v++) { sx += node.pos[v * 3]; sy += node.pos[v * 3 + 1]; sz += node.pos[v * 3 + 2]; }
        add(o, sx + ox * vn, sy + oy * vn, sz + oz * vn, vn);
      }
    }
  }
  return c;
}

export interface GroupMesh { name: string; pos: Float32Array; idx: Uint32Array }
/**
 * The elements of each group as one mesh: groupOf[ordinal] is its group (-1: none). Positions are the model's, scaled by the
 * manifest's scale, less `centre` (so float32 keeps a georeferenced model's millimetres). Two passes over the tiles (count, then
 * fill), one tile in memory at a time beside the groups' own arrays.
 */
export function groupMeshes(tilesDir: string, m: TileManifest, groupOf: Int32Array, names: string[], centre: number[], o: { before?: (bytes: number) => void } = {}): GroupMesh[] {
  const G = names.length, nv = new Float64Array(G), nt = new Float64Array(G);
  const scale = m.scale || 1;
  const eachTile = (f: (node: TileNode, vOrd: Int32Array | null) => void) => {
    for (const t of m.tiles) for (const node of readTile(join(tilesDir, t.file))) {
      let vOrd: Int32Array | null = null;
      if (node.kind === 'batch') { vOrd = new Int32Array(node.pos.length / 3).fill(-1); for (let r = 0; r < node.ranges.length; r += 3) vOrd.fill(node.ranges[r], node.ranges[r + 1], node.ranges[r + 1] + node.ranges[r + 2]); }
      f(node, vOrd);
    }
  };
  // pass 1: how much each group holds
  eachTile((node, vOrd) => {
    if (node.kind === 'batch') {
      for (let r = 0; r < node.ranges.length; r += 3) { const g = groupOf[node.ranges[r]] ?? -1; if (g >= 0) nv[g] += node.ranges[r + 2]; }
      for (let t = 0; t < node.idx.length; t += 3) { const o = vOrd![node.idx[t]]; const g = o >= 0 ? groupOf[o] ?? -1 : -1; if (g >= 0) nt[g]++; }
    } else for (const o of node.ordinals) { const g = groupOf[o] ?? -1; if (g >= 0) { nv[g] += node.pos.length / 3; nt[g] += node.idx.length / 3; } }
  });
  // what the meshes will hold (positions and indices, 12 bytes a vertex and 12 a triangle): the caller may refuse it first (its memory budget)
  let vs = 0, ts = 0; for (let g = 0; g < G; g++) { vs += nv[g]; ts += nt[g]; }
  o.before?.(12 * (vs + ts));
  const out: GroupMesh[] = names.map((name, g) => ({ name, pos: new Float32Array(nv[g] * 3), idx: new Uint32Array(nt[g] * 3) }));
  const vAt = new Float64Array(G), tAt = new Float64Array(G);
  const p = [0, 0, 0];
  // pass 2: the vertices (world, scaled, less the centre) and the triangles, renumbered into the group's mesh
  eachTile((node, vOrd) => {
    const [ox, oy, oz] = node.origin;
    if (node.kind === 'batch') {
      const map = new Int32Array(node.pos.length / 3).fill(-1);
      for (let r = 0; r < node.ranges.length; r += 3) {
        const g = groupOf[node.ranges[r]] ?? -1; if (g < 0) continue;
        const v0 = node.ranges[r + 1], vn = node.ranges[r + 2], gm = out[g];
        for (let v = v0; v < v0 + vn; v++) {
          const at = vAt[g]++; map[v] = at;
          gm.pos[at * 3] = (node.pos[v * 3] + ox) * scale - centre[0]; gm.pos[at * 3 + 1] = (node.pos[v * 3 + 1] + oy) * scale - centre[1]; gm.pos[at * 3 + 2] = (node.pos[v * 3 + 2] + oz) * scale - centre[2];
        }
      }
      for (let t = 0; t < node.idx.length; t += 3) {
        const o = vOrd![node.idx[t]]; const g = o >= 0 ? groupOf[o] ?? -1 : -1; if (g < 0) continue;
        const at = tAt[g]++ * 3, gm = out[g];
        gm.idx[at] = map[node.idx[t]]; gm.idx[at + 1] = map[node.idx[t + 1]]; gm.idx[at + 2] = map[node.idx[t + 2]];
      }
    } else {
      const nvm = node.pos.length / 3;
      for (let k = 0; k < node.ordinals.length; k++) {
        const g = groupOf[node.ordinals[k]] ?? -1; if (g < 0) continue;
        const gm = out[g], base = vAt[g];
        for (let v = 0; v < nvm; v++) {
          place(node.pos[v * 3], node.pos[v * 3 + 1], node.pos[v * 3 + 2], node.T, node.Q, node.S, k, p);
          const at = (base + v) * 3;
          gm.pos[at] = (p[0] + ox) * scale - centre[0]; gm.pos[at + 1] = (p[1] + oy) * scale - centre[1]; gm.pos[at + 2] = (p[2] + oz) * scale - centre[2];
        }
        for (let t = 0; t < node.idx.length; t++) gm.idx[tAt[g] * 3 + t] = base + node.idx[t];
        vAt[g] += nvm; tAt[g] += node.idx.length / 3;
      }
    }
  });
  return out;
}

/** A GLB 2.0 of named meshes, one node each (positions float32, indices uint32), as its pieces in order. `translation` (the centre
 *  taken off the positions) is put back on every node, so the file stands where the model stands. A mesh with no triangles is left out. */
export function glbPieces(meshes: GroupMesh[], translation: number[] = [0, 0, 0]): Uint8Array[] {
  const bufferViews: object[] = [], accessors: object[] = [], gmeshes: object[] = [], nodes: object[] = [];
  let at = 0;
  const pieces: Uint8Array[] = [];
  const push = (a: Float32Array | Uint32Array) => { const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); bufferViews.push({ buffer: 0, byteOffset: at, byteLength: b.byteLength }); pieces.push(b); at += b.byteLength; return bufferViews.length - 1; };
  const bounds = (pos: Float32Array) => { const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]; for (let i = 0; i < pos.length; i += 3) for (let c = 0; c < 3; c++) { mn[c] = Math.min(mn[c], pos[i + c]); mx[c] = Math.max(mx[c], pos[i + c]); } return { min: mn, max: mx }; };
  for (const m of meshes.filter((x) => x.idx.length > 0)) {
    const pv = push(m.pos); accessors.push({ bufferView: pv, componentType: 5126, count: m.pos.length / 3, type: 'VEC3', ...bounds(m.pos) });
    const iv = push(m.idx); accessors.push({ bufferView: iv, componentType: 5125, count: m.idx.length, type: 'SCALAR' });
    gmeshes.push({ name: m.name, primitives: [{ attributes: { POSITION: accessors.length - 2 }, indices: accessors.length - 1 }] });
    nodes.push({ name: m.name, mesh: gmeshes.length - 1, ...(translation.some((x) => x !== 0) ? { translation } : {}) });
  }
  const json = { asset: { version: '2.0', generator: 'ScheduleCraft' }, scene: 0, scenes: [{ nodes: nodes.map((_, k) => k) }], nodes, meshes: gmeshes, accessors, bufferViews, buffers: [{ byteLength: at }] };
  let jsonBytes = Buffer.from(JSON.stringify(json));
  const jpad = (4 - (jsonBytes.length % 4)) % 4; jsonBytes = Buffer.concat([jsonBytes, Buffer.alloc(jpad, 0x20)]);
  const bpad = (4 - (at % 4)) % 4;
  const total = 12 + 8 + jsonBytes.length + 8 + at + bpad;
  if (total > GLB_MAX_BYTES) throw new GlbTooLarge(total);
  const head = Buffer.alloc(20); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(total, 8); head.writeUInt32LE(jsonBytes.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
  const binHead = Buffer.alloc(8); binHead.writeUInt32LE(at + bpad, 0); binHead.writeUInt32LE(0x004e4942, 4);
  return [head, jsonBytes, binHead, ...pieces, ...(bpad ? [Buffer.alloc(bpad)] : [])];
}
// AGREED LIMIT (owner, 2027-01-02, DESIGN-RULES rule 1: "a file format's field length" stays, marked, said when hit): 4 GB (2^32 - 1 bytes)
// — the most one GLB holds: glTF 2.0 writes its lengths as 32-bit numbers — why: the format's own limit, refused in words before the
// geometry is read — necessary.
export const GLB_MAX_BYTES = 0xffffffff;
/** A GLB that would be larger than the format holds: what the caller refuses in words. */
export class GlbTooLarge extends Error { readonly bytes: number; constructor(bytes: number) { super(`${(bytes / 1073741824).toFixed(1)} GB of geometry, more than one GLB holds (4 GB: glTF 2.0 writes its lengths as 32-bit numbers)`); this.bytes = bytes; } }
/** glbPieces written to a file (a temporary file of this process: the outputs go through the server's writeOutWith). */
export function writeGlb(file: string, meshes: GroupMesh[], translation: number[] = [0, 0, 0]): void {
  const fd = openSync(file, 'w');
  try { for (const p of glbPieces(meshes, translation)) writeSync(fd, p); } finally { closeSync(fd); }
}
