// The window's side of the open schedule's MCP server (main/live-mcp.ts): it lists the AI panel's tools and runs a
// call the embedded platform agent makes, exactly as the panel runs its own (the lookups on the open projects, and
// the live tools on screen with their cursor, undo and delete prompts). One tool is the agent's only: the open project
// saved as a schedule file in its working folder, for its own schedule tools (the p6clone engine's open_file and what reads it).
import { type ToolDef } from '../../core/query/tools.ts';
import { LIVE_LOOKUPS, runLiveLookup } from '../../core/query/liveTools.ts';
import { rows } from '../../core/db.ts';
import { namesCurrency, withCurrency } from '../../core/currency.ts';
import { LIVE_TOOLS, runLive } from './live.ts';
import { getDb, getUi } from '../store.ts';
import { makeCtx } from '../model.ts';
import { exportFile } from '../io.ts';
import { NEW_XER_NOTE, NEW_XER_VERSION } from '../../core/xer/write.ts';

const AGENT_TOOLS: ToolDef[] = [
  { name: 'export_project', description: 'Save an open project as a schedule file in this chat\'s working folder (00_INPUTS/) for your own schedule tools: then the p6clone engine\'s open_file with the returned path, and schedule, check_schedule, monte_carlo and the rest on its handle. format: xer (default) or xml (P6 XML). project: its Project ID (default: the first open project). Changes nothing in the app.', parameters: { type: 'object', properties: { project: { type: 'string' }, format: { type: 'string', enum: ['xer', 'xml'] } } } },
];

async function exportProject(args: Record<string, any>): Promise<unknown> {
  const db = getDb(), open = getUi().openProjects;
  const projects = rows(db, 'PROJECT').filter((p) => !p._baseline_of);
  const p = args.project ? projects.find((x) => x.proj_short_name === String(args.project)) : projects.find((x) => open.includes(x.proj_id));
  if (!p) return { error: args.project ? `No project "${args.project}".` : 'No project is open.' };
  if (args.format != null && args.format !== 'xer' && args.format !== 'xml') return { error: `Unknown format "${args.format}"; use xer or xml.` };
  const format = args.format === 'xml' ? 'xml' : 'xer';
  const notes: string[] = [];
  // the versions the MCP save writes (item 26): an XER keeps the version it was read with, else NEW_XER_VERSION; P6 XML 19.12; each said when used
  const version = format === 'xml' ? '19.12' : db.header?.version || NEW_XER_VERSION;
  notes.push(format === 'xml' ? 'Written as P6 XML version 19.12, the version given when none is asked: a P6 older than 19.12 may refuse it.' : db.header?.version ? `Written as XER ${version}, the version the file was read with.` : NEW_XER_NOTE);
  const bytes = exportFile(db, format, { version, projIds: [p.proj_id], report: notes });
  const r = await window.p6.whiq.saveInput(`${p.proj_short_name}.${format}`, bytes);
  return r.ok ? { path: r.data.path, project: p.proj_short_name, format, ...(notes.length ? { notes } : {}) } : { error: r.error };
}

/** The Reports window's four on-screen tools as one, as the engine's report is (item 29.4: one tool per job): action list, create, open, run. */
const REPORT_PARTS: Record<string, string> = { list: 'list_reports', create: 'create_report', open: 'open_report', run: 'run_report_dialog' };
const liveDef = (n: string) => LIVE_TOOLS.find((t) => t.name === n)!;
const LIVE_REPORT: ToolDef = {
  name: 'report',
  description: `Reports in the Reports window, on screen. ${Object.entries(REPORT_PARTS).map(([a, n]) => `action "${a}"${a === 'list' ? ' (the default)' : ''}: ${liveDef(n).description}`).join(' ')}`,
  parameters: { type: 'object', properties: { action: { type: 'string', enum: Object.keys(REPORT_PARTS) }, ...Object.assign({}, ...Object.values(REPORT_PARTS).map((n) => (liveDef(n).parameters as { properties?: Record<string, unknown> }).properties ?? {})) } },
};
const ON_SCREEN = [...LIVE_TOOLS.filter((t) => !Object.values(REPORT_PARTS).includes(t.name)), LIVE_REPORT];

export function initLiveBridge(): () => void {
  const all = [...LIVE_LOOKUPS, ...ON_SCREEN, ...AGENT_TOOLS];
  // "Let it operate the app" (AI settings), read at every list and call: off, the on-screen tools are neither offered nor run
  const operates = async () => (await window.p6.aiGetModels()).actions !== false;
  // calls the main process gave up on (no answer in time): their work is not made (runLive checks before it changes anything)
  const given = new Set<number>();
  const offCancel = window.p6.onLiveCancel((id) => { given.add(id); });
  const offCall = window.p6.onLiveCall(async (id, kind, payload) => {
    try {
      if (kind === 'list') return window.p6.liveReply(id, { ok: true, result: (await operates()) ? all : all.filter((t) => !ON_SCREEN.includes(t)) });
      const { name, args } = payload as { name: string; args: Record<string, any> };
      if (!all.some((t) => t.name === name)) return window.p6.liveReply(id, { ok: false, error: `No tool "${name}".` });
      if (ON_SCREEN.some((t) => t.name === name) && !(await operates())) return window.p6.liveReply(id, { ok: true, result: { error: 'Operating the app is turned off (Edit > AI Assistant Settings: "Let it operate the app"). Answer from the read-only tools, or ask the user to turn it on.' } });
      const ui = getUi();
      const result = name === 'export_project' ? await exportProject(args ?? {})
        : name === 'report' && !REPORT_PARTS[String(args?.action ?? 'list')] ? { error: `report: action ${JSON.stringify(args?.action)} is not an accepted value. action is one of: ${Object.keys(REPORT_PARTS).join(', ')}.` }
        : name === 'report' ? await runLive(REPORT_PARTS[String(args?.action ?? 'list')], Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => k !== 'action')), () => given.has(id))
        : LIVE_TOOLS.some((t) => t.name === name) ? await runLive(name, args ?? {}, () => given.has(id)) : runLiveLookup(name, args ?? {}, getDb(), makeCtx(getDb(), ui.prefs), ui.openProjects, ui.prefs.hoursPerDay); // days on each activity's own calendar, as the MCP's answers (item 26)
      // (the file's base currency, where an answer gives costs: as the MCP server's answers name it)
      const named = result && typeof result === 'object' && !Array.isArray(result) && !(result as { error?: unknown }).error && namesCurrency(name, args ?? {}) ? withCurrency(getDb(), result as Record<string, unknown>) : result;
      window.p6.liveReply(id, { ok: true, result: named });
    } catch (e) {
      window.p6.liveReply(id, { ok: false, error: (e as Error).message });
    }
  });
  return () => { offCall(); offCancel(); };
}
