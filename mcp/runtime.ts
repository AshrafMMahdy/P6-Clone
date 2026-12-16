// MCP server runtime: open projects ("handles") shared by several agents without dead stops.
//  - Unguessable handles for editing; an owner key (returned at open) for save, close and undoing other callers' work.
//  - One call at a time per handle (a queue); a call that would wait too long gets "busy" with a retry time instead
//    of hanging.
//  - Every change is one journal entry tagged with its caller: undo reverts the caller's own last change (refusing
//    only when someone else's later change touched the same items), redo re-applies it.
//  - Memory: projects are admitted against a budget; idle or least recently used projects are moved out to a lossless
//    recovery file and come back by themselves on the next call (nothing is ever discarded).
//  - Long work can run as a job that the agent checks with job_status.
//  - With a root folder, every path is confined to it (symlinks resolved); --automation-read-root / --automation-write-root
//    fence reads (read or write root) and writes (write root) separately, like the craft forks.
//  - Every failure is a ToolError with a code and a next step.
import { envNumber } from '../core/env.ts';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { DataError, stillWorking } from '../core/notes.ts';
import { execFileSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { cwdLost } from '../core/cwd.ts';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { defaultBudgetMb } from '../core/machine.ts';
import { runInNewContext } from 'node:vm';
import { ABSENT, record, recordAsync, rollback, type Journal } from '../core/journal.ts';
import { dbLines, DbReader } from '../core/db-file.ts';
import type { Silence } from '../core/bim/liveness.ts';
import type { Db } from '../core/db.ts';
import type { Format } from '../renderer/io.ts';
import type { TextEncodingName } from '../core/encoding.ts';

// ---------------------------------------------------------------- errors with a way forward
export class ToolError extends Error {
  code: string; hint?: string; retryAfter?: number; data?: Record<string, unknown>;
  constructor(code: string, message: string, hint?: string, extra: { retryAfter?: number; data?: Record<string, unknown> } = {}) {
    super(message); this.code = code; this.hint = hint; this.retryAfter = extra.retryAfter; this.data = extra.data;
  }
}
/** Why a file could not be read, for the `data` of a read failure: cause not_found (ENOENT, ENOTDIR), no_permission (EACCES, EPERM), is_a_folder (EISDIR),
 *  system (any other operating-system error), or damaged (no system error: the bytes were read, or the reader refused them, and are not a readable schedule);
 *  os_code is the system's code when there is one. */
export function readCause(e: unknown): { cause: 'not_found' | 'no_permission' | 'is_a_folder' | 'system' | 'damaged'; os_code?: string } {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code !== 'string' || !/^E[A-Z0-9]+$/.test(code)) return { cause: 'damaged' };
  return { cause: code === 'ENOENT' || code === 'ENOTDIR' ? 'not_found' : code === 'EACCES' || code === 'EPERM' ? 'no_permission' : code === 'EISDIR' ? 'is_a_folder' : 'system', os_code: code };
}
/** A data condition (core/notes.ts DataError) as the refusal it is; any other error as it was. */
export const asRefusal = (e: unknown): unknown => (e instanceof DataError ? new ToolError(e.code, e.message, e.hint) : e);
export const fail = (code: string, message: string, hint?: string, extra?: { retryAfter?: number; data?: Record<string, unknown> }): never => { throw new ToolError(code, message, hint, extra); };

// ---------------------------------------------------------------- configuration
export interface Config {
  root: string | null; readRoot: string | null; writeRoot: string | null; requireOwnerKey: boolean; maxHandles: number; budgetBytes: number; idleMinutes: number;
  memFactor: number; busyWaitMs: number; softTimeoutMs: number; maxResponseChars: number;
  /** Write each changed project to the recovery folder this long after its last change (0: never; the server sets it),
   *  so a crash loses at most that much and a restart brings every handle back. */
  checkpointMs: number;
  /** This process runs the desktop app's own screens (the Export's child process, main/analysis-export.ts), not an agent: the Monte Carlo answer
   *  lists every activity and gives the engine's own whole-day histogram, which the Risks window reads whole. Never set for an MCP server. */
  screens: boolean;
}
/** A setting from the environment (core/env.ts): a mis-set one stops the server from starting and says which. */
const num = (name: string, d: number): number => envNumber(name, d);
export const config: Config = {
  root: null, readRoot: null, writeRoot: null, requireOwnerKey: false,
  // AGREED LIMIT (owner, 2026-11-28, item 26 rule 5): 8 projects open at once (P6CLONE_MAX_HANDLES) — a 9th moves the least recently used idle one out of
  // memory, or is refused in words when all are busy — why: bounds one server's projects beside its memory budget — arbitrary by agreement.
  maxHandles: num('P6CLONE_MAX_HANDLES', 8),
  // The memory budget when none is set: a quarter of the machine (core/machine.ts defaultBudgetMb, its AGREED LIMIT, owner 2026-11-30; it was
  // 3,072 MB); the platform sets it the same way. Work that does not fit is refused in words before it starts; effectiveBudget keeps it under the heap.
  budgetBytes: num('P6CLONE_MEM_BUDGET_MB', defaultBudgetMb()) * 1048576,
  // AGREED LIMIT (owner, 2026-11-28, rule 5): 30 minutes — a project unused that long is moved out of memory and comes back on its next call (said
  // then) — why: memory hygiene for a long-running server — arbitrary by agreement.
  idleMinutes: num('P6CLONE_IDLE_MINUTES', 30),
  memFactor: num('P6CLONE_MEM_FACTOR', 3), // memory per byte of file: a parsed XER takes ~2x, plus undo and schedule work
  // AGREED LIMIT (owner, 2026-11-28, rule 5): 20 s a second call on one project waits for the first, then is answered busy with a retry time —
  // why: no call hangs — arbitrary by agreement.
  busyWaitMs: num('P6CLONE_BUSY_WAIT_MS', 20000),
  // AGREED LIMIT (owner, 2026-11-28, rule 5): 25 s — a call not answered by then becomes a job (the work goes on; job_status gives it) — why: an
  // answer within any client's own time limit — necessary in kind; the number arbitrary by agreement.
  softTimeoutMs: num('P6CLONE_SOFT_TIMEOUT_MS', 25000),
  // AGREED LIMIT (owner, 2026-11-28): 131,072 characters (128 KiB) — an answer longer than this is cut by structure and kept whole in a
  // file the answer names (mcp/answerCap.ts) — why: the platform's own long-result rule (its resultCap.ts RESULT_CAP_CHARS), the same in
  // every engine so that one used without the platform holds the same rule ("Answer Size - Agreed, unify it") — arbitrary by agreement
  // (the platform's number). No setting changes it (it was P6CLONE_MAX_RESPONSE_CHARS, 400,000).
  maxResponseChars: 128 * 1024,
  checkpointMs: 0,
  screens: false,
};
/** What the process can really hold: the budget, but never more than V8's heap limit allows (512 MB of it left for the server's own work): past
 *  the heap the process is ended on the spot, every project in it with it, where past the budget a call is refused in words. Node takes its heap
 *  when it starts (--max-old-space-size): the platform and the desktop start the clone with one above the budget. */
// AGREED LIMIT (owner, 2026-11-28): 512 MB — of V8's heap limit, kept for the server's own work (the budget is held under the rest) — why: item 26 rule 5
// (classified in item 76) — necessary because past the heap the process ends on the spot with every project in it; the refusal names the heap when it binds.
const HEAP_KEPT = 512 * 1048576;
export const effectiveBudget = () => Math.min(config.budgetBytes, getHeapStatistics().heap_size_limit - HEAP_KEPT);
/** The budget as a refusal names it: the setting's figure, or, when V8's heap is what binds, the heap and the setting both (P6CLONE_MEM_BUDGET_MB was never given the lower figure). */
export const budgetWords = (budget: number): string => (budget < config.budgetBytes
  ? `budget of ${mb(budget)} (Node's heap limit of ${mb(getHeapStatistics().heap_size_limit)}, less ${mb(HEAP_KEPT)} for the server's own work, holds it under P6CLONE_MEM_BUDGET_MB's ${mb(config.budgetBytes)})`
  : `budget of ${mb(budget)} (P6CLONE_MEM_BUDGET_MB)`);
/** How to give work more memory than the whole budget: the setting, or the heap when the heap is what binds. */
export const raiseBudget = (budget: number): string => (budget < config.budgetBytes ? 'raise the Node heap (--max-old-space-size)' : 'raise P6CLONE_MEM_BUDGET_MB (and the Node heap with --max-old-space-size)');

// ---------------------------------------------------------------- paths
const real = new Map<string, string>(); // root -> its real path
const made = (dir: string | null | undefined, create: boolean) => {
  if (!dir) return null;
  const d = resolve(dir);
  if (create) mkdirSync(d, { recursive: true });
  real.set(d, existsSync(d) ? realpathSync(d) : d);
  return d;
};
export function setRoot(dir: string | null): void { config.root = made(dir, true); }
/** --automation-read-root / --automation-write-root (the write root is created when missing). */
export function setRoots(read: string | null | undefined, write: string | null | undefined): void { config.readRoot = made(read, false); config.writeRoot = made(write, true); }
/** Where writes go and relative write paths start: the write root, else the storage root. */
export const writeBase = () => config.writeRoot ?? config.root;
/** Whether this server fences the files it reads (a root, or a read root) */
export const readFenced = () => fences('read').length > 0;
const fences = (mode: 'read' | 'write') => (mode === 'write' ? [writeBase()] : config.readRoot || config.writeRoot ? [config.readRoot, writeBase()] : [config.root]).filter((x): x is string => !!x);
/** A path argument, made absolute and kept inside the roots (when there are any), symlinks included. Reading: the read
 *  root or the write root; writing: the write root. A relative path is taken from the write root (reads: from the read
 *  root when the file is there). */
/** A relative path taken from the current directory, unless that folder is gone: then there is nothing to take it from. */
function relativeToCwd(s: string): string {
  const was = cwdLost();
  if (was) fail('bad_input', `"${s}" is a relative path, and the folder this server was started in (${was}) was removed, so there is nothing to take it from.`, 'Give an absolute path (or start the server with --root, and relative paths are taken from there).');
  return resolve(s);
}
/** A count argument (iterations, top, buckets, max_ids, max_changes, max_steps, between.max...): absent (null or undefined) is
 *  undefined, for the caller's documented default; anything else must be a whole number from `min` (0; 1 for an argument that has
 *  no "0 = all"; the tool's own least, as monte_carlo's 10 iterations) up to 2^53 - 1 (the largest a number holds exactly), or it is refused as bad_input naming the argument. NaN, a string,
 *  a negative, a fraction and Infinity are never turned into a default or into "all". */
export function countArg(v: unknown, what: string, o: { min?: number; max?: number; hint?: string } = {}): number | undefined {
  if (v == null) return undefined;
  const min = o.min ?? 0;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= min && (o.max == null || v <= o.max)) return v;
  const shown = typeof v === 'number' ? String(v) : typeof v === 'string' ? JSON.stringify(v) : typeof v;
  return fail('bad_input', `${what} must be a whole number ${o.max != null ? `from ${min} to ${o.max.toLocaleString('en-US')}` : `of ${min} or more`} (got ${shown}).`, o.hint ?? `Pass ${what} as a whole number, or leave it out for the default.`);
}
/** A number argument that need not be whole (days, a tolerance, a percentage, frames a second): absent (null or undefined) is undefined,
 *  for the caller's documented default; anything else must be a finite number within [min, max], or it is refused as bad_input naming
 *  the argument and the range (item 26, owner 2026-11-28: wrong input refused in words — never clamped, floored or read as a default). */
export function numArg(v: unknown, what: string, o: { min?: number; max?: number; above?: number; hint?: string } = {}): number | undefined {
  if (v == null) return undefined;
  const ok = typeof v === 'number' && Number.isFinite(v) && (o.min == null || v >= o.min) && (o.max == null || v <= o.max) && (o.above == null || v > o.above);
  if (ok) return v as number;
  const range = [o.above != null ? `above ${o.above}` : o.min != null ? `${o.min} or more` : '', o.max != null ? `at most ${o.max}` : ''].filter(Boolean).join(' and ');
  const shown = typeof v === 'number' ? String(v) : typeof v === 'string' ? JSON.stringify(v) : typeof v;
  return fail('bad_input', `${what} must be a number${range ? ` ${range}` : ''} (got ${shown}).`, o.hint ?? `Pass ${what} as a number${range ? ` ${range}` : ''}, or leave it out for the default.`);
}
export function pathArg(p: unknown, what = 'path', mode: 'read' | 'write' = 'read'): string {
  if (typeof p !== 'string' || !p.trim()) fail('bad_input', `Give "${what}" (a file path).`, 'Pass the file path as a string.');
  const s = (p as string).trim();
  const base = writeBase();
  const abs = isAbsolute(s) ? resolve(s) : mode === 'read' && config.readRoot && (existsSync(resolve(config.readRoot, s)) || !base) ? resolve(config.readRoot, s) : base ? resolve(base, s) : relativeToCwd(s);
  const fs = fences(mode);
  // a read root alone fences reading; it must not leave writing unfenced
  if (mode === 'write' && !fs.length && config.readRoot) fail('path_outside_root', `"${s}" cannot be written: this server has a read root but no write root.`, 'Start the server with --automation-write-root (or --root) to save files.', { data: { read_root: config.readRoot } });
  if (!fs.length) return abs;
  // resolve the deepest existing part through symlinks, then check it is still inside a root
  let probe = abs, rest = '';
  while (!existsSync(probe) && dirname(probe) !== probe) { rest = join(probe.slice(dirname(probe).length + 1), rest); probe = dirname(probe); }
  const r = join(existsSync(probe) ? realpathSync(probe) : probe, rest);
  if (!fs.some((f) => { const x = real.get(f) ?? f; return r === x || r.startsWith(x + sep); })) {
    const which = config.readRoot || config.writeRoot ? (mode === 'write' ? 'the write root' : 'the read and write roots') : 'the storage root';
    fail('path_outside_root', `"${s}" is outside ${which}.`, `Use a path inside ${which} (relative paths are taken from ${config.writeRoot ? 'the write root' : 'the root'}).`, { data: { root: config.root, read_root: config.readRoot, write_root: writeBase() } });
  }
  return abs;
}
// ---------------------------------------------------------------- recovery folders, owned by liveness
// <root or the temp folder>/.p6clone-recovery/<pid>-<token>/ is this process's: owner.json (pid, start token, the
// process's start time), index.json (handles moved out, and checkpoints of those in memory) and one file per project.
// At start a server adopts every folder whose owner is dead (no such pid, or that pid started at another time: a reused
// pid), by renaming it into adopted/ (atomic: of two servers starting at once, one wins), and the shared index.json of
// servers before v0.1.15 likewise; their handles come back under their old keys. A folder whose owner is alive is never
// touched, and nothing is ever deleted: files are restored or moved only.
const TOKEN = randomBytes(6).toString('hex');
const OWNER = `${process.pid}-${TOKEN}`;
const recoveryBase = () => join(config.root ?? tmpdir(), '.p6clone-recovery');
export const recoveryDir = () => join(recoveryBase(), OWNER);
/** A process's start time as the OS keeps it: Linux /proc/<pid>/stat field 22; Windows the process's CreationDate
 *  (CIM, else wmic, each with a timeout); null where it cannot be read (liveness is then the pid alone). */
function procStart(pid: number): string | null {
  if (process.platform === 'win32') return windowsStart(pid);
  try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] ?? null; } catch { return null; }
}
type Run = (cmd: string, args: string[]) => string;
// AGREED LIMIT (owner, 2026-11-28): 5 s — a system probe (PowerShell, then wmic) reading a recovery folder owner's start time; past it the owner is judged by its pid alone — why: item 26 rule 6, "Necessary limits - agreed" — necessary because a probe must not hang the server; 5 s arbitrary by agreement.
const runCmd: Run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
/** Windows: CreationDate of a process (the same string for its whole life; another process reusing the pid differs). */
export function windowsStart(pid: number, run: Run = runCmd): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') }`]).trim();
    if (out) return `cim:${out}`;
  } catch { /* no PowerShell, or it timed out: wmic */ }
  try {
    const m = /CreationDate=(\S+)/.exec(run('wmic', ['process', 'where', `ProcessId=${pid}`, 'get', 'CreationDate', '/value']));
    if (m) return `wmic:${m[1]}`;
  } catch { /* neither: unknown */ }
  return null;
}
function pidAlive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } }
interface Lock { pid: number; token: string; started: string | null }
/** Start times compare only when read the same way (proc, cim or wmic): read two ways they tell nothing (alive, then). */
const sameKind = (a: string, b: string) => (a.match(/^(cim|wmic):/)?.[1] ?? 'proc') === (b.match(/^(cim|wmic):/)?.[1] ?? 'proc');
export const startsDiffer = (lock: string | null, now: string | null) => lock != null && now != null && sameKind(lock, now) && lock !== now;
const ownerAlive = (l: Lock) => { if (!Number.isInteger(l.pid) || l.pid <= 0 || !pidAlive(l.pid)) return false; return !startsDiffer(l.started, procStart(l.pid)); };
/** My folder, with its owner lock (made on first use). */
function myDir(): string {
  const dir = recoveryDir();
  if (!existsSync(join(dir, 'owner.json'))) {
    mkdirSync(dir, { recursive: true });
    try { writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, token: TOKEN, started: procStart(process.pid) } satisfies Lock), { flag: 'wx' }); } catch { /* there */ }
  }
  return dir;
}
/** What is known of a closed project's file (a .json beside it in closed/): the retention rule reads it. */
interface ClosedMeta { handle: string; path: string | null; dirty: boolean; changedAt: number | null; closedAt: number }
/** Move a closed project's file into my closed/ folder, with what the retention rule needs to know of it. */
function putAside(file: string, meta: Omit<ClosedMeta, 'closedAt'>): void {
  try {
    const d = join(myDir(), 'closed'), to = join(d, `${Date.now()}-${basename(file)}`);
    mkdirSync(d, { recursive: true });
    renameSync(file, to);
    writeFileSync(`${to}.json`, JSON.stringify({ ...meta, closedAt: Date.now() } satisfies ClosedMeta));
  } catch { /* left where it is */ }
}
// AGREED LIMIT (owner, 2026-11-28, rule 5): 7 days — a closed project's recovery copy whose saved file holds every change is deleted that long after
// the close (unsaved work is kept for ever) — why: the copy is redundant once saved — arbitrary by agreement.
const keepDays = () => num('P6CLONE_RECOVERY_KEEP_DAYS', 7);
const mtime = (p: string) => { try { return statSync(p).mtimeMs; } catch { return null; } };
/** Why a closed project's file must stay (unsaved work, or its saved file missing or older than its last change),
 *  or null when the saved file holds it all (then it goes keepDays after the close). */
function mustKeep(m: ClosedMeta | null): string | null {
  if (!m) return 'nothing is known of it';
  if (m.dirty) return 'unsaved changes';
  if (!m.path) return 'never saved to a file';
  const t = mtime(m.path);
  if (t == null) return 'its saved file is missing';
  // (file times run on the kernel's coarse clock, a few ms behind Date.now(), and FAT keeps them to 2 s: 2 s of slack; a change after the save
  // leaves the project dirty anyway)
  // AGREED LIMIT (owner, 2026-11-28): 2 s — slack in judging a saved file older than the project's last change — why: item 26 rule 5 (classified in
  // item 76) — necessary because a file system keeps file times coarser than the clock (FAT to 2 s): without it a file saved at the change reads as older.
  if (m.changedAt != null && t + 2000 < m.changedAt) return 'its saved file is older than its last change';
  return null;
}
const readMeta = (f: string): ClosedMeta | null => { try { return JSON.parse(readFileSync(`${f}.json`, 'utf8')); } catch { return null; } };
const isProjectFile = (n: string) => n.endsWith('.p6db.jsonl');
/** Retention: a closed project's file whose saved file holds every change goes keepDays after the close; anything with
 *  unsaved work, or whose saved file is missing, stays for ever. An adopted folder whose projects have all been taken
 *  out (restored into my folder) goes, and so does an adopted index of servers before v0.1.15 whose files are all
 *  gone from where it lists them. Returns what was removed. */
export function sweepRecovery(now = Date.now()): string[] {
  const gone: string[] = [];
  const closed = join(recoveryDir(), 'closed');
  for (const n of existsSync(closed) ? readdirSync(closed) : []) {
    if (!isProjectFile(n)) continue;
    const f = join(closed, n), m = readMeta(f);
    if (mustKeep(m) != null || now - m!.closedAt < keepDays() * 86400000) continue;
    try { unlinkSync(f); unlinkSync(`${f}.json`); gone.push(f); } catch { /* next time */ }
  }
  const aside = join(recoveryBase(), 'adopted');
  for (const n of existsSync(aside) ? readdirSync(aside) : []) {
    const p = join(aside, n);
    try {
      if (statSync(p).isDirectory()) {
        // empty of projects (and of closed files): its owner lock and index are all that is left
        const left = readdirSync(p).filter((x) => x !== 'owner.json' && x !== 'index.json' && !(x === 'closed' && !readdirSync(join(p, x)).length));
        if (left.length) continue;
        for (const x of ['owner.json', 'index.json']) if (existsSync(join(p, x))) unlinkSync(join(p, x));
        if (existsSync(join(p, 'closed'))) rmdirSync(join(p, 'closed'));
        rmdirSync(p); gone.push(p);
      } else if (n.startsWith('index-before-v0.1.15-')) {
        const j = JSON.parse(readFileSync(p, 'utf8')) as Record<string, Evicted>;
        if (Object.values(j).every((e) => !e?.file || !existsSync(e.file))) { unlinkSync(p); gone.push(p); }
      }
    } catch { /* next time */ }
  }
  return gone;
}
/** server_status: the recovery folder (all servers' and this one's), its size, and every item kept because it holds
 *  unsaved work or its saved file is missing, so nothing is left there unnoticed. */
export function recoveryStatus() {
  const size = (p: string): number => { try { const st = statSync(p); return st.isDirectory() ? readdirSync(p).reduce((a, n) => a + size(join(p, n)), 0) : st.size; } catch { return 0; } };
  const kept: { file: string; project_file: string | null; handle: string | null; why: string; since: string }[] = [];
  const closedDirs = [join(recoveryDir(), 'closed'), ...(existsSync(join(recoveryBase(), 'adopted')) ? readdirSync(join(recoveryBase(), 'adopted')).map((n) => join(recoveryBase(), 'adopted', n, 'closed')) : [])];
  for (const d of closedDirs) for (const n of existsSync(d) ? readdirSync(d) : []) {
    if (!isProjectFile(n)) continue;
    const f = join(d, n), m = readMeta(f), why = mustKeep(m);
    if (why) kept.push({ file: f, project_file: m?.path ?? null, handle: m?.handle ?? null, why, since: new Date(m?.closedAt ?? mtime(f) ?? 0).toISOString() });
  }
  for (const [h, e] of evicted) if (e.dirty) kept.push({ file: e.file, project_file: e.savedTo ?? e.path, handle: h, why: 'unsaved changes (moved out of memory; comes back with its handle)', since: new Date(e.at).toISOString() });
  return { folder: recoveryDir(), all_servers: recoveryBase(), bytes: size(recoveryDir()), bytes_all_servers: size(recoveryBase()), keep_days: keepDays(), kept_unsaved: kept };
}

// ---------------------------------------------------------------- sessions
export interface Change { id: number; label: string; caller: string; j: Journal; after: Map<unknown[], unknown[]>; at: number }
export interface Session {
  handle: string; ownerKey: string; db: Db; path: string | null; format: Format; hpd: number;
  /** the text encoding its XER / MPX file was read in (BOM as read): what save writes when no encoding is given */
  encoding?: TextEncodingName;
  history: Change[]; redo: Map<string, { change: Change; mark: number }[]>; dirty: boolean;
  lastUsed: number; bytes: number; notice?: string; /** the last checkpoint write failed (said once in a notice; WHIQ 4L-13 G8) */ ckFailed?: boolean;
  /** when it last changed (edit, schedule, undo...): a saved file at least this new holds every change */
  changedAt?: number;
  /** the file its last save (of the whole project, leaving no unsaved changes) wrote */
  savedTo?: string;
  /** the keys, with how many rows share each flaw, of what P6 would reject (core/project/integrity.ts) in the project as it was opened: save refuses only what edits added to these or made worse */
  openProblems?: Map<string, number>;
  /** how many changes fell off the start of the undo history (UNDO_DEPTH): the undo that finds none left says so */
  undoDropped?: number;
}
/** adopted: taken over from a server that is gone (its own exit saved its unsaved work already, or it crashed: the
 *  handle brings it back either way), so the save at exit leaves it to the handle */
interface Evicted { file: string; ownerKey: string; path: string | null; format: Format; hpd: number; encoding?: TextEncodingName; at: number; reason: string; dirty: boolean; adopted?: boolean; changedAt?: number; savedTo?: string; openProblems?: [string, number][] | string[] }
export const sessions = new Map<string, Session>();
const evicted = new Map<string, Evicted>();
/** Projects in memory whose state is also on disk (checkpoint): what a restart, or a server after a crash, brings back. */
const checkpoints = new Map<string, Evicted>();
let changeSeq = 0;
const token = (prefix: string, n = 18) => prefix + randomBytes(n).toString('base64url');

export function createSession(db: Db, init: { path: string | null; format: Format; hpd: number; bytes: number; dirty: boolean }): Session {
  admit(init.bytes);
  const s: Session = { handle: token('h_'), ownerKey: token('ok_', 24), db, ...init, history: [], redo: new Map(), lastUsed: Date.now(), ...(init.dirty ? { changedAt: Date.now() } : {}) };
  sessions.set(s.handle, s);
  return s;
}
/** A full garbage collection, on demand: what a big parse or a long page walk left is garbage the heap would keep for a long time (an 8 GB heap limit means no pressure), and it is what makes the
 *  process's memory 2-3 times the project's. V8 hands the freed pages back to the system after it. (No flag at start: gc is exposed at run time.) */
let gcFn: (() => void) | null | undefined;
let heapAfterGc = 0;
export function releaseMemory(): void {
  if (gcFn === undefined) { try { setFlagsFromString('--expose-gc'); gcFn = runInNewContext('gc') as () => void; } catch { gcFn = null; } }
  const trace = process.env.P6CLONE_GC_TRACE ? [process.memoryUsage(), Date.now()] as const : null;
  gcFn?.();
  heapAfterGc = getHeapStatistics().used_heap_size;
  if (trace) { const m = process.memoryUsage(); process.stderr.write(`${Date.now()} gc: heap ${Math.round(trace[0].heapUsed / 1048576)} -> ${Math.round(m.heapUsed / 1048576)} MB, rss ${Math.round(trace[0].rss / 1048576)} -> ${Math.round(m.rss / 1048576)} MB, ${Date.now() - trace[1]} ms\n`); }
}
/** Called as answers are made: when the heap has grown 64 MB since the last full collection (a page walk, a big answer, a parse), one is done as soon as the call in hand has answered. */
export function releaseIfGrown(): void { if (getHeapStatistics().used_heap_size - heapAfterGc > 64 * 1048576) releaseSoon(); }
let releaseQueued = false;
/** The same, once the call in hand has answered (never in the middle of one). */
export function releaseSoon(): void { if (releaseQueued) return; releaseQueued = true; setImmediate(() => { releaseQueued = false; releaseMemory(); }); }
/** A file this big is measured, not estimated, once read (a gc before and after tells what the project holds), and its memory released. */
export const MEASURE_FILE_BYTES = 4 * 1048576;
/** The memory a project holds as it is read: the heap it adds (after a full gc) plus a quarter for undo and schedule work; the estimate stays for files too small to be worth a gc. */
export const heapNow = (): number => { releaseMemory(); return process.memoryUsage().heapUsed; };
export const retainedBytes = (heapBefore: number): number => Math.max(8 * 1048576, Math.round((heapNow() - heapBefore) * 1.25));
export const estimateBytes = (fileBytes: number) => Math.round(fileBytes * config.memFactor) + 8 * 1048576;
/** Memory held outside the projects (4D models shared by projects) and reserved by work in flight (a model being read,
 *  its geometry process): counted in the same budget. */
const counters = new Set<() => number>();
const trimmers = new Set<() => void>();
let reserved = 0;
export function countMemory(count: () => number, trim?: () => void): void { counters.add(count); if (trim) trimmers.add(trim); }
const usedBytes = () => [...sessions.values()].reduce((a, s) => a + s.bytes, 0) + [...counters].reduce((a, f) => a + f(), 0) + reserved + externalUsed;
// A compute worker (compute.ts) sees one project: the main thread's other holdings are told to it (externalUsed), what it reserves is told
// back (reserveNotice) so the main thread counts it against the budget while the job runs, and it never moves a project out (evictable).
let externalUsed = 0, evictable = true, reserveNotice: ((delta: number) => void) | null = null;
export const workerBudget = (o: { externalUsed: number; notice: (delta: number) => void }): void => { externalUsed = o.externalUsed; evictable = false; reserveNotice = o.notice; };
/** Count (or stop counting) memory a worker holds, on the main thread, against the budget. */
export const adjustReserved = (delta: number): void => { reserved += delta; };
export const usedMemory = (): number => usedBytes();
/** The budget not taken by projects, models and work in flight. */
export const freeMemory = () => effectiveBudget() - usedBytes();
/** Reserve memory for work that is not a project (refused like a file that does not fit); call the result to release.
 *  `what` names the work in the refusal ("Monte Carlo on this project"), `hint` says what else the caller can do. */
export function reserveMemory(bytes: number, what?: string, hint?: string, keep?: string): () => void {
  admit(bytes, keep, what, hint, false);
  reserved += bytes; reserveNotice?.(bytes);
  let done = false;
  return () => { if (!done) { done = true; reserved -= bytes; reserveNotice?.(-bytes); } };
}

/** Make room for a project or a call: refuse only when even moving every idle project out would not be enough. The
 *  refusal says what holds the memory, and asks to retry only when work in flight will give some back. */
/** project: room for a new project (a slot as well as memory); a reservation for work (reserveMemory) needs memory only,
 *  so it never moves a project out, or is refused, because the slots are full. */
export function admit(bytes: number, keep?: string, what = 'This file', hint?: string, project = true): void {
  const budget = effectiveBudget();
  const byAge = () => !evictable ? [] : [...sessions.values()].filter((s) => s.handle !== keep && !busy.has(s.handle)).sort((a, b) => a.lastUsed - b.lastUsed);
  const full = () => project && sessions.size >= config.maxHandles;
  while ((full() || usedBytes() + bytes > budget) && byAge().length) { evict(byAge()[0], 'memory'); for (const t of trimmers) t(); }
  if (usedBytes() + bytes > budget) for (const t of trimmers) t();
  if (full()) fail('handle_limit', `All ${config.maxHandles} project slots are busy right now.`, 'Retry shortly, or close a project you no longer need.', { retryAfter: 5 });
  if (usedBytes() + bytes <= budget) return;
  const projects = [...sessions.values()].reduce((a, s) => a + s.bytes, 0), models = [...counters].reduce((a, f) => a + f(), 0);
  const running = reserved > 0 || [...busy].some((h) => h !== keep); // the call asking is not one to wait for
  const held = [`${sessions.size} project${sessions.size === 1 ? '' : 's'} in memory: ${mb(projects)}`, ...(models ? [`4D models: ${mb(models)}`] : []), ...(reserved ? [`calls running: ${mb(reserved)}`] : [])].join('; ');
  const next = bytes > budget ? `It needs more than the whole memory budget: ${hint ? `${hint}, or ` : ''}${raiseBudget(budget)}.`
    : running ? `Retry when the running calls have finished (they give their memory back); idle projects are moved out automatically.${hint ? ` Or: ${hint}.` : ''}`
      : `${hint ? `${hint}; or ` : ''}close a project (close) or a 4D model you no longer need: what is in memory is in use by this call's project.`;
  fail('memory_budget', `${what} needs about ${mb(bytes)} of memory, and ${mb(Math.max(0, budget - usedBytes()))} of the ${budgetWords(budget)} is free (${held}).`, next,
    { ...(running ? { retryAfter: 10 } : {}), data: { needed_mb: Math.round(bytes / 1048576), free_mb: Math.round(Math.max(0, budget - usedBytes()) / 1048576), budget_mb: Math.round(budget / 1048576) } });
}
const mb = (b: number) => `${Math.round(b / 1048576)} MB`;
/** A project grown by a call (an LOB plan adds thousands of activities): its memory counted again, as an XER of about
 *  250 bytes a row would be (L-9); room is made by moving idle projects out, and it is counted even when none is made. */
export function regrow(s: Session): void {
  const est = estimateBytes(Object.values(s.db.tables).reduce((n, t) => n + t.rows.length, 0) * 250);
  if (est <= s.bytes) return;
  try { admit(est - s.bytes, s.handle); } catch { /* counted anyway: the next file to open waits for room */ }
  s.bytes = est;
}

/** Move a project out of memory into a lossless recovery file; it comes back on its next call. */
export function evict(s: Session, reason: string): string {
  const file = writeProject(s);
  evicted.set(s.handle, entryOf(s, file, reason));
  checkpoints.delete(s.handle);
  sessions.delete(s.handle);
  saveIndex();
  return file;
}
const entryOf = (s: Session, file: string, reason: string): Evicted => ({ file, ownerKey: s.ownerKey, path: s.path, format: s.format, hpd: s.hpd, encoding: s.encoding, at: Date.now(), reason, dirty: s.dirty, ...(s.changedAt ? { changedAt: s.changedAt } : {}), ...(s.savedTo ? { savedTo: s.savedTo } : {}), ...(s.openProblems ? { openProblems: [...s.openProblems] } : {}) });
/** A project's lossless file in my folder, written beside and then renamed over the last one. */
function writeProject(s: Session): string {
  const file = join(myDir(), `${s.handle}.p6db.jsonl`), tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
  // line by line: a big project's file is larger than the longest possible string
  const fd = openSync(tmp, 'w');
  // (a project's lines are megabytes of text each, and nothing frees them until the heap is collected: written like this a 68 MB XER's checkpoint, two seconds after it was opened, took
  // the process from 380 to 660 MB; so the line is written as it is (no copy with the newline), and a collection is done every 32 MB)
  let since = 0;
  try { for (const l of dbLines(s.db, null)) { writeSync(fd, l); writeSync(fd, '\n'); since += l.length; if (since > 32e6) { since = 0; releaseMemory(); } } } finally { closeSync(fd); }
  renameSync(tmp, file);
  return file;
}
/** Write a project in memory to the recovery folder now (a checkpoint): a restart or a crash then loses nothing of it. */
export function checkpoint(s: Session): void {
  if (!sessions.has(s.handle)) return;
  try { checkpoints.set(s.handle, entryOf(s, writeProject(s), 'restart')); saveIndex(); if (s.ckFailed) { s.ckFailed = undefined; s.notice = `${s.notice ? `${s.notice} ` : ''}The recovery copy of this project is being written again (it had failed); a restart now loses nothing of it.`; } }
  catch (e) {
    // WHIQ 4L-13 (G8): said once, in the next answer for this project (a full disk was silent, and a restart then lost the work
    // since the last good copy); the next change tries again.
    if (!s.ckFailed) { s.ckFailed = true; s.notice = `${s.notice ? `${s.notice} ` : ''}The recovery copy of this project could not be written (${(e as Error).message}): until it is, a restart of the server would lose the changes since the last save. Save the project (save) to keep them.`; }
    process.stderr.write(`P6 Clone: checkpoint of ${s.handle} failed: ${(e as Error).message}\n`);
  }
}
const pendingCk = new Map<string, NodeJS.Timeout>();
/** Projects with a change in progress across awaits (changeAsync): their tables are half-way, so no checkpoint then. */
const changing = new Set<string>();
/** After a change: a checkpoint config.checkpointMs after the project's last change. A project busy with a call is
 *  checkpointed too (a long Monte Carlo or LOB plan no longer holds back the save of earlier edits), unless a change is
 *  in progress in it: then the checkpoint waits for the change to end. */
export function scheduleCheckpoint(handle: string): void {
  if (!config.checkpointMs) return;
  clearTimeout(pendingCk.get(handle));
  pendingCk.set(handle, setTimeout(() => { pendingCk.delete(handle); const s = sessions.get(handle); if (s && !changing.has(handle)) checkpoint(s); else if (s) scheduleCheckpoint(handle); }, config.checkpointMs).unref());
}
/** At exit: every project in memory checkpointed, so the next start brings each handle back. */
export function checkpointAll(): void { for (const s of sessions.values()) { clearTimeout(pendingCk.get(s.handle)); checkpoint(s); } }
/** Read a recovery file in pieces (see evict). */
function readDbFile(file: string) {
  const r = new DbReader(), dec = new TextDecoder(), buf = new Uint8Array(1 << 24), fd = openSync(file, 'r');
  let rest = '';
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) {
      const ls = (rest + dec.decode(buf.subarray(0, n), { stream: true })).split('\n');
      rest = ls.pop()!;
      for (const l of ls) r.add(l);
    }
  } finally { closeSync(fd); }
  r.add(rest + dec.decode());
  return r.finish();
}
function saveIndex(): void {
  try { const f = join(myDir(), 'index.json'), tmp = `${f}.tmp`; writeFileSync(tmp, JSON.stringify({ evicted: Object.fromEntries(evicted), checkpoints: Object.fromEntries(checkpoints) })); renameSync(tmp, f); } catch { /* best effort */ }
}
/** The handles of an adopted index (moved from `from` to `to`, or null when the files stayed where they were). */
function adoptIndex(file: string, from: string | null, to: string | null): string[] {
  let j: Record<string, any>;
  try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
  const all: Record<string, Evicted> = j && typeof j.evicted === 'object' ? { ...(j.checkpoints ?? {}), ...j.evicted } : j; // v0.1.16, or a flat list before
  const out: string[] = [];
  for (const [h, e] of Object.entries(all)) {
    if (!e || typeof e.file !== 'string' || sessions.has(h) || evicted.has(h)) continue;
    // WHIQ 4L-13: a recovery folder the host MOVED (copied into a new process's root after a crash) holds paths of where it was:
    // the file is found by the owner folder's name (<…>/.p6clone-recovery/<owner>/<rest>) wherever that folder now sits.
    let at = from && to && e.file.startsWith(from + sep) ? join(to, e.file.slice(from.length + 1)) : e.file;
    if (!existsSync(at) && from && to) {
      const parts = e.file.split(/[\\/]/), k = parts.lastIndexOf(basename(from));
      if (k >= 0 && k < parts.length - 1) at = join(to, ...parts.slice(k + 1));
    }
    if (existsSync(at)) { evicted.set(h, { ...e, file: at, reason: e.reason === 'restart' || !e.reason ? 'restart' : e.reason, adopted: true }); out.push(h); }
  }
  return out;
}
/** At start: take the lock of my folder and adopt what dead owners left (see above). Returns the handles adopted. */
export function adoptRecovery(): string[] {
  const base = recoveryBase();
  myDir();
  const took: string[] = [];
  const aside = join(base, 'adopted');
  let names: string[] = [];
  try { names = readdirSync(base); } catch { return took; }
  for (const name of names) {
    if (name === OWNER || name === 'adopted') continue;
    const dir = join(base, name);
    try { if (!statSync(dir).isDirectory()) continue; } catch { continue; }
    let lock: Lock;
    try { lock = JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')); } catch {
      const m = /^(\d+)-[0-9a-f]{12}$/.exec(name); // a v0.1.15 folder: the pid is in its name
      if (!m) continue;
      lock = { pid: Number(m[1]), token: '', started: null };
    }
    if (ownerAlive(lock)) continue;
    const to = join(aside, `${name}-by-${OWNER}`);
    try { mkdirSync(aside, { recursive: true }); renameSync(dir, to); } catch { continue; } // another server took it first
    took.push(...adoptIndex(join(to, 'index.json'), dir, to));
  }
  // the shared index of servers before v0.1.15 (their files stay where they are, until restored)
  const legacy = join(base, 'index.json');
  if (existsSync(legacy)) { const to = join(aside, `index-before-v0.1.15-by-${OWNER}.json`); try { mkdirSync(aside, { recursive: true }); renameSync(legacy, to); took.push(...adoptIndex(to, null, null)); } catch { /* another server took it */ } }
  saveIndex();
  sweepRecovery();
  return took;
}
/** Kept for callers of earlier versions: adoptRecovery. */
export const loadIndex = (): void => void adoptRecovery();

/** The session behind a handle; a project moved out of memory is brought back (with a notice for the caller). */
export function getSession(h: unknown): Session {
  const handle = String(h ?? '');
  const s = sessions.get(handle);
  if (s) { s.lastUsed = Date.now(); return s; }
  const e = evicted.get(handle);
  if (!e) fail('unknown_handle', handle ? `No open project with handle "${handle}".` : 'Give "handle".', 'Open the file again with open_file (or server_status to see the open handles). Handles come back after a server restart or crash (from the recovery folder) unless the project was closed.');
  const bytes = Math.round(statSync(e!.file).size * 1.5) + 8 * 1048576;
  admit(bytes, handle);
  const { db } = readDbFile(e!.file);
  // a project adopted from a server that is gone moves into my folder (its old folder can then empty and go)
  if (e!.adopted) { const to = join(myDir(), basename(e!.file)); try { renameSync(e!.file, to); e!.file = to; } catch { /* stays where it is */ } }
  const back: Session = { handle, ownerKey: e!.ownerKey, db, path: e!.path, format: e!.format, hpd: e!.hpd, encoding: e!.encoding, history: [], redo: new Map(), dirty: e!.dirty, lastUsed: Date.now(), bytes, ...(e!.changedAt ? { changedAt: e!.changedAt } : {}), ...(e!.savedTo ? { savedTo: e!.savedTo } : {}), ...(e!.openProblems ? { openProblems: new Map(e!.openProblems.map((x) => (typeof x === 'string' ? [x, Number.MAX_SAFE_INTEGER] : x) as [string, number])) } : {}),
    notice: e!.reason === 'restart' ? `The server had restarted (or stopped): this project was restored from ${e!.file}, with the changes it had. Its undo history before that is gone.`
      : `This project had been moved out of memory (${e!.reason === 'idle' ? `idle for ${config.idleMinutes} minutes` : 'to make room'}) and was restored from ${e!.file}. Its undo history before that is gone; nothing else was lost.` };
  sessions.set(handle, back);
  // its file stays, as the checkpoint of the project now in memory (the next checkpoint writes over it)
  evicted.delete(handle); checkpoints.set(handle, { ...e!, reason: 'restart', adopted: false }); saveIndex();
  return back;
}
/** Projects moved out with unsaved changes, read back from their recovery files (for the save at exit). */
export function* unsavedEvicted(): Generator<{ handle: string; path: string | null; hpd: number; encoding?: TextEncodingName; db: Db }> {
  for (const [handle, e] of evicted) if (e.dirty && !e.adopted && existsSync(e.file)) yield { handle, path: e.path, hpd: e.hpd, encoding: e.encoding, db: readDbFile(e.file).db };
}
export const isDirty = (h: string) => sessions.get(h)?.dirty ?? evicted.get(h)?.dirty ?? false;
export function closeSession(s: Session): void {
  // AGREED LIMIT (owner, 2026-11-28): 32 MB — a project this large gives its memory back to the system soon after it is closed — why: item 26 rule 5, "Timers, memory, and safety - agreed" — arbitrary by agreement.
  if (s.bytes >= 32 * 1048576) releaseSoon(); // (a big project's memory goes back to the system)
  sessions.delete(s.handle); clearTimeout(pendingCk.get(s.handle));
  for (const m of [evicted, checkpoints]) { const e = m.get(s.handle); if (e) { putAside(e.file, { handle: s.handle, path: s.savedTo ?? s.path, dirty: s.dirty, changedAt: s.changedAt ?? null }); m.delete(s.handle); } }
  saveIndex();
}
export function forgetEvicted(handle: string): void { for (const m of [evicted, checkpoints]) { const e = m.get(handle); if (e) { putAside(e.file, { handle, path: e.savedTo ?? e.path, dirty: e.dirty, changedAt: e.changedAt ?? null }); m.delete(handle); } } saveIndex(); }
export const evictedList = () => [...evicted].map(([h, e]) => ({ handle: h, file: e.path, recovery_file: e.file, reason: e.reason, unsaved_changes: e.dirty, since: new Date(e.at).toISOString() }));

/** Idle projects leave memory (as hygiene); they return on their next call. */
export function sweepIdle(): void {
  const limit = Date.now() - config.idleMinutes * 60000;
  for (const s of [...sessions.values()]) if (s.lastUsed < limit && !busy.has(s.handle)) evict(s, 'idle');
  sweepRecovery();
}

export function requireOwner(s: Session, key: unknown, what: string): void {
  if (!config.requireOwnerKey && key == null) return;
  if (key == null || key === '') fail('owner_key_required', `${what} needs the project's owner key.`, 'The owner key was returned by open_file / new_project to whoever opened the project; that caller (or the bridge holding it) can do this.');
  if (key !== s.ownerKey) fail('invalid_owner_key', 'That owner key does not belong to this project.', 'Use the owner_key returned when this handle was opened.');
}

// ---------------------------------------------------------------- one call at a time per handle
const tails = new Map<string, Promise<void>>();
const busy = new Set<string>();
export async function exclusive<T>(handle: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = tails.get(handle) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => mine);
  tails.set(handle, tail);
  const ready = await Promise.race([prev.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), config.busyWaitMs).unref?.())]);
  if (!ready) { void prev.then(() => release()); fail('busy', 'Another call on this project is still running.', 'Retry after the suggested wait; calls on one project run one at a time.', { retryAfter: 3 }); }
  busy.add(handle);
  try { return await fn(); } finally { busy.delete(handle); release(); if (tails.get(handle) === tail) tails.delete(handle); }
}

// ---------------------------------------------------------------- changes, undo, redo by caller
export function change<T>(s: Session, caller: string, label: string, fn: (db: Db) => T): T {
  let out!: T;
  const j = record(s.db, (d) => { out = fn(d); });
  const after = new Map([...j.arrays.keys()].map((a) => [a, a.slice()]));
  s.history.push({ id: ++changeSeq, label, caller, j, after, at: Date.now() });
  if (s.history.length > UNDO_DEPTH) { s.history.shift(); s.undoDropped = (s.undoDropped ?? 0) + 1; }
  s.redo.delete(caller);
  s.dirty = true; s.changedAt = Date.now();
  return out;
}
// AGREED LIMIT (owner, 2026-11-28, item 26 rule 5): 100 — the changes of a project undo keeps; an older one is no longer undoable, and the undo that
// finds none left says so — why: each kept change holds a copy of what it changed — arbitrary by agreement.
export const UNDO_DEPTH = 100;
/** change for work that awaits between its steps (progress, cancellation): a cancelled or failed run leaves nothing. */
export async function changeAsync<T>(s: Session, caller: string, label: string, fn: (db: Db) => Promise<T>): Promise<T> {
  let out!: T;
  changing.add(s.handle);
  let j: Awaited<ReturnType<typeof recordAsync>>;
  try { j = await recordAsync(s.db, async (d) => { out = await fn(d); }); } finally { changing.delete(s.handle); }
  const after = new Map([...j.arrays.keys()].map((a) => [a, a.slice()]));
  s.history.push({ id: ++changeSeq, label, caller, j, after, at: Date.now() });
  if (s.history.length > UNDO_DEPTH) { s.history.shift(); s.undoDropped = (s.undoDropped ?? 0) + 1; }
  s.redo.delete(caller);
  s.dirty = true; s.changedAt = Date.now();
  return out;
}
/** Drop the last change if it turned out to be unwanted (e.g. scheduling failed). */
export function dropLast(s: Session): void { const c = s.history.pop(); if (c) rollback(c.j); }

/** Undo one change even when later changes exist, if those did not touch what it touched. */
function revert(c: { j: Journal; after: Map<unknown[], unknown[]> }, later: Change[]): { j: Journal; after: Map<unknown[], unknown[]> } {
  const added = new Set<unknown>();
  for (const [a, before] of c.j.arrays) { const b = new Set(before); for (const x of c.after.get(a) ?? []) if (!b.has(x)) added.add(x); }
  for (const L of later) {
    for (const [o, keys] of c.j.fields) { const lk = L.j.fields.get(o); if (lk) for (let i = 0; i < keys.length; i += 2) if (lk.some((x, n) => n % 2 === 0 && x === keys[i])) fail('undo_conflict', `A later change ("${L.label}" by ${L.caller}) changed the same item.`, 'Undo that change first (with the owner key: any_caller), or make a correcting edit instead.'); }
    for (const o of L.j.fields.keys()) if (added.has(o)) fail('undo_conflict', `A later change ("${L.label}" by ${L.caller}) edited something this change created.`, 'Undo that change first (with the owner key: any_caller), or make a correcting edit instead.');
  }
  if (!later.length) { const j = rollback(c.j); return { j, after: new Map([...j.arrays.keys()].map((a) => [a, a.slice()])) }; }
  const back: Journal = { fields: new Map(), arrays: new Map() };
  for (const [o, keys] of c.j.fields) {
    const m: unknown[] = [], r = o as Record<PropertyKey, unknown>;
    for (let i = 0; i < keys.length; i += 2) {
      const k = keys[i] as PropertyKey, old = keys[i + 1];
      m.push(k, Object.prototype.hasOwnProperty.call(r, k) ? r[k] : ABSENT);
      if (old !== ABSENT) r[k] = old; else delete r[k];
    }
    back.fields.set(o, m);
  }
  const afterOut = new Map<unknown[], unknown[]>();
  for (const [a, before] of c.j.arrays) {
    // sets, not includes(): tables have 100k+ rows
    const now = a.slice(), afterC = new Set(c.after.get(a) ?? []), beforeSet = new Set(before);
    const mine = new Set([...afterC].filter((x) => !beforeSet.has(x)));
    const next = now.filter((x) => !mine.has(x));
    const present = new Set(next);
    before.forEach((x, i) => { if (!afterC.has(x) && !present.has(x)) { next.splice(Math.min(i, next.length), 0, x); present.add(x); } });
    back.arrays.set(a, now);
    a.length = 0; for (const x of next) a.push(x);
    afterOut.set(a, a.slice());
  }
  return { j: back, after: afterOut };
}

export function undo(s: Session, caller: string, anyCaller: boolean): { undone: string | null; by?: string } {
  let i = s.history.length - 1;
  if (!anyCaller) while (i >= 0 && s.history[i].caller !== caller) i--;
  if (i < 0) return { undone: null };
  const c = s.history[i];
  const back = revert(c, s.history.slice(i + 1));
  s.history.splice(i, 1);
  const stack = s.redo.get(c.caller) ?? [];
  stack.push({ change: { ...c, j: back.j, after: back.after }, mark: changeSeq });
  s.redo.set(c.caller, stack);
  s.dirty = true; s.changedAt = Date.now();
  return { undone: c.label, by: c.caller };
}

export function redo(s: Session, caller: string): { redone: string | null } {
  const stack = s.redo.get(caller);
  const r = stack?.pop();
  if (!r) return { redone: null };
  const back = revert(r.change, s.history.filter((h) => h.id > r.mark));
  s.history.push({ id: ++changeSeq, label: r.change.label, caller, j: back.j, after: back.after, at: Date.now() });
  s.dirty = true; s.changedAt = Date.now();
  return { redone: r.change.label };
}

// ---------------------------------------------------------------- jobs (long work the agent checks on)
interface Job { id: string; tool: string; /** the implementation the job runs (tool is the agent's call as shown: "evaluate", "check_schedule {standard: lint}") */ impl?: string; handle?: string; started: number; done?: number; result?: unknown; error?: ToolError | Error; progress?: string; abort?: AbortController; /** a partial answer (cancelled or failed part-way): the job ends with this status and keeps the result */ stopped?: 'cancelled' | 'failed'; settle?: { ok: (r: unknown) => unknown; failed: () => void }; /** the agent was woken once for a silence of this job (noteSilence) */ woke?: boolean; /** the agent asked to be woken again when no progress for ms (job_status wake_after_s), counted from at or the last progress after it */ wakeAfter?: { at: number; ms: number } }
const jobs = new Map<string, Job>();
/** Told when a job starts, moves (its progress) and ends: the stdio front answers job_status from it while the main
 *  thread is busy in a long step (stdio.ts). */
let jobHook: ((id: string, view: ReturnType<typeof jobView> | null) => void) | null = null;
export function onJobChange(f: typeof jobHook): void { jobHook = f; }
/** The job's own pulses for the client (WHIQ 4L-13): its progress as it moves, and its end with its final status, so a caller
 *  is told instead of asking job_status again and again. */
let jobPulse: ((view: ReturnType<typeof jobView>) => void) | null = null;
export function onJobPulse(f: typeof jobPulse): void { jobPulse = f; }
export function startJob(tool: string, handle: string | undefined, p: Promise<unknown>, abort?: AbortController, impl?: string): Job {
  const job: Job = { id: token('job_', 12), tool, ...(impl && impl !== tool ? { impl } : {}), handle, started: Date.now(), abort };
  // progress is set as the work goes (often inside a long synchronous step): each change is passed on at once
  let progress: string | undefined;
  // a progress pulse at the rhythm the server already reports progress at (notifications/progress, 250 ms): Monte Carlo moves
  // its text every iteration, and a pulse per iteration would flood the client; the end pulse is always sent
  let lastPulse = 0;
  // AGREED LIMIT (owner, 2026-11-28): 250 ms — a job's progress pulses at most every 250 ms (the last one always) — why: item 26 rule 5, "Timers, memory, and safety - agreed" — arbitrary by agreement (it only paces the pulses).
  Object.defineProperty(job, 'progress', { enumerable: true, get: () => progress, set: (v: string | undefined) => { const changed = v !== progress; progress = v; jobHook?.(job.id, jobView(job)); const now = Date.now(); if (changed && now - lastPulse >= 250) { lastPulse = now; jobPulse?.(jobView(job)); } } });
  jobs.set(job.id, job);
  jobHook?.(job.id, jobView(job));
  p.then((r) => { job.result = job.settle ? job.settle.ok(r) : r; const st = (r as { partial?: unknown; stopped?: unknown } | null)?.partial === true ? (r as { stopped?: unknown }).stopped : null; if (st === 'cancelled' || st === 'failed') job.stopped = st; }, (e) => { job.error = e; job.settle?.failed(); }).finally(() => {
    job.done = Date.now(); jobHook?.(job.id, null);
    // the end pulse names the status and the error, not the result (job_status gives the whole answer)
    if (jobPulse) { const v = jobView(job) as Record<string, unknown>; const { result: _r, ...end } = v; jobPulse(end as ReturnType<typeof jobView>); }
  });
  return job;
}
/** A window of a job with no progress (liveness.ts watchReport.silence). The agent is woken — a `no_progress` pulse with the facts — ONCE
 *  per job, when the silence first passes the job's own longest gap between progress points, or, before it has shown any (a call that
 *  cannot report progress), the time its step is expected to take (measured rates x this machine). No multiplier: the job's own measured
 *  value. After that only when the agent asks (askWake: job_status wake_after_s). Nothing is stopped: the agent decides. */
export function noteSilence(job: Job, s: Silence): void {
  if (job.done || !jobPulse) return;
  let basis: { kind: 'longest_gap' | 'expected' | 'asked'; ms: number } | null = null;
  if (!job.woke) {
    const rec = s.maxGapMs > 0 ? { kind: 'longest_gap' as const, ms: s.maxGapMs } : s.expectMs > 0 ? { kind: 'expected' as const, ms: s.expectMs } : null;
    if (rec && s.silentMs > rec.ms) { job.woke = true; basis = rec; }
  }
  if (!basis && job.wakeAfter && Date.now() - Math.max(job.wakeAfter.at, s.lastProgressAt) >= job.wakeAfter.ms) { basis = { kind: 'asked', ms: job.wakeAfter.ms }; job.wakeAfter = undefined; }
  if (!basis) return;
  const sec = (ms: number) => Math.round(ms / 1000);
  const v = jobView(job) as Record<string, unknown>;
  const { result: _r, ...view } = v;
  jobPulse({ ...view, event: 'no_progress', no_progress: {
    step: s.step, ...(s.done != null ? { done: s.done } : {}), ...(s.total ? { total: s.total } : {}),
    silent_s: sec(s.silentMs), since: new Date(s.lastProgressAt).toISOString(),
    [basis.kind === 'longest_gap' ? 'longest_gap_before_s' : basis.kind === 'expected' ? 'expected_s' : 'asked_after_s']: sec(basis.ms),
    using_cpu: s.usingCpu, ...(s.cpuMs != null ? { cpu_ms_last_window: Math.round(s.cpuMs) } : {}),
  } } as unknown as ReturnType<typeof jobView>);
}
/** The agent asks to be woken again if the job still shows no progress after `seconds` (counted from now, or from its next progress). */
export function askWake(job: Job, seconds: number): void { if (seconds > 0 && !job.done) job.wakeAfter = { at: Date.now(), ms: seconds * 1000 }; }
export function jobView(job: Job) {
  const base = { job_id: job.id, tool: job.tool, handle: job.handle, running_seconds: Math.round(((job.done ?? Date.now()) - job.started) / 1000) };
  if (!job.done) return { ...base, status: 'running', progress: job.progress, notes: [stillWorking(job.id)] };
  if (job.error) return { ...base, status: job.error instanceof ToolError && job.error.code === 'cancelled' ? 'cancelled' : 'failed', error: job.error instanceof ToolError ? { ...(job.error.data ?? {}), code: job.error.code, reason: job.error.data?.reason ?? job.error.message, next_step: job.error.hint, message: job.error.message, hint: job.error.hint } : { code: 'internal', reason: job.error.message, message: job.error.message } };
  // a run that stopped part-way (cancel, or a failure) and kept its finished work: the status says how it ended, the result is that work
  if (job.stopped) { const r = job.result as { error?: unknown } | null; return { ...base, status: job.stopped, result: job.result, ...(job.stopped === 'failed' && typeof r?.error === 'string' ? { error: { code: 'partial_failure', reason: r.error, message: r.error } } : {}) }; }
  return { ...base, status: 'done', result: job.result };
}
/** What a caller adds to a job's end: its result reshaped, or clean-up when it fails (now, if it already ended). */
export function followJob(id: string, ok: (r: unknown) => unknown, failed: () => void): void {
  const job = jobs.get(id);
  if (!job) return;
  if (!job.done) { job.settle = { ok, failed }; return; }
  if (job.error) failed(); else job.result = ok(job.result);
}
export function getJob(id: unknown): Job {
  const j = jobs.get(String(id ?? ''));
  if (!j) fail('unknown_job', `No job "${id}".`, 'Jobs are kept for an hour after they finish, and a restart of the server forgets them. The job may have finished its change before it was forgotten: call server_status and read the project (its activities, its unsaved_changes) BEFORE starting a changing tool again, so the change is not made twice; a read-only job (a report, an analysis) can simply be run again.');
  return j!;
}
// AGREED LIMIT (owner, 2026-11-28): 1 hour — a finished job's result is kept this long, then forgotten (job_status's description says so; unknown_job names it)
// — why: item 26 rule 5 (classified in item 76) — necessary because the result is held in memory until it is read, and a job nobody reads would hold it for ever.
export function sweepJobs(): void { const limit = Date.now() - 3600000; for (const [id, j] of jobs) if (j.done && j.done < limit) jobs.delete(id); }
export const jobsList = () => [...jobs.values()].map((j) => ({ job_id: j.id, tool: j.tool, handle: j.handle, status: j.done ? (j.error ? 'failed' : j.stopped ?? 'done') : 'running' }));
export const setProgress = (job: Job | undefined, msg: string) => { if (job) job.progress = msg; };

export function status() {
  const m = process.memoryUsage();
  return {
    memory: { rss_bytes: m.rss, rss_mb: Math.round(m.rss / 1048576), heap_used_mb: Math.round(m.heapUsed / 1048576), heap_total_mb: Math.round(m.heapTotal / 1048576), external_mb: Math.round(m.external / 1048576), array_buffers_mb: Math.round(m.arrayBuffers / 1048576), budget_mb: Math.round(effectiveBudget() / 1048576), projects_mb: Math.round(usedBytes() / 1048576), reserved_mb: Math.round(reserved / 1048576), heap_limit_mb: Math.round(getHeapStatistics().heap_size_limit / 1048576) },
    limits: { max_handles: config.maxHandles, idle_minutes: config.idleMinutes, busy_wait_seconds: config.busyWaitMs / 1000, root: config.root, read_root: config.readRoot, write_root: writeBase(), owner_key_required: config.requireOwnerKey },
    open: [...sessions.values()].map((s) => ({ handle: s.handle, file: s.path, projects: (s.db.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of).map((p) => p.proj_short_name), memory_mb: Math.round(s.bytes / 1048576), idle_seconds: Math.round((Date.now() - s.lastUsed) / 1000), busy: busy.has(s.handle), unsaved_changes: s.dirty, changes: s.history.length })),
    moved_out: evictedList(),
    jobs: jobsList(),
  };
}
export const isBusy = (h: string) => busy.has(h);
