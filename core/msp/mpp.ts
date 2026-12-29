// Microsoft Project .mpp and Asta Powerproject .pp files read without Microsoft Project or Asta: MPXJ (LGPL-2.1+, mpxj/ beside the program; the
// repository's .cache/mpxj, filled by scripts/mpxj-files.mjs) turns the file into Microsoft Project XML in a Java process
// of its own, and ScheduleCraft reads that XML as it reads any (mspdi.ts): every element of every task, resource,
// assignment and calendar, as the file has it. Java: SCHEDULECRAFT_JAVA, else the runtime shipped in mpxj/jre/<os>-<arch>/,
// else the machine's own. MPXJ reads .mpp and .pp (item 61); it writes neither (save as Microsoft Project XML, which Project opens, or as
// P6 XML or Microsoft Project XML, which Asta imports).
import { envNumber } from '../env.ts';
import { spawn } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedMs } from '../bim/heartbeat.mjs';
import { externalWatch, StuckError, treeCpuMs, type StuckInfo } from '../bim/liveness.ts';
import { Chunked } from '../xml/p6xml.ts';
import { childTail } from '../bim/jobWorker.ts';

const here = () => { try { return typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url)); } catch { return null; } };
/** The MPXJ folder (lib/ with the jars, jre/ with the runtimes): beside a bundle, else the repository's cache. */
export function mpxjHome(): string | null {
  const explicit = process.env.SCHEDULECRAFT_MPXJ;
  if (explicit) return existsSync(join(explicit, 'lib')) ? explicit : null;
  const h = here();
  if (!h) return null;
  for (const d of [h, join(h, '..'), join(h, '..', '..'), join(h, '..', '..', '..')]) {
    if (existsSync(join(d, 'mpxj', 'lib'))) return join(d, 'mpxj');
    if (existsSync(join(d, '.cache', 'mpxj', 'mpxj-16.10.0.jar'))) return join(d, '.cache', 'mpxj');
  }
  return null;
}
const platformDir = () => `${process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'}-${process.arch}`;
/** The Java that runs MPXJ: SCHEDULECRAFT_JAVA, the shipped runtime for this machine, else "java" (the machine's own). */
export function javaPath(home = mpxjHome()): string {
  if (process.env.SCHEDULECRAFT_JAVA) return process.env.SCHEDULECRAFT_JAVA;
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const shipped = home ? join(home, 'jre', platformDir(), 'bin', exe) : null;
  return shipped && existsSync(shipped) ? shipped : 'java';
}
export const classPath = (home: string) => (existsSync(join(home, 'lib')) ? join(home, 'lib', '*') : join(home, '*'));

/** The .mpp / .pp reader is not here (no MPXJ, or no Java): refused in words, with what to do. */
export class MppReaderMissing extends Error {}

/** A text file read in pieces of about `pieceBytes` (never one string: a document can be larger than the longest string, about 512 MB). A BOM is dropped. */
// AGREED LIMIT (owner, 2026-11-28): 32 MB — the converted XML is read in pieces of this size — why: item 26 rule 5, "Timers, memory, and safety - agreed" — arbitrary by agreement (memory).
export function* readPieces(path: string, pieceBytes = envNumber('SCHEDULECRAFT_XML_CHUNK_BYTES', 32 * 1048576, { whole: true })): Generator<string> {
  const fd = openSync(path, 'r'), dec = new StringDecoder('utf8'), buf = Buffer.alloc(Math.max(1024, pieceBytes));
  try {
    let first = true;
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) {
      let piece = dec.write(buf.subarray(0, n));
      if (first && piece) { piece = piece.replace(/^\uFEFF/, ''); first = false; }
      if (piece) yield piece;
    }
    const rest = dec.end();
    if (rest) yield rest;
  } finally { closeSync(fd); }
}
/** The whole text file in pieces (readPieces). */
export function readChunked(path: string, pieceBytes?: number): Chunked {
  const out = new Chunked();
  for (const piece of readPieces(path, pieceBytes)) out.push(piece);
  return out;
}

/** What the conversion was doing when it was ended, in words: the step, the silence or the bound with its value, what was tried, the alternatives. */
/** The kinds of file MPXJ reads for ScheduleCraft (item 61: Asta Powerproject's .pp beside Microsoft Project's .mpp): the file's name in a sentence,
 *  and where the user turns when ScheduleCraft cannot read it (the file's own program exports a format ScheduleCraft reads). */
export type MpxjKind = 'mpp' | 'pp';
export const MPXJ_KIND: Record<MpxjKind, { file: string; without: string; route: string }> = {
  mpp: { file: 'the .mpp', without: 'an .mpp without Microsoft Project', route: 'open the .mpp in Microsoft Project and save it as Microsoft Project XML (File > Save As > XML), then open that' },
  pp: { file: 'the Asta Powerproject .pp', without: 'an Asta Powerproject .pp without Asta', route: 'open the .pp in Asta Powerproject and export it as P6 XML or Microsoft Project XML, then open that' },
};
export const mppStuck = (stuck: StuckInfo, kind: MpxjKind = 'mpp'): StuckError => new StuckError({ ...stuck, step: `reading ${MPXJ_KIND[kind].file} (MPXJ, in a Java process of its own)` }, {
  what: `The ${kind === 'pp' ? '.pp' : '.mpp'} reader (MPXJ)`, tried: `one conversion of the file to Microsoft Project XML in a Java process of its own; the file was read the one way this installation reads ${MPXJ_KIND[kind].without}`,
  next: `${MPXJ_KIND[kind].route}; or export the schedule from the source tool as XER or XML; or split a very large project`,
});

/** Whether `path` is a SQLite database (an Asta Powerproject .pp of Powerproject 13 on: MPXJ reads it through the sqlite-jdbc driver). */
const isSqliteFile = (path: string): boolean => {
  try { const fd = openSync(path, 'r'); try { const b = Buffer.alloc(16); return readSync(fd, b, 0, 16, 0) === 16 && b.toString('latin1') === 'SQLite format 3\0'; } finally { closeSync(fd); } } catch { return false; }
};
/** Run MPXJ's converter once: `input` to `out` (MPXJ picks the writer by `out`'s extension: .xml Microsoft Project XML, .json its own JSON). */
async function runMpxj(home: string, input: string, out: string, kind: MpxjKind): Promise<void> {
  const name = MPXJ_KIND[kind].file, java = javaPath(home), size = statSync(input).size;
  let stuck: StuckInfo | null = null, text = '';
  const code = await new Promise<number | string>((done) => {
    const child = spawn(java, ['-Dlog4j2.loggerContextFactory=org.apache.logging.log4j.simple.SimpleLoggerContextFactory', '-Djava.awt.headless=true', '-cp', classPath(home), 'org.mpxj.sample.MpxjConvert', input, out], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    // AGREED LIMIT (owner, 2026-11-28): 4,000 characters — a child's error is taken from the last 4,000 characters of its output — why: item 26 rule 5, "Timers, memory, and safety - agreed" — arbitrary by agreement.
    child.stdout.on('data', (d) => { text = childTail(text + d); });
    child.stderr.on('data', (d) => { text = childTail(text + d); });
    // no time limit: alive while the output grows or Java uses the processor (frozen: neither, two windows in a row)
    const stop = externalWatch({ step: `reading ${name} (MPXJ)`, expectMs: expectedMs(size, 'mpxj'), output: () => (existsSync(out) ? statSync(out).size : 0), cpu: () => treeCpuMs(child.pid ?? 0), onStuck: (i) => { stuck = i; child.kill(); } });
    child.on('error', (e) => { stop(); done((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'no-java' : e.message); });
    child.on('close', (c) => { stop(); done(c ?? -1); });
  });
  if (code === 'no-java') throw new MppReaderMissing(`Reading ${name} needs Java, and there is none here (${java}): this installation ships one in mpxj/jre/ for Windows and Linux on x64; elsewhere install a Java runtime (the jars are Java 8 class files) or set SCHEDULECRAFT_JAVA to one.`);
  if (stuck) throw mppStuck(stuck, kind);
  if (code !== 0 || !existsSync(out)) {
    const why = /MPXJException: ([^\n\r]*)|Exception: ([^\n\r]*)/.exec(text);
    throw new Error(`MPXJ could not read ${name.replace(/^the /, 'this ')}: ${(why?.[1] ?? why?.[2] ?? text.trim().split(/\r?\n/).pop() ?? `exit ${code}`).trim()}.`);
  }
}
/** The reader's own parts for `kind` are here: MPXJ, and for a SQLite .pp the sqlite-jdbc driver MPXJ reads it through (a missing driver is this
 *  installation's fault, never the file's). */
function readerHome(path: string, kind: MpxjKind): string {
  const home = mpxjHome(), name = MPXJ_KIND[kind].file;
  if (!home) throw new MppReaderMissing(`The reader of ${name} (MPXJ, in mpxj/ beside the program) is missing from this installation.`);
  if (kind === 'pp' && isSqliteFile(path)) {
    const lib = existsSync(join(home, 'lib')) ? join(home, 'lib') : home;
    if (!readdirSync(lib).some((f) => /^sqlite-jdbc-.*\.jar$/.test(f))) throw new MppReaderMissing(`The reader of ${name} is incomplete in this installation: a .pp of Powerproject 13 on is a SQLite database, and the SQLite driver MPXJ reads it through (sqlite-jdbc, in ${lib}) is missing.`);
  }
  return home;
}

/** The Microsoft Project XML of a .mpp or .pp file (MPXJ in its own process; no time limit: watched for life). Read in pieces, never as one
 *  string. MPXJ tells the file's kind by its content; `kind` is only how the answers name it. */
export async function mppToMspdi(path: string, kind: MpxjKind = 'mpp'): Promise<Chunked> {
  const home = readerHome(path, kind);
  const dir = mkdtempSync(join(tmpdir(), 'schedulecraft-mpp-'));
  // a plain name: Java on Windows reads its arguments in the system code page, which mangles an Arabic or Chinese name
  const input = join(dir, `in.${kind}`), out = join(dir, 'out.xml');
  try {
    copyFileSync(path, input);
    await runMpxj(home, input, out, kind);
    return readChunked(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Each task's Activity ID in an Asta .pp, by its Unique ID: Asta's unique task ID, which Asta itself writes as the P6 Activity ID when it exports
 *  to Primavera. MPXJ reads it (activity_id) but Microsoft Project XML has no place for it, so MPXJ's JSON of the file is read for it. */
export async function astaTaskIds(path: string): Promise<Map<string, string>> {
  const home = readerHome(path, 'pp');
  const dir = mkdtempSync(join(tmpdir(), 'schedulecraft-pp-'));
  const input = join(dir, 'in.pp'), out = join(dir, 'out.json');
  try {
    copyFileSync(path, input);
    await runMpxj(home, input, out, 'pp');
    return jsonTaskIds(readPieces(out)); // (scanned as it is read: the JSON is never held whole)
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
/** "activity_id" by "unique_id" of each object of the top-level "tasks" array of MPXJ's JSON (one line as large as the file: read a piece at a time,
 *  keys and the one string value wanted kept, nothing else). */
export function jsonTaskIds(pieces: Iterable<string>): Map<string, string> {
  const ids = new Map<string, string>(), stack: { arr: boolean; key: string }[] = [];
  let inStr = false, esc = false, keep = false, raw = '', key = '', expectKey = false, scalar = '', uid = '', aid = '';
  const atTask = () => stack.length === 3 && !stack[0].arr && stack[1].arr && stack[1].key === 'tasks' && !stack[2].arr;
  const value = (v: string) => { if (atTask()) { if (key === 'unique_id') uid = v; else if (key === 'activity_id') aid = v; } };
  const endScalar = () => { if (scalar) { value(scalar.trim()); scalar = ''; } };
  for (const piece of pieces) for (const ch of piece) {
    if (inStr) {
      if (esc) { if (keep) raw += ch; esc = false; } else if (ch === '\\') { if (keep) raw += ch; esc = true; } else if (ch === '"') {
        inStr = false;
        if (keep) { const v = JSON.parse(`"${raw}"`) as string; if (expectKey) key = v; else value(v); }
      } else if (keep) raw += ch;
      continue;
    }
    if (ch === '"') { endScalar(); inStr = true; raw = ''; keep = expectKey || (atTask() && key === 'activity_id'); }
    else if (ch === '{') { stack.push({ arr: false, key }); expectKey = true; if (atTask()) { uid = ''; aid = ''; } }
    else if (ch === '}') { endScalar(); if (atTask() && uid && aid) ids.set(uid, aid); stack.pop(); expectKey = false; }
    else if (ch === '[') { stack.push({ arr: true, key }); expectKey = false; }
    else if (ch === ']') { endScalar(); stack.pop(); }
    else if (ch === ':') expectKey = false;
    else if (ch === ',') { endScalar(); expectKey = !!stack.length && !stack[stack.length - 1].arr; }
    else if (ch > ' ') scalar += ch;
  }
  return ids;
}

/** Whether this installation can read .mpp and .pp (MPXJ and a Java). */
export const mppReadable = () => !!mpxjHome();
