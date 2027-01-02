// The 4D rules, one copy for every route that draws the schedule on the model: the viewer page (viewer.ts: the browser, the
// desktop, a headless Chromium) and the server route drawn by Bob (core/bim/bob4d.ts). An element's state on a date follows
// core/bim/sim4d.ts; its look (colour and opacity) the Navisworks task types; a comparison: early blue, on time green, late red.
// Pure: no DOM, no three.js.

export type Role = 'built' | 'removed' | 'temporary';
export type State = 'not_started' | 'in_progress' | 'complete' | 'removed' | 'temporary';
export type Cmp = 'ahead' | 'on_time' | 'late' | 'not_started' | 'complete';
export interface Activity { id: string; name: string; task: string; elements: number; pct: number; critical: boolean; spans: Record<string, [string | null, string | null]> }
/** Per element ordinal (its place in the model index): the link group it belongs to (0 = unlinked, else group + 1). */
export interface Links { count: number; groups: [string, Role][][]; of: string }
export interface Timeline { project: string; name: string; dataDate: string | null; start: string | null; finish: string | null; sources: { name: string; label: string }[]; activities: Activity[]; elements: Links; status: { e: number; status: string; date: string }[] }
export type Growth = 'none' | 'bottom_up' | 'top_down' | 'left_right' | 'right_left';
/** What the rules read of the options (the viewer's own options object, read live). */
export interface RuleOptions { growth?: Growth; lateMeans?: 'start' | 'finish'; modelOnly?: boolean }

export const DAY = 1440;
export const toMin = (s: string | null | undefined): number | null => (s ? Date.parse(`${s.slice(0, 10)}T${s.slice(11, 16) || '00:00'}:00Z`) / 60000 : null);
export const iso = (m: number): string => new Date(m * 60000).toISOString().slice(0, 10);

export const C = { ghost: 0x5a6372, construct: 0x2c9a4a, demolish: 0xd62728, temporary: 0xe8c547, unlinked: 0x8a93a3, ahead: 0x2a6fdb, on_time: 0x2c9a4a, late: 0xd62728, not_started: 0x7a7f87, complete: 0xb8c0cc, highlight: 0xff8c00 };
/** A look: colour and opacity (0 = not drawn, below 0.5 = drawn see-through). */
export type Look = [number, number];
export const L: Record<string, Look> = {
  not_started: [C.ghost, 0.06], unlinked: [C.unlinked, 0.18], in_progress: [C.construct, 1], demolishing: [C.demolish, 1], temporary: [C.temporary, 1], complete: [C.complete, 1], removed: [C.complete, 0],
  ahead: [C.ahead, 1], on_time: [C.on_time, 1], late: [C.late, 1], cmp_not_started: [C.not_started, 0.12], highlight: [C.highlight, 1],
};
/** The legend of a pane, as the viewer draws it: [label, colour]. */
export const legendOf = (compare: boolean): [string, number][] => compare
  ? [['ahead', C.ahead], ['on time', C.on_time], ['late', C.late], ['not started', C.not_started], ['complete', C.complete]]
  : [['under construction', C.construct], ['complete', C.complete], ['being removed', C.demolish], ['temporary', C.temporary], ['not started', C.ghost]];

export function stateAt([s, f]: [number | null, number | null], role: Role, at: number): State {
  if (s == null || at < s) return 'not_started';
  const done = f != null && at >= f;
  if (role === 'removed') return done ? 'removed' : 'in_progress';
  if (role === 'temporary') return done ? 'removed' : 'temporary';
  return done ? 'complete' : 'in_progress';
}
const RANK: Record<State, number> = { not_started: 0, in_progress: 1, complete: 2, removed: 3, temporary: 1 };
const b64 = (s: string): Uint8Array => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };

/** The rules over one timeline. `opt` is read live (the viewer changes it in place); setTimeline takes new links or dates. */
export class Rules {
  tl!: Timeline;
  groupOf: Uint32Array = new Uint32Array(0);
  readonly opt: RuleOptions;
  readonly statusBy = new Map<number, { status: string; at: number }[]>();
  /** growth within a task: the element's place along the chosen direction among the task's elements (0..1); task -> rank by ordinal (NaN: not the task's) */
  readonly growthRank = new Map<string, Float32Array>();
  private actById = new Map<string, Activity>();
  constructor(tl: Timeline, opt: RuleOptions) { this.opt = opt; this.setTimeline(tl); }

  setTimeline(tl: Timeline): void {
    this.tl = tl;
    this.actById = new Map(tl.activities.map((a) => [a.task, a]));
    const u = b64(tl.elements.of || '');
    this.groupOf = u.length ? new Uint32Array(u.buffer, 0, u.length / 4) : new Uint32Array(tl.elements.count);
    this.statusBy.clear();
    for (const s of tl.status) { const at = toMin(s.date); if (at != null) (this.statusBy.get(s.e) ?? this.statusBy.set(s.e, []).get(s.e)!).push({ status: s.status, at }); }
  }
  /** Ranks each task's elements along the growth direction, by their centroids (per ordinal x, y, z: the tiles' own axes, y up). */
  rankGrowth(centroids: Float32Array | null): void {
    this.growthRank.clear();
    const growth = this.opt.growth ?? 'none';
    if (growth === 'none' || !centroids) return;
    const axis = growth === 'left_right' || growth === 'right_left' ? 0 : 1, desc = growth === 'top_down' || growth === 'right_left';
    const byTask = new Map<string, number[]>();
    for (let o = 0; o < this.groupOf.length; o++) { const g = this.groupOf[o]; if (!g) continue; for (const [task] of this.tl.elements.groups[g - 1]) (byTask.get(task) ?? byTask.set(task, []).get(task)!).push(o); }
    for (const [task, list] of byTask) {
      const v = (o: number) => centroids[o * 3 + axis];
      list.sort((a, b) => (desc ? v(b) - v(a) : v(a) - v(b)));
      const r = new Float32Array(this.groupOf.length).fill(Number.NaN);
      list.forEach((o, i) => { r[o] = list.length > 1 ? i / list.length : 0; });
      this.growthRank.set(task, r);
    }
  }
  spanFor(task: string, source: string): [number | null, number | null] { const s = this.actById.get(task)?.spans[source]; return [toMin(s?.[0]), toMin(s?.[1])]; }
  /** An element's state from its links (o: its ordinal, for site status and growth; -1: the group's own state). */
  linkState(links: [string, Role][], source: string, at: number, o: number): State {
    if (o >= 0 && (source === 'actual' || source === 'best')) { let st: string | null = null; for (const x of this.statusBy.get(o) ?? []) if (x.at <= at) st = x.status; if (st === 'installed') return 'complete'; if (st === 'in_progress') return 'in_progress'; if (st === 'not_installed') return 'not_started'; }
    let built: State = 'not_started';
    const growth = this.opt.growth ?? 'none';
    for (const [task, role] of links) {
      const sp = this.spanFor(task, source);
      let s = stateAt(sp, role, at);
      // growth: an in-progress element appears when the task has reached its place along the direction
      if (o >= 0 && s === 'in_progress' && role === 'built' && growth !== 'none' && sp[0] != null && sp[1] != null) { const share = (at - sp[0]) / Math.max(1, sp[1] - sp[0]); const r = this.growthRank.get(task)?.[o]; if (r != null && !Number.isNaN(r) && share < r) s = 'not_started'; }
      if (role !== 'built' && s !== 'not_started') return s;
      if (RANK[s] > RANK[built]) built = s;
    }
    return built;
  }
  lookOf(links: [string, Role][], source: string, at: number, o: number): [Look, State] {
    const s = this.linkState(links, source, at, o);
    const role = links.find(([task]) => stateAt(this.spanFor(task, source), 'built', at) !== 'not_started')?.[1];
    return [s === 'not_started' ? L.not_started : s === 'complete' ? L.complete : s === 'temporary' ? L.temporary : s === 'removed' ? L.removed : role === 'removed' ? L.demolishing : L.in_progress, s];
  }
  compareLook(links: [string, Role][], against: string, at: number, o: number): [Look, Cmp] {
    const r: Record<string, number> = { not_started: 0, in_progress: 1, temporary: 1, complete: 2, removed: 2 };
    const b = r[this.linkState(links, against, at, -1)], c = r[this.linkState(links, 'best', at, o)];
    const k: Cmp = !b && !c ? 'not_started' : b === 2 && c === 2 ? 'complete' : c > b ? 'ahead' : c < b ? (this.opt.lateMeans === 'finish' && b < 2 ? 'on_time' : 'late') : 'on_time';
    return [k === 'complete' ? L.complete : k === 'not_started' ? L.cmp_not_started : L[k], k];
  }
  /** Whether an element needs its own look (site status or growth), not its link group's. */
  ownLook(o: number, g: number): boolean { return g > 0 && (this.statusBy.has(o) || ((this.opt.growth ?? 'none') !== 'none' && this.growthRank.size > 0)); }
  /** One element's look in a pane on a date: what paint gives it. */
  elementLook(o: number, source: string, asCompare: boolean, against: string, at: number): [Look, string] {
    const g = this.groupOf[o] ?? 0;
    if (!g) return this.opt.modelOnly ? [L.complete, 'elements'] : [L.unlinked, 'unlinked'];
    const links = this.tl.elements.groups[g - 1], oo = this.ownLook(o, g) ? o : -1;
    return asCompare ? this.compareLook(links, against, at, oo) : this.lookOf(links, source, at, oo);
  }
  /** Every element's look in one pane on one date, as the viewer paints it: each into `put(ordinal, look, label)`. A pane shows
   *  `source`, or (asCompare) best against `against`. `n` elements from ordinal 0; `own` (optional) also marks an element as its own. */
  paint(source: string, asCompare: boolean, against: string, at: number, n: number, put: (o: number, look: Look, label: string) => void, own?: (o: number) => boolean): void {
    const groups = this.tl.elements.groups;
    const gl8 = groups.map((links) => (asCompare ? this.compareLook(links, against, at, -1) : this.lookOf(links, source, at, -1)));
    for (let o = 0; o < n; o++) {
      const g = this.groupOf[o] ?? 0;
      if (!g) { put(o, this.opt.modelOnly ? L.complete : L.unlinked, this.opt.modelOnly ? 'elements' : 'unlinked'); continue; }
      const [look, s] = own?.(o) || this.ownLook(o, g) ? (asCompare ? this.compareLook(groups[g - 1], against, at, o) : this.lookOf(groups[g - 1], source, at, o)) : gl8[g - 1];
      put(o, look, s);
    }
  }
}
