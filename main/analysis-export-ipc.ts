// Export… on the analysis panels: asks for a folder, then runs the analysis tool with `export: <folder>` in a child process
// (dist/schedulecraft-mcp-app.cjs, main/analysis-export.ts) on a snapshot of the app's saved database, so a long tool never blocks the window.
// The renderer has saved the database just before (renderer/views/ExportButton.tsx), so the export holds the screen's unsaved edits.
// A panel whose analysis is too heavy for the window (Level resources) runs its tool the same way, without export, and shows the
// tool's answer (analysis:run). One child at a time for the whole app (an export or a run); it can be cancelled (the child's whole
// process tree is ended), and the child is ended when the app quits. Each export has a private temporary folder: the database snapshot the child reads, its working folder and its
// temporary folder (kept work in progress, recovery files); it is removed when the child ends, however it ends. Nobody can resume an
// in-app Export, so nothing is left behind there.
// A run that keeps its work when cancelled (keepWork: Monte Carlo, Crashing, Lint, Optimize) is asked to cancel as an agent's call is
// (a "cancel" line to the child, which cancels the tool): the tool stops at its next step and answers what it did, the child ends by
// itself and the answer is shown. It also sends the tool's progress to the window (analysis:progress). Any other run is ended (its
// process tree) by Cancel and shows that nothing was changed.
import { app, dialog, ipcMain, type BrowserWindow } from 'electron';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExportRequest } from './analysis-export.ts';
import { answerOf, cancelRun, endedAnswer, matchesCancel, makeRunDir, refused, removeLeftBehind, removeRunDir, type ExportAnswer } from './analysis-run-control.ts';
import { WINDOW_HEAP_MB } from './heap.ts';
export type { ExportAnswer };

/** The child's own file, beside this bundle (dist/ in development and in the packaged app). */
const ENTRY = () => join(__dirname, 'schedulecraft-mcp-app.cjs');

/** The export or run that is going: its tool, its child, its private folder, whether it was cancelled, and whether it is an export. */
type Current = { tool: string; id?: string; child: ChildProcess | null; dir: string | null; cancelled: boolean; ended: boolean; exporting: boolean; keepWork: boolean };
let current: Current | null = null;
const busy = (c: Current) => refused('export_busy', `${c.exporting ? 'An export' : 'A run'} of ${c.tool} is already running: wait for it, or cancel it.`);
/** The snapshot of the saved database in the private folder, for the child; false when cancelled meanwhile. */
async function snapshot(mine: Current, dbFile: string): Promise<boolean> {
  mine.dir = makeRunDir(tmpdir(), process.pid);
  await copyFile(dbFile, join(mine.dir, 'database.json'));
  return !mine.cancelled;
}
/** The child gone (ended if it still runs) and the private folder removed, however the export or run ended. */
function end(mine: Current): void {
  if (mine.child) killTree(mine.child);
  if (mine.dir) rmSync(mine.dir, { recursive: true, force: true });
  current = null;
}

/** Ends a process and everything under it (the worker threads are in it; any process it started is in its tree). */
function killTree(child: ChildProcess): void {
  if (child.pid == null || child.exitCode != null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGKILL');
}

function runChild(req: ExportRequest, dir: string, onProgress?: (p: { done: number; total: number; message: string }) => void): Promise<ExportAnswer> {
  const entry = ENTRY();
  if (!existsSync(entry)) return Promise.resolve(refused('export_failed', `The export program is missing (${entry}): build the app again.`));
  return new Promise((resolve) => {
    // -e: process.argv[1] stays empty, so the server module does not start its own stdio server (it does when argv[1] names it)
    // cwd and TEMP: the export's private folder, where a long run keeps its work in progress (Monte Carlo iterations, scenarios)
    // the .mpp reader in the packaged app is the one the schedulecraft engine ships (the repository's .cache/mpxj in development)
    const mpxj = app.isPackaged ? { SCHEDULECRAFT_MPXJ: join(process.resourcesPath, 'whiq-agent', 'engines', 'schedulecraft', 'mpxj') } : {};
    // the child's heap and memory budget are the window's (a project the window holds is not refused here)
    const child = spawn(process.execPath, [`--max-old-space-size=${WINDOW_HEAP_MB}`, '-e', `require(${JSON.stringify(entry)})`], { cwd: dir, env: { ...process.env, ...mpxj, SCHEDULECRAFT_MEM_BUDGET_MB: String(WINDOW_HEAP_MB), ELECTRON_RUN_AS_NODE: '1', TEMP: dir, TMP: dir, TMPDIR: dir }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    if (current) current.child = child;
    // stdout: progress lines ({"progress": ...}), then the answer (the last line)
    const others: string[] = [], err: Buffer[] = [];
    let pending = '';
    const line = (l: string) => {
      if (!l.trim()) return;
      if (l.startsWith('{"progress":')) { try { onProgress?.(JSON.parse(l).progress); } catch { /* a damaged progress line shows nothing */ } return; }
      others.push(l);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (t: string) => { const parts = (pending + t).split('\n'); pending = parts.pop()!; parts.forEach(line); });
    child.stderr.on('data', (b: Buffer) => err.push(b));
    child.on('error', (e) => resolve(refused('export_failed', `The export program could not start: ${e.message}`)));
    child.on('close', (code) => {
      line(pending); pending = '';
      // the answer is the last non-empty line; any other line (a dependency's stray output) is ignored, and said only when there is no answer
      resolve(answerOf(others, code, Buffer.concat(err).toString('utf8')));
    });
    child.stdin.on('error', () => { /* the child ended first: its close says why */ });
    // a run that keeps its work keeps stdin open: a later "cancel" line reaches the child; an export ends it after the request
    if (req.progress) { child.stdin.write(`${JSON.stringify(req)}\n`); if (current?.cancelled) child.stdin.write('cancel\n'); } else child.stdin.end(JSON.stringify(req));
  });
}

/** The files this export wrote in the chosen folder before it was cancelled (the tool's own names, newer than its start). */
function written(folder: string, tool: string, since: number): string[] {
  try { return readdirSync(folder).filter((f) => (f === `${tool}.json` || (f.startsWith(`${tool}-`) && f.endsWith('.csv'))) && statSync(join(folder, f)).mtimeMs >= since); }
  catch { return []; }
}

export function registerAnalysisExport(getWin: () => BrowserWindow | null, dbFile: () => string): void {
  /** null when the folder dialog is cancelled. */
  ipcMain.handle('analysis:export', async (_e, tool: string, args: Record<string, unknown>, hoursPerDay: number, parts?: { scope?: string[]; others?: Record<string, string[]> }): Promise<ExportAnswer | null> => {
    // AGREED LIMIT (owner, 2026-11-28): one export or panel run at a time for the app, said ("A run of <tool> is already running …") — why: item 26 rule 6, "Necessary limits - agreed" — necessary because each run holds a copy of the project in a child process.
    if (current) return busy(current);
    const mine: Current = current = { tool, child: null, dir: null, cancelled: false, ended: false, exporting: true, keepWork: false };
    try {
      const r = await dialog.showOpenDialog(getWin()!, { title: 'Folder for the exported files', properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths[0]) return null;
      const folder = r.filePaths[0], since = Date.now();
      if (!(await snapshot(mine, dbFile()))) return refused('cancelled', `The export of ${tool} was cancelled; nothing was written.`);
      const answer = await runChild({ file: join(mine.dir!, 'database.json'), tool, args: { ...args, export: folder }, hoursPerDay, ...parts }, mine.dir!);
      if (!mine.cancelled) return answer;
      const files = written(folder, tool, since);
      return refused('cancelled', `The export of ${tool} was cancelled.${files.length ? ` Already written in ${folder}: ${files.join(', ')}.` : ' Nothing was written.'}`);
    } catch (e) {
      return refused('export_failed', `The export of ${tool} could not start: ${(e as Error).message}`);
    } finally { end(mine); }
  });
  /** A panel's analysis run as its tool, without export, in the same child on the saved database: the tool's answer (the panel
   *  passes the arguments of a call that changes nothing, as Export does). */
  ipcMain.handle('analysis:run', async (_e, tool: string, args: Record<string, unknown>, hoursPerDay: number, parts?: { scope?: string[]; others?: Record<string, string[]> }, keepWork?: boolean, id?: string): Promise<ExportAnswer> => {
    // AGREED LIMIT (owner, 2026-11-28): one export or panel run at a time for the app, said ("A run of <tool> is already running …") — why: item 26 rule 6, "Necessary limits - agreed" — necessary because each run holds a copy of the project in a child process.
    if (current) return busy(current);
    const mine: Current = current = { tool, id, child: null, dir: null, cancelled: false, ended: false, exporting: false, keepWork: !!keepWork };
    const stopped = () => refused('cancelled', `The ${tool} run was cancelled; nothing was changed.`);
    try {
      if (!(await snapshot(mine, dbFile()))) return stopped();
      const send = (p: { done: number; total: number; message: string }) => getWin()?.webContents.send('analysis:progress', { tool, id, ...p });
      const answer = await runChild({ file: join(mine.dir!, 'database.json'), tool, args, hoursPerDay, ...parts, ...(mine.keepWork ? { progress: true } : {}) }, mine.dir!, mine.keepWork ? send : undefined);
      // a run that keeps its work answers what it did when cancelled: that answer is shown, not a cancellation
      if (mine.ended) return endedAnswer(tool);
      return mine.cancelled && !mine.keepWork ? stopped() : answer;
    } catch (e) {
      return refused('export_failed', `The ${tool} run could not start: ${(e as Error).message}`);
    } finally { end(mine); }
  });
  /** Cancels the running export or run (a run that keeps its work is asked to stop and answers what it did; any other has its child ended, tree
   *  and all). With only, just the run that has that id (a panel's own: another panel's run is never cancelled by it). A second Cancel, while
   *  the first has not stopped the run, ends the child's process tree: the run says it was ended and its work was not kept (analysis-run-control.ts).
   *  One cancelled while its database is still being copied stops before its child starts (snapshot). */
  ipcMain.handle('analysis:cancel', (_e, only?: { id: string }) => {
    if (!current || !matchesCancel(current, only)) return false;
    const c = current;
    cancelRun(c, c.child ? { askToStop: () => { if (!c.child?.stdin?.writable) return false; c.child.stdin.write('cancel\n'); return true; }, end: () => killTree(c.child!) } : null);
    return true;
  });
  // a run that is still going when the app quits: its child ended, and its private folder (the whole database) removed now, not in the
  // close of a child that may never run; a folder that cannot be removed yet is removed by the next start
  app.on('before-quit', () => {
    if (!current) return;
    if (current.child) killTree(current.child);
    if (current.dir) removeRunDir(current.dir); // (a folder that cannot be removed yet: removeLeftBehind removes it at the next start)
  });
  // folders an earlier run of this app left (it quit or crashed mid-run) that no running app owns
  removeLeftBehind(tmpdir());
}
