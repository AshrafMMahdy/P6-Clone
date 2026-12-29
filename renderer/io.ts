// File-format plumbing shared by wizards and the CLI-like Validate tool.
import { parseXer } from '../core/xer/parse.ts';
import { markBaselines } from '../core/progress/baseline.ts';
import { validateXer } from '../core/xer/validate.ts';
import { checkStoredDates } from '../core/schedule/stored-dates.ts';
import { worst } from '../core/findings.ts';

/** P6 files: also check whether the saved dates are the ones P6 would calculate (skipped when P6 would reject the file). */
const withDateCheck = (db: Db, f: Finding[]): Finding[] => (worst(f) === 'fatal' ? f : [...f, ...checkStoredDates(db)]);
import { writeXer } from '../core/xer/write.ts';
import { p6xmlLossNotes, p6xmlLosses, parseP6Xml, writeP6Xml } from '../core/xml/p6xml.ts';
import { MspSaveRefused, parseMspdi, writeMspdi } from '../core/msp/mspdi.ts';
import { markAsta, ppReadNote } from '../core/msp/asta.ts';
import { parseMpx, writeMpx } from '../core/msp/mpx.ts';
import { decodeText, encodeText, encodingLabel, keepOrChoose, type TextEncodingName } from '../core/encoding.ts';
import type { Db } from '../core/db.ts';
import type { Finding } from '../core/findings.ts';

/** xml = P6 XML (APIBusinessObjects); mspdi = Microsoft Project XML; mpp goes through Microsoft Project (the MCP server: MPXJ); pp = Asta
 *  Powerproject, read only, through MPXJ (item 61). */
export type Format = 'xer' | 'xml' | 'mspdi' | 'mpx' | 'mpp' | 'pp';

export const MSP_FORMATS: Format[] = ['mspdi', 'mpx', 'mpp'];
export const isMspFormat = (f: Format) => MSP_FORMATS.includes(f);
/** Read as Microsoft Project XML: the Microsoft Project formats, and a .pp, which MPXJ turns into Microsoft Project XML. */
export const readAsMsp = (f: Format) => isMspFormat(f) || f === 'pp';

export const FORMAT_INFO: Record<Format, { label: string; ext: string; filter: { name: string; extensions: string[] } }> = {
  xer: { label: 'Primavera PM - (XER)', ext: 'xer', filter: { name: 'Primavera PM (XER)', extensions: ['xer'] } },
  xml: { label: 'Primavera PM/EPPM - (XML)', ext: 'xml', filter: { name: 'Primavera PM/EPPM XML', extensions: ['xml'] } },
  mspdi: { label: 'Microsoft Project XML (*.xml)', ext: 'xml', filter: { name: 'Microsoft Project XML', extensions: ['xml'] } },
  mpx: { label: 'Microsoft Project MPX (*.mpx)', ext: 'mpx', filter: { name: 'Microsoft Project MPX', extensions: ['mpx'] } },
  mpp: { label: 'Microsoft Project (*.mpp) - requires Microsoft Project', ext: 'mpp', filter: { name: 'Microsoft Project (MPP)', extensions: ['mpp'] } },
  pp: { label: 'Asta Powerproject (*.pp) - import only', ext: 'pp', filter: { name: 'Asta Powerproject (PP)', extensions: ['pp'] } },
};

export interface ParsedFile { format: Format; db: Db; findings: Finding[] }

/** Text of an XML file: UTF-16 when it has a UTF-16 byte order mark, else UTF-8. */
function xmlText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * The name of an XML text's root element (without a namespace prefix): the first element after the declaration, comments, processing
 * instructions and a DOCTYPE. One pass over the bytes up to the root, nothing copied: the work is the distance to the root. null: none.
 */
export function xmlRootName(bytes: Uint8Array): string | null {
  const n = bytes.length;
  // a byte order mark is not a letter (UTF-8's three bytes, UTF-16's two)
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff) ? 2 : 0;
  // the letter at the place, and the same moving on (a UTF-16 file's NUL beside each letter is passed over: a tag's own letters are one byte in both); -1 at the end
  const at = (): number => { while (i < n && bytes[i] === 0) i++; return i < n ? bytes[i] : -1; };
  const next = (): number => { const c = at(); if (c >= 0) i++; return c; };
  // `word` taken when the letters from here are it (else the place stays)
  const take = (word: string): boolean => { const from = i; for (let k = 0; k < word.length; k++) if (next() !== word.charCodeAt(k)) { i = from; return false; } return true; };
  // to just after `end`; false when the text ends first
  const skipPast = (end: string): boolean => {
    const L = end.length, last: number[] = [];
    for (let c = next(), seen = 0; c >= 0; c = next()) {
      last[seen++ % L] = c;
      if (seen >= L) { let same = true; for (let k = 0; k < L && same; k++) same = last[(seen - L + k) % L] === end.charCodeAt(k); if (same) return true; }
    }
    return false;
  };
  const space = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
  for (;;) {
    let c = next();
    while (space(c)) c = next();
    if (c !== 0x3c) return null; // (the end, or text where an element should be)
    if (at() === 0x3f) { if (!skipPast('?>')) return null; continue; } // <? … ?>
    if (at() !== 0x21) { // the root element: its name, up to a space, / or >
      let name = '';
      for (let x = at(); x >= 0 && !space(x) && x !== 0x2f && x !== 0x3e; x = at()) { name += String.fromCharCode(x); i++; }
      return name ? name.slice(name.indexOf(':') + 1) : null;
    }
    i++; // <!
    if (take('--')) { if (!skipPast('-->')) return null; continue; }
    // a DOCTYPE: to its closing > outside quotes and outside its [ … ]; a comment or a processing instruction inside is passed whole
    for (let depth = 0, quote = 0; ;) {
      const x = next();
      if (x < 0) return null;
      if (quote) { if (x === quote) quote = 0; }
      else if (x === 0x22 || x === 0x27) quote = x;
      else if (x === 0x5b) depth++;
      else if (x === 0x5d) depth--;
      else if (x === 0x3c && depth > 0) { if (at() === 0x3f ? !skipPast('?>') : take('!--') && !skipPast('-->')) return null; }
      else if (x === 0x3e && depth <= 0) break;
    }
  }
}

/** "SQLite format 3" and its zero: the first bytes of a SQLite database, which an Asta Powerproject .pp (13 onwards) and its .ppb baseline are. */
const SQLITE_HEAD = [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00];
export function detectFormat(name: string, bytes: Uint8Array): Format {
  if (/\.mpp$/i.test(name) || (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0)) return 'mpp';
  if (/\.ppb?$/i.test(name) || SQLITE_HEAD.every((b, i) => bytes[i] === b)) return 'pp';
  if (/\.mpx$/i.test(name)) return 'mpx';
  const head = xmlText(bytes.subarray(0, 4000)).replace(/^﻿/, '').trimStart();
  if (/^MPX[^\w\s]/.test(head)) return 'mpx';
  if (/\.xml$/i.test(name) || head.startsWith('<')) {
    if (head.includes('APIBusinessObjects')) return 'xml';
    if (head.includes('schemas.microsoft.com/project') || /<Project[\s>]/.test(head)) return 'mspdi';
    // Neither in the first 4,000 bytes: the ROOT ELEMENT says which it is, however far in it stands (a long comment or a DOCTYPE before
    // it — a Microsoft Project file so written was read as P6 XML and refused for its root).
    return xmlRootName(bytes) === 'Project' ? 'mspdi' : 'xml';
  }
  return 'xer';
}

/** Parse and validate the way P6's import would. .mpp needs Microsoft Project: use parseFileAsync. */
export function parseFile(name: string, bytes: Uint8Array, format = detectFormat(name, bytes), encoding?: TextEncodingName | 'auto', converted = false): ParsedFile {
  if (format === 'pp') {
    return { format, db: { tables: {} }, findings: [{ severity: 'fatal', code: 'PP_NEEDS_READER', message: 'An Asta Powerproject .pp is read through MPXJ: open it with File > Import > Asta Powerproject.', p6: 'P6 does not import Asta Powerproject files; Asta exports P6 XML and XER.' }] };
  }
  if (format === 'mpp') {
    return { format, db: { tables: {} }, findings: [{ severity: 'fatal', code: 'MPP_NEEDS_PROJECT', message: '.mpp files are converted by Microsoft Project; open it with File > Import > Microsoft Project.', p6: 'P6 imports .mpp only through an installed Microsoft Project.' }] };
  }
  const r = readRaw(bytes, format, encoding, converted);
  return { format, db: r.db, findings: importChecks(r.db, r.findings, format) };
}

/** P6's import checks for a parsed file: XER field lists only apply to XER, saved dates only to P6 files. */
export function importChecks(db: Db, parsed: Finding[], format: Format, dates = true): Finding[] {
  const f = validateXer(db, parsed).filter((x) => format === 'xer' || x.code !== 'MISSING_FIELD');
  return dates && !readAsMsp(format) ? withDateCheck(db, f) : f;
}

/** Parse only (no P6 import checks) for any format but .mpp. Used by parseFile, the CLI and the MCP server. */
/** `converted`: Microsoft Project XML that a converter made of an .mpp (always the format's own representation, see parseMspdi). */
export function readRaw(bytes: Uint8Array, format: Format, encoding?: TextEncodingName | 'auto', converted = false): { db: Db; findings: Finding[] } {
  if (format === 'mpp') throw new Error('.mpp files need Microsoft Project: save them as Microsoft Project XML (or import them in the desktop app).');
  if (format === 'pp') throw new Error('Asta Powerproject .pp files are read through MPXJ: open them with the MCP server\'s open_file or the desktop app\'s File > Import, or export them from Asta as P6 XML or Microsoft Project XML.');
  if (format === 'xml') return parseP6Xml(xmlText(bytes));
  if (format === 'mspdi') return parseMspdi(xmlText(bytes), { converted });
  if (format === 'mpx') return parseMpx(decodeText(bytes, encoding).text);
  const r = parseXer(bytes, { encoding });
  markBaselines(r.db);
  return r;
}

/** ppToXml: the Microsoft Project XML MPXJ makes of a .pp, and Asta's unique task IDs by Unique ID (core/msp/mpp.ts astaTaskIds). */
export interface MppBridge { mppToXml(bytes: Uint8Array): Promise<Uint8Array>; ppToXml?(bytes: Uint8Array): Promise<{ xml: Uint8Array; ids: [string, string][] }> }

/** Like parseFile, but .mpp is first converted to Microsoft Project XML by Microsoft Project (rejects with the bridge error). */
export async function parseFileAsync(name: string, bytes: Uint8Array, format = detectFormat(name, bytes), bridge?: MppBridge, onStage?: (msg: string) => Promise<void>, encoding?: TextEncodingName | 'auto'): Promise<ParsedFile> {
  if (format === 'xer' || format === 'xml') {
    // the same work as parseFile, in stages, so a 100 MB file shows what it is doing instead of freezing
    const stage = onStage ?? (async () => {});
    await stage(`Reading ${(bytes.length / 1048576).toFixed(1)} MB...`);
    const r = format === 'xml' ? parseP6Xml(xmlText(bytes)) : parseXer(bytes, { encoding });
    if (format === 'xer') markBaselines(r.db); // (as the plain reader does: a baseline in an XER is known by the project it is a baseline of)
    await stage(`Checking ${(r.db.tables.TASK?.rows.length ?? 0).toLocaleString()} activities the way P6 would...`);
    const f = importChecks(r.db, r.findings, format, false);
    if (worst(f) === 'fatal') return { format, db: r.db, findings: f };
    await stage('Comparing the saved dates with what P6 would calculate...');
    return { format, db: r.db, findings: [...f, ...checkStoredDates(r.db)] };
  }
  if (format === 'pp') {
    // item 61: Asta Powerproject through MPXJ (the engine's reader, in the desktop app's main process): read as the Microsoft Project XML it makes
    const p = bridge ?? (globalThis as { p6?: MppBridge }).p6;
    if (!p?.ppToXml) throw new Error('This installation has no Asta Powerproject reader (MPXJ): export the schedule from Asta as P6 XML or Microsoft Project XML and import that.');
    const { xml, ids } = await p.ppToXml(bytes);
    const r = parseMspdi(xmlText(xml), { converted: true, source: 'pp', activityIds: new Map(ids) });
    markAsta(r.db);
    return { format: 'pp', db: r.db, findings: importChecks(r.db, [...r.findings, ppReadNote(name)], 'pp') };
  }
  if (format !== 'mpp') return parseFile(name, bytes, format, encoding);
  const b = bridge ?? (globalThis as { p6?: MppBridge }).p6;
  if (!b?.mppToXml) throw new Error('Microsoft Project must be installed to import/export .mpp files (Primavera P6 has the same requirement).');
  const xml = await b.mppToXml(bytes);
  return { ...parseFile(name, xml, 'mspdi', undefined, true), format: 'mpp' };
}

/** File bytes for an export. For 'mpp' this is the Microsoft Project XML that Microsoft Project converts to .mpp. */
/** readAs: the encoding the file was read in, kept for XER / MPX when no encoding is given (and the text fits it). */
export function exportFile(db: Db, format: Format, opts: { version: string; projIds: string[]; encoding?: TextEncodingName | 'auto'; readAs?: TextEncodingName; report?: string[] }): Uint8Array {
  if (format === 'pp') throw new Error('ScheduleCraft does not write Asta Powerproject files (only Asta writes them): export as P6 XML, which Asta imports with its baselines, or as Microsoft Project XML.');
  if (format === 'xml') { opts.report?.push(...p6xmlLossNotes(p6xmlLosses(db, opts.projIds))); return new TextEncoder().encode(writeP6Xml(db, { projIds: opts.projIds, version: opts.version })); }
  if (format === 'mspdi' || format === 'mpp') {
    try { return new TextEncoder().encode(writeMspdi(db, { projIds: opts.projIds, report: opts.report })); }
    catch (e) { if (e instanceof MspSaveRefused) throw new Error(`${e.message} ${e.hint}`); throw e; }
  }
  if (format === 'mpx') {
    const t = writeMpx(db, { projIds: opts.projIds });
    const enc = !opts.encoding || opts.encoding === 'auto' ? keepOrChoose(t, opts.readAs) : opts.encoding;
    if (opts.readAs && enc !== opts.encoding && enc !== opts.readAs) opts.report?.push(`Read as ${encodingLabel(opts.readAs)}, but the text no longer fits it: written as ${encodingLabel(enc)}.`);
    return encodeText(t, enc);
  }
  return writeXer(db, { version: opts.version, projIds: opts.projIds, encoding: opts.encoding, readAs: opts.readAs, report: opts.report });
}

/** Strip Electron's "Error invoking remote method 'x': Error: " prefix from IPC errors. */
export function bridgeMessage(e: unknown): string {
  return String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '');
}

export function findingsText(file: string, f: Finding[]): string {
  const lines = [`Import log for ${file}`, `${new Date().toLocaleString()}`, ''];
  for (const x of f) {
    const where = [x.table, x.row != null ? `row ${x.row}` : '', x.field, x.key ? `key ${x.key}` : ''].filter(Boolean).join(' ');
    lines.push(`[${x.severity.toUpperCase()}] ${x.code}${where ? ` (${where})` : ''}: ${x.message}`, `    P6: ${x.p6}`);
  }
  if (!f.length) lines.push('No problems found.');
  return lines.join('\r\n');
}
