// The tools an agent is given (item 29.4, owner 2026-11-29: "Yes to A and B. Remove all C"): one tool per job. Each runs the engine's own
// implementation of that job (ENGINE_TOOLS in server.ts), chosen by the tool's selector argument, so an answer is the one the job always gave.
// The desktop app's panels call the implementations themselves (callEngineTool), the agent these tools (callTool).
// Removed for the agent, kept for the desktop's panels: tia, windows_analysis, crash_schedule, review, and lint's "platform" profile (their
// guidance moved into the platform's skills). optimize_schedule, the HRM reasoner, was removed too and is the agent's again (owner 2026-11-30,
// item 29.6: "it is like PQ-VAE, it is part of my 'secret sauce'"), without the desktop screens' field_data. Removed everywhere: compute_schedule, schedule_health, synchro_cloud,
// schedule_index, planning_horizon, list_open.

export interface ToolDef { name: string; annotations: { readOnlyHint: boolean; [k: string]: boolean }; description: string; inputSchema: Record<string, unknown>; _meta?: Record<string, unknown> }
type Props = Record<string, Record<string, unknown>>;
/** One job of a tool: the implementation it runs, the selector value that picks it, the arguments of the implementation the agent may not
 *  send (hidden), and how the agent's arguments become the implementation's (rename: agent name → implementation name). */
interface Part { impl: string; value?: string; hide?: string[]; rename?: Record<string, string>; fixed?: Record<string, unknown>; label: string;
  /** the implementation's description as the agent reads it, where it describes what the agent may not use (lint's platform profile) */
  describe?: (d: string) => string;
  /** where an argument the part does not take is another call's: what to send instead (a fixed or hidden argument's way, item 64) */
  steer?: Record<string, string> }
interface Section { key: string; impl: string; label: string; asIs?: boolean }
interface Spec {
  name: string; set: 'core' | 'analysis' | '4d' | 'lob'; lead: string;
  selector?: { key: string; default?: string; text: string };
  parts: Part[];
  /** a custom choice of part (no selector): the part's impl */
  pick?: (a: Record<string, any>) => string;
  /** the arguments pick reads that are no part's own (save's format: the project-file save takes it, the spreadsheet or PDF does not) */
  pickKeys?: string[];
  /** extra calls whose answers are added under their key (project_summary's all_projects, wbs, dictionaries; get_activity's trace) */
  sections?: Section[];
  extra?: Props;
  annotations?: { readOnlyHint: boolean; [k: string]: boolean };
  tail?: string;
  /** a refusal the arguments call for before anything runs (save: a path whose extension names another format than the one asked) */
  check?: (a: Record<string, any>) => string | null;
}

const SKIP = new Set(['handle', 'caller', 'async', 'owner_key']);
/** save's format: as given (any case), else a spreadsheet or a PDF by the path's extension (the project formats the save itself reads from it). */
const saveFormat = (a: Record<string, any>): string => (a.format != null && a.format !== '' ? String(a.format).toLowerCase() : (/\.(xlsx|pdf|glb)$/i.exec(String(a.path ?? ''))?.[1] ?? '').toLowerCase());
/** The arguments a section takes from the call itself, not from its own object. */
const FROM_CALL = ['handle', 'caller', 'async', 'owner_key', 'project', 'activity_id', 'activity_ids'];
const pick = (o: Props, keys: string[]) => Object.fromEntries(keys.filter((k) => o[k]).map((k) => [k, o[k]]));

/** A part's arguments the agent may send: the implementation's, less the hidden ones, under the agent's names. */
const allowed = (engine: Map<string, ToolDef>, p: Part): Map<string, string> => {
  const props = ((engine.get(p.impl)?.inputSchema as { properties?: Props }).properties) ?? {};
  const back = Object.fromEntries(Object.entries(p.rename ?? {}).map(([agent, impl]) => [impl, agent]));
  return new Map(Object.keys(props).filter((k) => !SKIP.has(k) && !(p.hide ?? []).includes(k) && !(k in (p.fixed ?? {}))).map((k) => [back[k] ?? k, k]));
};

export const SPECS: Spec[] = [
  { name: 'check_schedule', set: 'analysis', lead: 'Check the schedule against a standard, each check graded with the activities it found.',
    selector: { key: 'standard', default: 'p6', text: 'Which standard' },
    parts: [
      { impl: 'check_schedule', value: 'p6', label: "P6's Tools > Check Schedule Report (the default)" },
      { impl: 'dcma_14', value: 'dcma14', label: 'the DCMA 14-Point Assessment' },
      { impl: 'decm', value: 'decm', label: 'the DCMA DECM schedule checks' },
      { impl: 'lint', value: 'lint', hide: ['profile'], label: 'loops in the logic and what P6 schedules without complaint, with the fixes as edit operations',
        // (C5: the network metrics of the "platform" profile are the desktop app's; the agent judges network quality itself, from the company's thresholds)
        describe: (d) => d.replace(/ profile: platform adds [^.]*\./, '').replace(/, small_network_below, connectivity, start_anchored, serialization, criticality, single_file, longest_chain, non_fs_share, edges_per_activity, redundant_links, ss_abuse, weights, grades,/, ',') },
      { impl: 'validate', value: 'import', label: 'what real P6 would accept, warn about or refuse on import, and saved dates P6 would change' },
    ] },
  { name: 'get_activity', set: 'core', lead: 'Everything about one activity or many; trace follows their logic further (P6 Trace Logic).',
    parts: [{ impl: 'get_activity', label: 'the activities' }],
    sections: [{ key: 'trace', impl: 'trace_logic', label: 'trace: true or {predecessors, successors, driving_only, max_per_level} — Trace Logic, answered under trace' }] },
  { name: 'project_summary', set: 'core', lead: 'Overview of the open project(s); with all_projects, wbs or dictionaries, those too.',
    parts: [{ impl: 'project_summary', label: 'the overview' }],
    sections: [
      { key: 'all_projects', impl: 'list_projects', label: 'all_projects: true or {text, offset} — every project in the file, answered under all_projects' },
      { key: 'wbs', impl: 'list_wbs', label: 'wbs: true or {under, depth, limit, offset} — the WBS tree, answered under wbs' },
      { key: 'dictionaries', impl: 'list_dictionaries', label: 'dictionaries: true or {only} — the names edit operations take, answered under dictionaries' },
    ] },
  { name: 'usage', set: 'analysis', lead: "Time-phased units and costs as P6's Activity Usage and Resource Usage Spreadsheet / Profile.",
    pick: (a) => (a.of === 'resources' ? (a.period === 'none' ? 'resource_summary' : 'resource_histogram') : (a.period === 'none' ? 'earned_value' : 'progress_curves')),
    extra: {
      of: { type: 'string', enum: ['activities', 'resources'], description: 'activities (default) or resources.' },
      period: { type: 'string', enum: ['week', 'month', 'none'], description: 'week or month: per period (default: month of activities, week of resources); none: the totals at the data date.' },
    },
    parts: [
      { impl: 'progress_curves', label: 'of activities, per period: S-curves (planned, earned, actual; SPI, CPI)' },
      { impl: 'earned_value', label: 'of activities, period none: earned value at the data date (project, each WBS, the weakest activities)' },
      { impl: 'resource_histogram', label: 'of resources, per period: the Resource Usage Profile, over-allocation' },
      { impl: 'resource_summary', label: "of resources, period none: each resource's assignments, units and cost" },
    ] },
  { name: 'evaluate', set: 'analysis', lead: 'What-if without changing the project: one scenario (overrides) or many (scenarios).',
    pick: (a) => (a.scenarios != null ? 'evaluate_batch' : 'evaluate'),
    parts: [{ impl: 'evaluate', label: 'one scenario: overrides' }, { impl: 'evaluate_batch', label: 'many scenarios: scenarios [{name, overrides}]' }] },
  { name: 'compare', set: 'analysis', lead: 'Compare two schedules, or a series of updates.',
    selector: { key: 'view', default: 'changes', text: 'What to compare' },
    parts: [
      { impl: 'compare', value: 'changes', label: "the changes, like P6's Claim Digger (the default)" },
      { impl: 'baseline_variance', value: 'variance', label: 'the schedule as planned against as it stands, and what delayed it' },
      { impl: 'change_tracking', value: 'tracking', rename: { periods: 'mode' }, label: 'what changed between each pair of a series of updates',
        // (its mode is periods here: the comparison of models has a mode of its own)
        describe: (d) => d.replace(/\bmode: latest\b/, 'periods: latest') },
    ] },
  { name: 'schedule', set: 'core', lead: 'Schedule (F9) like P6; update_progress: true first moves the data date and statuses activities, as Tools > Update Progress.',
    pick: (a) => (a.update_progress === true ? 'update_progress' : 'schedule'),
    extra: { update_progress: { type: 'boolean', description: 'Tools > Update Progress at data_date, then the reschedule.' } },
    parts: [{ impl: 'schedule', label: 'F9' }, { impl: 'update_progress', label: 'update_progress: true' }] },
  { name: 'import_file', set: 'core', lead: "Read a file into this open file, like P6's Import wizard.",
    selector: { key: 'kind', default: 'schedule', text: 'What the file is' },
    parts: [
      { impl: 'import_file', value: 'schedule', label: 'a project (XER, P6 XML, Microsoft Project XML, MPX, .mpp, Asta Powerproject .pp) or another open project (the default)' },
      { impl: 'import_excel', value: 'spreadsheet', label: "P6's spreadsheet import (the save format xlsx layout)" },
      { impl: 'transfer_progress', value: 'progress', label: "the progress of another schedule only (a subcontractor's update)" },
      { impl: 'lob_import', value: 'lob', label: 'an LOB plan from Vico (.dpp) or a Tactplan folder, as a new project' },
      { impl: 'import_4d', value: '4d', label: 'the 4D work of another tool (IFC 4D, Navisworks search sets or TimeLiner, SYNCHRO)' },
    ] },
  { name: 'save', set: 'core', lead: 'Write the project to a file: P6 and Microsoft Project formats, a spreadsheet, a printed PDF, an LOB plan, a 4D package or model elements\u2019 geometry (GLB).',
    pick: (a) => ({ xlsx: 'export_excel', pdf: 'export_pdf', tactplan: 'lob_export', '4d': 'export_4d', glb: 'export_glb' } as Record<string, string>)[saveFormat(a)] ?? 'save', pickKeys: ['format'],
    check: (a) => {
      // a file is never written in one format under another's extension (a PDF into the project's .xer)
      const ext = /\.(xer|xml|mpx|xlsx|pdf|glb)$/i.exec(String(a.path ?? ''))?.[1]?.toLowerCase(), f = saveFormat(a);
      const of: Record<string, string> = { xer: 'xer', p6xml: 'xml', mspdi: 'xml', mpx: 'mpx', xlsx: 'xlsx', pdf: 'pdf', glb: 'glb' };
      return ext && f && of[f] && of[f] !== ext ? `save: format ${f} is written to a .${of[f]} file, and path ${JSON.stringify(a.path)} ends .${ext}. Give a path ending .${of[f]}, or the format of that file.` : null;
    },
    extra: { path: { type: 'string', description: 'The file (or folder) to write. The project file (xer, p6xml, mspdi, mpx): default the file it was opened from (overwrite: true to write over it). xlsx and pdf: the file to write, always given (a spreadsheet or a PDF is never written over the project file). tactplan and 4d: the folder to write into. glb: the .glb file to write.' },
      format: { type: 'string', enum: ['xer', 'p6xml', 'mspdi', 'mpx', 'xlsx', 'pdf', 'tactplan', '4d', 'glb'], description: 'xer, p6xml, mspdi or mpx: the project file (default: the path\u2019s extension, .xer, .xml or .mpx); xlsx: a spreadsheet; pdf: the printed schedule (a path ending .xlsx, .pdf or .glb is that format); tactplan: an LOB plan for Tactplan; 4d: a 4D package; glb: the geometry of the attached model\u2019s elements.' } },
    parts: [
      { impl: 'save', label: 'format xer, xml, mspdi or mpx (the project file)' },
      { impl: 'export_excel', label: "format xlsx: P6's File > Export > Spreadsheet" },
      { impl: 'export_pdf', label: 'format pdf: the schedule printed like P6 prints the Activities layout' },
      { impl: 'lob_export', label: 'format tactplan: an LOB plan for Tactplan (a folder)' },
      { impl: 'export_4d', label: 'format 4d: a ready-linked 4D package (a folder)' },
      { impl: 'export_glb', label: 'format glb: the geometry of chosen model elements, one node each named by its GlobalId' },
    ] },
  { name: 'report', set: 'core', lead: "Reports like P6's Tools > Reports: the reports available, and running one. A report definition of your own (the Report Wizard) is saved with the edit operation create_report.",
    selector: { key: 'action', default: 'list', text: 'What to do' },
    parts: [
      { impl: 'list_reports', value: 'list', label: 'the reports available (the default)' },
      { impl: 'run_report', value: 'run', label: 'run one' },
    ] },
  { name: 'open_model', set: '4d', lead: 'Attach a model to the project (4D); relink: true brings the 4D links over to a revised model.',
    pick: (a) => (a.relink === true ? 'relink_model' : 'open_model'),
    extra: { relink: { type: 'boolean', description: 'The model at path is a revision of the attached one: carry its links over.' } },
    parts: [{ impl: 'open_model', label: 'attach' }, { impl: 'relink_model', label: 'relink: true' }] },
  // (item 64, C: the 4D links are made with edit's operations link_elements and link_by_rules; what reads them — the gaps, what rules
  // would link — is this tool's)
  { name: 'list_elements', set: '4d', lead: 'Model elements; with guids, every property of those elements; links: true, the gaps in the 4D links; rules, what those rules would link (nothing is linked: edit {op: "link_by_rules"} links).',
    pick: (a) => (a.guids != null ? 'element_info' : a.links === true ? 'link_status' : a.rules != null ? 'link_by_rules' : 'list_elements'),
    // (read-only: rules here are the dry run; edit's operation link_by_rules links)
    annotations: { readOnlyHint: true, openWorldHint: false },
    extra: { links: { type: 'boolean', description: 'true: the gaps in the 4D links.' } },
    // (review of item 64: guids with links: true answered the elements and dropped the gaps without a word)
    check: (a) => ([a.guids != null, a.links === true, a.rules != null].filter(Boolean).length > 1 ? 'list_elements reads one thing per call: guids (those elements), links: true (the gaps in the 4D links) or rules (what they would link). Send them as separate calls.' : null),
    parts: [{ impl: 'list_elements', label: 'the list' }, { impl: 'element_info', label: 'guids: every property, quantity and link of each' },
      { impl: 'link_status', label: 'links: true — the gaps' },
      { impl: 'link_by_rules', fixed: { dry_run: true }, label: 'rules: what they would link (a dry run)',
        describe: (d) => d.replace(/ dry_run: true answers what each rule would link, conflicts and what stays unlinked, without changing anything; run it first\. Applied rules are kept with the project\./, ' Answers what each rule would link, conflicts and what stays unlinked; nothing is linked (edit {op: "link_by_rules"} links, and keeps the rules with the project).'),
        steer: { dry_run: 'list_elements {rules} is always the dry run; edit {operations: [{op: "link_by_rules", rules}]} links' } }] },
  { name: 'simulate_4d', set: '4d', lead: 'The 4D state of the model on dates; against a baseline, element by element.',
    pick: (a) => (a.against != null ? 'compare_4d' : 'simulate_4d'),
    parts: [{ impl: 'simulate_4d', label: 'the state' }, { impl: 'compare_4d', label: 'against: progress against a baseline on a date' }] },
  { name: 'optimize_schedule', set: 'analysis', lead: 'The White Hat IQ schedule reasoner (a trained model, embedded; runs locally): the order, and the crashed modes when crash data is given, that finish a resource-limited schedule not yet started soonest, measured against P6\u2019s own leveling.',
    // (field_data is the desktop screens' own: what an apply writes, for the screen to apply)
    parts: [{ impl: 'optimize_schedule', hide: ['field_data'], label: 'the reasoner', describe: (d) => d.replace(/^The White Hat IQ schedule reasoner \(a trained model, embedded; runs locally\)\. /, '') }] },
  { name: 'lob_view', set: 'lob', lead: 'An LOB plan as scheduled; takt: true checks its takt, forecast its trades at the rates achieved.',
    // (read-only: the takt check's apply is edit's operation lob_apply_takt, hidden here)
    annotations: { readOnlyHint: true, openWorldHint: false },
    pick: (a) => (a.takt === true ? 'lob_takt' : a.forecast != null ? 'lob_forecast' : 'lob_view'),
    check: (a) => (a.takt === true && a.forecast != null ? 'lob_view reads one thing per call: takt: true (the takt check) or forecast (the trades at the rates achieved). Send them as separate calls.' : null),
    extra: { takt: { type: 'boolean', description: 'The takt check (set_takt first: edit {op: "lob_edit", operations: [{op: "set_takt", …}]}).' }, forecast: { type: 'object', description: '{window_days}: each trade forecast at the rate it achieved (default 21 days).' } },
    parts: [{ impl: 'lob_view', label: 'the plan' }, { impl: 'lob_takt', label: 'takt: true', hide: ['apply'], describe: (d) => d.replace(/ apply: true sizes the crews to fit, holds every zone to one takt period, paces the trades and links them as a train with the buffer periods; one undoable change, every value that moved listed\./, ' Applying it is edit {operations: [{op: "lob_apply_takt"}]}.'),
          steer: { apply: 'the takt is applied with edit {operations: [{op: "lob_apply_takt"}]}' } }, { impl: 'lob_forecast', label: 'forecast', hide: ['window_days'] }] },
];

/** The agent's call as the implementation's: the implementation, its arguments, and the agent's arguments it does not take. */
export interface Routed { impl: string; args: Record<string, any>; label: string; unused: string[]; sections: { key: string; impl: string; args: Record<string, any> }[];
  /** the answer's note for each argument the call did not use: what it was not used by, which part of the tool takes it, what this part takes */
  unusedNotes?: string[] }

/** Operations of edit that are another implementation of the engine: sent alone, they run it (a list mixing them with other operations is
 *  refused in words, as it would not be one transaction). Item 64 (C, owner 2026-12-10): the LOB plan's changes and the 4D links and site
 *  status are edit's operations too — edit is the one door for every change of the project (their tools lob_edit, link_elements and
 *  set_element_status went). */
export const OP_IMPLS: Record<string, Record<string, { impl: string; fixed?: Record<string, unknown>; describe?: (d: string) => string; steer?: Record<string, string> }>> = {
  edit: {
    set_4d_keys: { impl: 'set_4d_keys' }, create_report: { impl: 'create_report' },
    lob_create: { impl: 'lob_create' }, lob_edit: { impl: 'lob_edit' },
    lob_apply_takt: { impl: 'lob_takt', fixed: { apply: true }, steer: { apply: 'this operation applies the takt; the check alone is lob_view {takt: true}' } },
    link_elements: { impl: 'link_elements' },
    // (the dry run is list_elements {rules}: an edit operation changes the project)
    link_by_rules: { impl: 'link_by_rules', fixed: { dry_run: false }, describe: (d) => d.replace(/ dry_run: true answers what each rule would link, conflicts and what stays unlinked, without changing anything; run it first\./, ' What the rules would link, conflicts and what stays unlinked, without linking: list_elements {rules} — run it first.'),
      steer: { dry_run: 'this operation links; what the rules would link, without linking, is list_elements {rules}' } },
    set_element_status: { impl: 'set_element_status' },
  },
};

/** Arguments a caller (the platform) may set on every call of a tool, which apply to the parts that have them: where an analysis's result files go
 *  (said once in the server's instructions) and overwrite, which only the project-file save refuses without (the other formats replace their file). */
const RESULT_ARGS = ['export', 'export_name', 'overwrite'];
/** An argument that is an object of another implementation's own arguments (lob_view's forecast: lob_forecast's), and the fields it takes. */
const OBJECT_ARGS: Record<string, string[]> = { forecast: ['window_days'] };

export function buildAgentTools(engineList: ToolDef[], keep: (name: string) => boolean) {
  const engine = new Map(engineList.map((t) => [t.name, t]));
  const specFor = new Map(SPECS.map((s) => [s.name, s]));
  const replaced = new Set([...SPECS.flatMap((s) => [...s.parts.map((p) => p.impl), ...(s.sections ?? []).map((x) => x.impl)]), ...Object.values(OP_IMPLS).flatMap((t) => Object.values(t).map((x) => x.impl))]);
  const tools: ToolDef[] = [];
  for (const t of engineList) {
    const s = specFor.get(t.name);
    if (s) { tools.push(compose(s)); continue; }
    if (replaced.has(t.name) || !keep(t.name)) continue;
    tools.push(t);
  }
  for (const s of SPECS) if (!engine.has(s.name)) tools.push(compose(s));   // (usage, report: no implementation of that name)

  /** A section's own arguments: its implementation's, less those the call gives it (the handle, project, the activities of get_activity). */
  function sectionProps(x: Section): Props {
    const p = ((engine.get(x.impl)!.inputSchema as { properties?: Props }).properties) ?? {};
    return Object.fromEntries(Object.entries(p).filter(([k]) => !FROM_CALL.includes(k)));
  }

  function compose(s: Spec): ToolDef {
    const props: Props = {};
    const from = new Map<string, string[]>();
    for (const p of s.parts) for (const [agent, impl] of allowed(engine, p)) {
      const def = ((engine.get(p.impl)!.inputSchema as { properties: Props }).properties)[impl];
      if (!props[agent]) props[agent] = { ...def };
      else if (JSON.stringify(props[agent].type) !== JSON.stringify(def.type)) { delete props[agent].type; delete props[agent].enum; }
      else if (props[agent].enum && def.enum) props[agent].enum = [...new Set([...(props[agent].enum as unknown[]), ...(def.enum as unknown[])])];
      const where = s.selector ? `${s.selector.key} ${p.value}` : p.label;
      if (def.description && def.description !== props[agent].description) props[agent].description = `${props[agent].description ?? ''}${from.has(agent) ? ` · ${where}: ${def.description}` : ''}`;
      from.set(agent, [...(from.get(agent) ?? []), where]);
    }
    // export / export_name / overwrite on a tool whose parts do not all take them: they apply to the calls that do (a caller such as the platform
    // names the folder of every call of an analysis tool, and sets overwrite on every save; the other parts have nothing to apply it to)
    for (const k of RESULT_ARGS) if (props[k] && s.parts.some((p) => !allowed(engine, p).has(k))) props[k] = { ...props[k], description: `${props[k].description ?? ''} (only for the calls that take it: ${s.parts.filter((p) => allowed(engine, p).has(k)).map((p) => (s.selector ? `${s.selector.key} ${p.value}` : p.label)).join(', ')})` };
    for (const x of s.sections ?? []) props[x.key] = { type: ['boolean', 'object'], properties: sectionProps(x), description: x.label };
    Object.assign(props, s.extra ?? {});
    if (s.selector) props[s.selector.key] = { type: 'string', enum: s.parts.map((p) => p.value!), description: `${s.selector.text}: ${s.parts.map((p) => `${p.value} — ${p.label}`).join('; ')}.` };
    const base = engine.get(s.parts[0].impl)!;
    const single = s.parts.length === 1;
    const desc = [s.lead,
      ...s.parts.map((p) => `${single ? '' : `${s.selector ? `${s.selector.key} "${p.value}"` : p.label}: `}${(p.describe ?? ((d: string) => d))(engine.get(p.impl)!.description)}`),
      ...(s.sections ?? []).map((x) => `${x.label}: ${engine.get(x.impl)!.description}`)].join('\n\n');
    const readOnly = s.parts.every((p) => engine.get(p.impl)!.annotations.readOnlyHint);
    const ann = s.annotations ?? (readOnly ? base.annotations : s.parts.map((p) => engine.get(p.impl)!.annotations).find((a) => !a.readOnlyHint) ?? base.annotations);
    const req = ((base.inputSchema.required as string[]) ?? []).filter((k) => s.parts.every((p) => (((engine.get(p.impl)!.inputSchema.required as string[]) ?? []).includes(k))));
    return { name: s.name, annotations: ann, description: desc, inputSchema: { type: 'object', properties: { ...((base.inputSchema.properties as Props).handle ? { handle: (base.inputSchema.properties as Props).handle } : {}), ...props, ...pick((base.inputSchema.properties as Props), ['owner_key', 'caller', 'async']) }, required: req } };
  }

  /** A part as the agent calls it: by its selector, or the tool and what its arguments chose. */
  const partName = (s: Spec, p: Part): string => (s.selector ? `${s.name} {${s.selector.key}: ${p.value}}` : s.parts.length > 1 ? `${s.name} (${p.label})` : s.name);
  /** Why an argument of the call was not used, and what to send instead: the part of the tool that takes it, and what the part run takes. */
  /** Why a call is refused for the arguments it gave that the part chosen does not take (item 64.1, rule A): one sentence per section and one for
   *  the call, each naming what it does take once; an argument another part takes names that part. */
  function notTaken(s: Spec, part: Part, label: string, ok: Map<string, string>, keys: string[]): string[] {
    const out: string[] = [];
    const subs = keys.filter((k) => k.includes('.'));
    for (const key of [...new Set(subs.map((k) => k.split('.')[0]))]) {
      const x = s.sections?.find((y) => y.key === key);
      out.push(`${s.name} {${key}} does not take ${subs.filter((k) => k.startsWith(`${key}.`)).join(', ')}; it takes ${(x ? Object.keys(sectionProps(x)) : OBJECT_ARGS[key]).join(', ')}.`);
    }
    const top = keys.filter((k) => !k.includes('.'));
    if (top.length) {
      const takes = [...ok.keys(), ...(s.selector ? [s.selector.key] : []), ...(s.pickKeys ?? []), ...Object.keys(s.extra ?? {}), ...(s.sections ?? []).map((x) => x.key)].filter((t) => !SKIP.has(t));
      const each = top.map((k) => {
        if (part.steer?.[k]) return `${k} (${part.steer[k]})`;
        const by = s.parts.filter((p) => p !== part && allowed(engine, p).has(k)).map((p) => partName(s, p));
        return by.length ? `${k} (${by.join(', ')} takes it)` : k;
      });
      out.push(`${label} does not take ${each.join(', ')}; it takes ${[...new Set(takes)].join(', ')}.`);
    }
    return out;
  }

  /** The agent's call routed: null when the tool is not one of the merged ones (it runs as it is). */
  function route(name: string, given: Record<string, any>): Routed | { refused: string } | null {
    let a = given;
    const s = specFor.get(name);
    if (!s) return null;
    const enums: [string, unknown[]][] = [...(s.selector ? [[s.selector.key, s.parts.map((p) => p.value)] as [string, unknown[]]] : []), ...Object.entries(s.extra ?? {}).filter(([, d]) => Array.isArray(d.enum)).map(([k, d]) => [k, d.enum as unknown[]] as [string, unknown[]])];
    a = { ...a };
    for (const [k, values] of enums) {
      if (a[k] == null || a[k] === '') continue;
      const v = values.find((x) => String(x).toLowerCase() === String(a[k]).toLowerCase());
      if (v === undefined) return { refused: `${name}: ${k} ${JSON.stringify(a[k])} is not an accepted value. ${k} is one of: ${values.join(', ')}.` };
      a[k] = v;
    }
    for (const [k, d] of Object.entries(s.extra ?? {})) {
      if (a[k] == null) continue;
      if (d.type === 'boolean' && typeof a[k] !== 'boolean') return { refused: `${name}: ${k} must be true or false (it was ${JSON.stringify(a[k])}).` };
      if (d.type === 'object' && (typeof a[k] !== 'object' || Array.isArray(a[k]))) return { refused: `${name}: ${k} must be an object, e.g. ${k}: {} (it was ${JSON.stringify(a[k])}).` };
    }
    const refused = s.check?.(a);
    if (refused) return { refused };
    let part: Part;
    if (s.selector) {
      const v = a[s.selector.key] == null || a[s.selector.key] === '' ? s.selector.default! : String(a[s.selector.key]);
      part = s.parts.find((p) => p.value === v) ?? s.parts[0];   // (an unknown value is refused by the enum check before this)
    } else part = s.parts.find((p) => p.impl === (s.pick ? s.pick(a) : s.parts[0].impl))!;
    const ok = allowed(engine, part);
    const args: Record<string, any> = { ...(part.fixed ?? {}) };
    const unused: string[] = [];
    const own = new Set([...(s.selector ? [s.selector.key] : []), ...(s.pickKeys ?? []), ...Object.keys(s.extra ?? {}), ...(s.sections ?? []).map((x) => x.key), 'handle', 'caller', 'async', 'owner_key']);
    for (const [k, v] of Object.entries(a)) {
      if (ok.has(k)) args[ok.get(k)!] = v;
      else if (['handle', 'caller', 'async', 'owner_key'].includes(k)) args[k] = v;
      else if (!own.has(k) && !(RESULT_ARGS.includes(k) && s.parts.some((p) => allowed(engine, p).has(k)))) unused.push(k);
    }
    // (lob_view's forecast: {window_days} is lob_forecast's own argument; anything else in it is not taken — review of item 64: it was passed on)
    if (part.impl === 'lob_forecast' && a.forecast && typeof a.forecast === 'object') for (const [k, v] of Object.entries(a.forecast)) { if (OBJECT_ARGS.forecast.includes(k)) args[k] = v; else unused.push(`forecast.${k}`); }
    const sections = (s.sections ?? []).filter((x) => a[x.key] != null && a[x.key] !== false).map((x) => {
      const own = sectionProps(x), given = a[x.key] && typeof a[x.key] === 'object' && !Array.isArray(a[x.key]) ? a[x.key] as Record<string, unknown> : {};
      for (const k of Object.keys(given)) if (!(k in own)) unused.push(`${x.key}.${k}`);
      const sub = Object.fromEntries(Object.entries(given).filter(([k]) => k in own));
      return { key: x.key, impl: x.impl, args: { handle: a.handle, ...(a.project != null ? { project: a.project } : {}), ...(x.impl === 'trace_logic' ? { ...(a.activity_id != null ? { activity_id: a.activity_id } : {}), ...(a.activity_ids != null ? { activity_ids: a.activity_ids } : {}) } : {}), ...sub } };
    });
    const label = s.selector ? `${name} {${s.selector.key}: ${part.value}}` : name;
    return { impl: part.impl, args, label, unused, sections, unusedNotes: unused.length ? notTaken(s, part, partName(s, part), ok, unused) : undefined };
  }
  /** edit says the operations that are another implementation (sent alone): those whose implementation this server offers (`on`: its toolsets). */
  function opsLine(name: string, on: (impl: string) => boolean): string {
    const ops = Object.entries(OP_IMPLS[name] ?? {}).filter(([, x]) => on(x.impl));
    return ops.length ? `\n\nOperations sent alone (each its own change): ${ops.map(([op, x]) => `{op: "${op}"${x.impl === 'lob_takt' ? '' : ', …its fields'}} — ${x.impl === 'lob_takt' ? 'apply the takt that lob_view {takt: true} checked (One undoable change).' : (x.describe ?? ((d: string) => d))(engine.get(x.impl)!.description)}`).join(' ')}` : '';
  }
  /** edit with one operation that is its own implementation (one this server offers: `on`): that implementation, the operation's fields as its
   *  arguments. An operation whose implementation is not offered is an unknown operation, as its tool was an unknown tool. */
  function routeOp(name: string, a: Record<string, any>, on: (impl: string) => boolean): Routed | { refused: string } | null {
    const table = OP_IMPLS[name];
    const ops = Array.isArray(a.operations) ? a.operations : null;
    if (!table || !ops) return null;
    const own = ops.filter((o: any) => o && typeof o === 'object' && table[o.op] && on(table[o.op].impl));
    if (!own.length) return null;
    if (ops.length > 1) return { refused: `${own.map((o: any) => o.op).join(', ')} is an operation of its own: send it alone (operations: [{op: "${own[0].op}", …}]), and the other operations in another ${name} call.` };
    const { op, ...fields } = own[0], to = table[op];
    // what the operation's implementation takes (its fixed arguments are not the agent's: sent, they are refused with the way that
    // gives them — a dry run of link_by_rules is list_elements {rules}; review of item 64: they were overridden without a word)
    const ok = allowed(engine, { impl: to.impl, label: '', fixed: to.fixed });
    const args: Record<string, any> = { ...fields, ...(to.fixed ?? {}) };
    for (const k of ['handle', 'caller', 'async', 'owner_key']) if (a[k] != null && args[k] == null) args[k] = a[k];
    // the project, on the call or the operation, only where the implementation takes one; anything else on the call but the operations is
    // edit's own argument, and an operation of its own takes none (review of item 64: they were dropped without a word)
    if (a.project != null && fields.project == null && ok.has('project')) args.project = a.project;
    const unused = [...Object.keys(fields).filter((k) => !ok.has(k)),
      ...Object.keys(a).filter((k) => !['operations', 'handle', 'caller', 'async', 'owner_key'].includes(k) && !(k === 'project' && ok.has('project')) && !(k in fields))];
    const label = `${name} {op: ${op}}`;
    const each = unused.map((k) => (to.steer?.[k] ? `${k} (${to.steer[k]})` : k));
    return { impl: to.impl, args, label, unused, sections: [], ...(unused.length ? { unusedNotes: [`${label} does not take ${each.join(', ')}; it takes ${[...ok.keys()].filter((t) => !SKIP.has(t)).join(', ')}.`] } : {}) };
  }
  return { tools, route, routeOp, opsLine, replaced };
}
