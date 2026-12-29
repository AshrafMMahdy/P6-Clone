// The temporary file of an atomic write: written beside its target, then renamed over it (a crash leaves the old file or the new
// one, never half of one). The writers: mcp/server.ts writeOutWith, core/bim/exchange4dFile.ts.
import { basename, dirname, join } from 'node:path';

/** A file name's length as the system it is written on counts it: Windows in UTF-16 characters, the others (Linux, macOS) in the bytes
 *  of its UTF-8 (an Arabic or Chinese name takes 2 to 3 bytes a character). */
export const fileNameLength = (s: string): number => (process.platform === 'win32' ? s.length : Buffer.byteLength(s));

// 255: the longest file name the file systems hold (NTFS 255 UTF-16 characters, ext4 / APFS 255 bytes) — the machine's own limit,
// not chosen. The temporary name must fit it whenever the target's name does: it keeps the target's name so a leftover is
// recognisable, cut at a character so the whole temporary name fits (the target itself keeps its full name; nobody reads the
// temporary one, so the cut is not said).
const FS_NAME_MAX = 255;

/** "<folder>/.<name>.<mark>.schedulecraft-tmp" for "<folder>/<name>", <name> cut to fit. `mark`: a random hex, after a worker job's tag. */
export function tmpBeside(target: string, mark: string): string {
  const tail = `.${mark}.schedulecraft-tmp`, room = FS_NAME_MAX - fileNameLength('.') - fileNameLength(tail);
  let name = basename(target);
  if (fileNameLength(name) > room) {
    let kept = '';
    for (const c of name) { if (fileNameLength(kept + c) > room) break; kept += c; }
    name = kept;
  }
  return join(dirname(target), `.${name}${tail}`);
}
