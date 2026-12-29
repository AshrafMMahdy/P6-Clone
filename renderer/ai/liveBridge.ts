// The window's side of the open schedule's MCP server (main/live-mcp.ts): it lists the window's tools and runs a
// call the embedded platform agent makes (item 29.5: the engine's vocabulary): the lookups on the open projects; ui, edit and report
// on screen with their cursor, undo and delete prompts (renderer/ai/live.ts); and save, the open project written as a schedule file
// in its working folder for its own schedule tools (the schedulecraft engine's open_file and what reads it).
import { type ToolDef } from '../../core/query/tools.ts';
import { LIVE_LOOKUPS, runLiveLookup } from '../../core/query/liveTools.ts';
import { rows } from '../../core/db.ts';
import { namesCurrency, withCurrency } from '../../core/currency.ts';
import { livePart, liveTools, runLive } from './live.ts';
import { getDb, getUi } from '../store.ts';
import { makeCtx } from '../model.ts';
import { exportFile } from '../io.ts';
import { NEW_XER_NOTE, NEW_XER_VERSION } from '../../core/xer/write.ts';

const AGENT_TOOLS: ToolDef[] = [
  { name: 'save', description: 'Save an open project as a schedule file in this chat\'s working folder (00_INPUTS/), as the engine\u2019s save writes one, for your own schedule tools: then the schedulecraft engine\'s open_file with the returned path, and schedule, check_schedule, monte_carlo and the rest on its handle. format: xer (the default) or p6xml (P6 XML), the engine\u2019s names. project: its Project ID (default: the first open project). Changes nothing in the app.', parameters: { type: 'object', properties: { project: { type: 'string' }, format: { type: 'string', enum: ['xer', 'p6xml'] } } } },
];

async function saveProject(args: Record<string, any>): Promise<unknown> {
  const db = getDb(), open = getUi().openProjects;
  const projects = rows(db, 'PROJECT').filter((p) => !p._baseline_of);
  const p = args.project ? projects.find((x) => x.proj_short_name === String(args.project)) : projects.find((x) => open.includes(x.proj_id));
  if (!p) return { error: args.project ? `No project "${args.project}".` : 'No project is open.' };
  if (args.format != null && args.format !== 'xer' && args.format !== 'p6xml') return { error: `format ${JSON.stringify(args.format)} is not an accepted value. format is one of: xer, p6xml.` };
  const format = args.format === 'p6xml' ? 'xml' : 'xer';
  const notes: string[] = [];
  // the versions the MCP save writes (item 26): an XER keeps the version it was read with, else NEW_XER_VERSION; P6 XML 19.12; each said when used
  const version = format === 'xml' ? '19.12' : db.header?.version || NEW_XER_VERSION;
  notes.push(format === 'xml' ? 'Written as P6 XML version 19.12, the version given when none is asked: a P6 older than 19.12 may refuse it.' : db.header?.version ? `Written as XER ${version}, the version the file was read with.` : NEW_XER_NOTE);
  const bytes = exportFile(db, format, { version, projIds: [p.proj_id], report: notes });
  const r = await window.p6.whiq.saveInput(`${p.proj_short_name}.${format}`, bytes);
  return r.ok ? { path: r.data.path, project: p.proj_short_name, format: format === 'xml' ? 'p6xml' : 'xer', ...(notes.length ? { notes } : {}) } : { error: r.error };
}

/** Each argument a call gave that its tool (or the part of it the call runs) does not take, said in the engine's words (item 26 rule 6,
 *  29.5.1): the part that takes it, if one does, and what the part run takes; a section's own arguments by their section. */
export function unusedNotes(tool: ToolDef, args: Record<string, unknown>): string[] {
  const props = ((tool.parameters as { properties?: Record<string, { properties?: Record<string, unknown> }> }).properties ?? {});
  const part = livePart(tool.name, args);
  const label = part?.label ?? tool.name, takes = part?.takes ?? Object.keys(props);
  const notes: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (!takes.includes(k)) {
      const by = (part?.others ?? []).filter(([, keys]) => keys.includes(k)).map(([l]) => l);
      notes.push(`${k} was not used: ${label} does not take it${by.length ? ` (${by.join(', ')} does)` : ''}. ${label} takes: ${takes.join(', ')}.`);
      continue;
    }
    // a section given as an object: its own arguments (project_summary {wbs: {depth}}, get_activity {trace: {predecessors}})
    const sub = props[k]?.properties;
    if (sub && v && typeof v === 'object' && !Array.isArray(v)) for (const s2 of Object.keys(v)) if (!(s2 in sub)) notes.push(`${k}.${s2} was not used: ${tool.name} {${k}} takes ${Object.keys(sub).join(', ')}.`);
  }
  return notes;
}

export function initLiveBridge(): () => void {
  // the window's tools as offered now (ui lists the menu commands, read from the menu bar when the window started)
  const onScreen = () => liveTools();
  const all = () => [...LIVE_LOOKUPS, ...onScreen(), ...AGENT_TOOLS];
  // "Let it operate the app" (AI settings), read at every list and call: off, the on-screen tools are neither offered nor run
  const operates = async () => (await window.p6.aiGetModels()).actions !== false;
  // calls the main process gave up on (no answer in time): their work is not made (runLive checks before it changes anything)
  const given = new Set<number>();
  const offCancel = window.p6.onLiveCancel((id) => { given.add(id); });
  const offCall = window.p6.onLiveCall(async (id, kind, payload) => {
    try {
      const screenNames = new Set(onScreen().map((t) => t.name));
      if (kind === 'list') return window.p6.liveReply(id, { ok: true, result: (await operates()) ? all() : all().filter((t) => !screenNames.has(t.name)) });
      const { name, args: given0 } = payload as { name: string; args: Record<string, any> };
      const args = given0 && typeof given0 === 'object' && !Array.isArray(given0) ? given0 : {};
      const tool = all().find((t) => t.name === name);
      if (!tool) return window.p6.liveReply(id, { ok: false, error: `No tool "${name}".` });
      if (screenNames.has(name) && !(await operates())) return window.p6.liveReply(id, { ok: true, result: { error: 'Operating the app is turned off (Edit > AI Assistant Settings: "Let it operate the app"). Answer from the read-only tools, or ask the user to turn it on.' } });
      const ui = getUi();
      const result = name === 'save' ? await saveProject(args)
        : screenNames.has(name) ? await runLive(name, args, () => given.has(id))
        : runLiveLookup(name, args, getDb(), makeCtx(getDb(), ui.prefs), ui.openProjects, ui.prefs.hoursPerDay); // days on each activity's own calendar, as the MCP's answers (item 26)
      // (the file's base currency, where an answer gives costs: as the MCP server's answers name it)
      const named = result && typeof result === 'object' && !Array.isArray(result) && !(result as { error?: unknown }).error && namesCurrency(name, args) ? withCurrency(getDb(), result as Record<string, unknown>) : result;
      // an argument the call gave and nothing used is said (29.5.1), beside the answer's own notes
      const unused = unusedNotes(tool, args);
      const out = unused.length && named && typeof named === 'object' && !Array.isArray(named) ? { ...(named as Record<string, unknown>), notes: [...(Array.isArray((named as { notes?: unknown }).notes) ? (named as { notes: string[] }).notes : []), ...unused] } : named;
      window.p6.liveReply(id, { ok: true, result: out });
    } catch (e) {
      window.p6.liveReply(id, { ok: false, error: (e as Error).message });
    }
  });
  return () => { offCall(); offCancel(); };
}
