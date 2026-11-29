// The lookups on the open projects as the desktop app's live server gives them to its embedded agent (main/live-mcp.ts,
// renderer/ai/liveBridge.ts), in the same vocabulary as the engine's tools (item 29.4, owner 2026-11-29: one tool per job): the
// summary with the projects, WBS and dictionaries; an activity with its trace; the activity table with find's filters (and critical:
// critical_path's activities); usage at the data date (earned value, the resources' assignments). Each runs the lookup it always ran.
import type { Db, Row } from '../db.ts';
import type { Ctx } from '../project/ctx.ts';
import { activityTable } from './table.ts';
import { ROWS, TOOLS, runTool, type ToolDef } from './tools.ts';

const def = (name: string) => TOOLS.find((t) => t.name === name)!;
const props = (name: string) => ((def(name).parameters as { properties?: Record<string, unknown> }).properties ?? {});
const without = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const FILTERS = Object.keys(without(props('find_activities'), ['limit', 'offset', 'project']));
/** A section's own arguments: its lookup's, less those the call gives it. */
const sub = (name: string) => without(props(name), ['project', 'activity_id', 'activity_ids']);
/** A section refused refuses the call, its key named (as the lookup refused alone did). */
const refusedAs = (key: string, out: unknown): { error: string } | null => (out && typeof out === 'object' && 'error' in out ? { error: `${key}: ${String((out as { error: unknown }).error)}` } : null);

export const LIVE_LOOKUPS: ToolDef[] = [
  { name: 'project_summary', description: `${def('project_summary').description} With all_projects, wbs or dictionaries, those too, each under its key: all_projects (true, or {text, offset}) — ${def('list_projects').description} wbs (true, or {under, depth, limit, offset}) — ${def('list_wbs').description} dictionaries (true, or {only}) — ${def('list_dictionaries').description}`,
    parameters: { type: 'object', properties: { ...props('project_summary'), all_projects: { type: ['boolean', 'object'], properties: sub('list_projects'), description: 'every project in the database: true, or {text, offset}' }, wbs: { type: ['boolean', 'object'], properties: sub('list_wbs'), description: 'the WBS tree: true, or {under, depth, limit, offset}' }, dictionaries: { type: ['boolean', 'object'], properties: sub('list_dictionaries'), description: 'the names edit operations take: true, or {only}' } } } },
  { name: 'get_activity', description: `${def('get_activity').description} trace (true, or {predecessors, successors, driving_only, max_per_level}): ${def('trace_logic').description} (answered under trace).`,
    parameters: { type: 'object', properties: { ...props('get_activity'), trace: { type: ['boolean', 'object'], properties: sub('trace_logic'), description: 'Trace Logic: true, or {predecessors, successors, driving_only, max_per_level}' } } } },
  { name: 'activity_table', description: `Every activity's computed fields as one compact table (columns, then one array per activity), paged with offset and limit. Filters (the table of the activities they find, sorted by sort, default start): ${FILTERS.join(', ')}; critical: true is on the longest path or critical. Every filter is optional; given together, an activity must meet them all.`,
    parameters: { type: 'object', properties: { ...without(props('find_activities'), ['project']), names: { type: 'boolean', description: 'add each activity’s name and WBS path after its ID' }, project: (props('find_activities') as Record<string, unknown>).project } } },
  { name: 'usage', description: `Units and costs at the data date: of activities (the default) — ${def('earned_value').description} of resources — ${def('resource_summary').description} Per week or month (S-curves, the Resource Usage Profile) is the engine's: export_project, then the p6clone engine's usage on that file.`,
    parameters: { type: 'object', properties: { of: { type: 'string', enum: ['activities', 'resources'] }, period: { type: 'string', enum: ['none', 'week', 'month'], description: 'none (the default here): the totals at the data date' }, ...without(props('resource_summary'), []) } } },
];

/** A live lookup: the lookup(s) it always ran, under the engine's tool's name. */
export function runLiveLookup(name: string, args: Record<string, any>, db: Db, ctx: Ctx<unknown>, projIds: string[], hpd: number): unknown {
  const run = (n: string, a: Record<string | symbol, any>) => runTool(n, a, db, ctx, projIds, hpd, true);
  const project = args.project != null ? { project: args.project } : {};
  switch (name) {
    case 'project_summary': {
      const out = run('project_summary', without(args, ['all_projects', 'wbs', 'dictionaries'])) as Record<string, unknown>;
      if (out && typeof out === 'object' && !('error' in out)) {
        const given = (k: string) => (args[k] && typeof args[k] === 'object' ? args[k] : {});
        const parts: [string, string, Record<string, unknown>][] = [['all_projects', 'list_projects', {}], ['wbs', 'list_wbs', project], ['dictionaries', 'list_dictionaries', project]];
        for (const [key, lookup, from] of parts) {
          if (args[key] == null || args[key] === false) continue;
          const got = run(lookup, { ...from, ...given(key) });
          const refused = refusedAs(key, got);
          if (refused) return refused;
          out[key] = got;
        }
      }
      return out;
    }
    case 'get_activity': {
      const out = run('get_activity', without(args, ['trace'])) as Record<string, unknown>;
      if (args.trace != null && args.trace !== false && out && typeof out === 'object' && !('error' in out)) {
        const got = run('trace_logic', { ...project, ...(args.activity_id != null ? { activity_id: args.activity_id } : {}), ...(args.activity_ids != null ? { activity_ids: args.activity_ids } : {}), ...(typeof args.trace === 'object' ? args.trace : {}) });
        const refused = refusedAs('trace', got);
        if (refused) return refused;
        out.trace = got;
      }
      return out;
    }
    case 'activity_table': {
      const filtered = FILTERS.some((k) => args[k] != null && args[k] !== '');
      let only: Row[] | undefined;
      if (filtered) {
        const f = run('find_activities', { ...Object.fromEntries(FILTERS.map((k) => [k, args[k]])), ...project, [ROWS]: true }) as { rows?: Row[]; error?: string };
        if (f.error) return { error: f.error };
        only = f.rows ?? [];
      }
      // (the Project ID in any case, as the engine reads it; one that names no project is refused, never read as every project)
      const projs = args.project != null ? db.tables.PROJECT?.rows.filter((p) => !p._baseline_of && p.proj_short_name.toLowerCase() === String(args.project).toLowerCase()).map((p) => p.proj_id) ?? [] : projIds;
      if (args.project != null && !projs.length) return { error: `No project "${args.project}" in this database (project_summary {all_projects: true} lists them).` };
      return activityTable(db, projs.length ? projs : null, { offset: args.offset, limit: args.limit, names: args.names === true, hoursPerDay: hpd, ...(only ? { only } : {}) });
    }
    case 'usage': {
      if (args.period === 'week' || args.period === 'month') return { error: 'Usage per week or month is the engine’s: export_project, then the p6clone engine’s usage on that file (of and period as here).' };
      return run(args.of === 'resources' ? 'resource_summary' : 'earned_value', without(args, ['of', 'period']));
    }
  }
  return { error: `No lookup "${name}".` };
}
