// Bringing another tool's 4D work into a project: tasks matched to activities (Activity ID, then a unique name),
// element links (GlobalIds, or the design model's express ids for SYNCHRO-renamed elements), selection sets resolved
// against the model, TimeLiner attachments through those sets, and activities to create for tasks that match none.
// Shared by the MCP server and the desktop app (pure: the files are read by read4d.ts).
import { nextId, rows, type Db, type Row } from '../db.ts';
import { parseP6Date } from '../dates.ts';
import { applyOps } from '../project/ops.ts';
import { calendarResolver } from '../schedule/cpm.ts';
import { linkElements, modelRow, rowLengthUnit, t4d, T4D } from './link4d.ts';
import { resolveSet, type Imported4d } from './exchange4d.ts';
import type { IfcIndex } from './parse.ts';
import { LENGTH_UNITS } from './units.ts';

export interface ImportPlan { /** activities a task of the file matched, linked or not */ matched: Set<string>; proposals: { activity: string; guids: string[]; role?: 'removed' | 'temporary' }[]; forNew: Map<string, string[]>; unmatchedTasks: string[]; elementsNotInModel: number; /** the file's notes that hold for the attached model */ notes: string[]; /** a SYNCHRO project's 3D paths, placed (metres, to the millimetre) */ paths?: Imported4d['paths']; sets: { name: string; guids: string[] }[]; toCreate: Imported4d['tasks']; attachedSets: { name: string; known: boolean }[] }

/** TimeLiner's task types as link roles (Construct: built, the default) */
const roleOf = (type?: string) => (/^demolish$/i.test(type ?? '') ? { role: 'removed' as const } : /^temporary$/i.test(type ?? '') ? { role: 'temporary' as const } : {});

export function planImport(db: Db, projId: string, imp: Imported4d, ix: IfcIndex | null, o: { createActivities?: boolean } = {}): ImportPlan {
  // WHIQ (point 150, E4): an IFC 4D file's tasks are made into activities as a SYNCHRO project's and a TimeLiner list's are (create_activities):
  // its IfcTasks hold their names, IDs and planned dates and its elements' links; before, they were never made and nothing said why
  const tasksOnly = imp.source === 'timeliner_csv' || imp.source === 'nwf' || imp.source === 'nwd', creatable = tasksOnly || imp.source === 'synchro' || imp.source === 'ifc4d';
  const T = rows(db, 'TASK').filter((t) => t.proj_id === projId && t.task_type !== 'TT_WBS');
  const byId = new Map(T.map((t) => [t.task_code.toLowerCase(), t])), names = new Map<string, Row | null>();
  for (const t of T) { const k = t.task_name.trim().toLowerCase(); names.set(k, names.has(k) ? null : t); }
  const match = (id: string, name?: string) => byId.get(id.toLowerCase()) ?? names.get((name ?? id).trim().toLowerCase()) ?? undefined;
  const inModel = ix ? new Set(ix.elements.map((e) => e.guid)) : null;
  const byExpress = ix ? new Map(ix.elements.map((e) => [e.expressId, e.guid])) : new Map<number, string>();
  const nameOf = new Map(imp.tasks.map((t) => [t.id, t.name]));
  const plan: ImportPlan = { matched: new Set(), proposals: [], forNew: new Map(), unmatchedTasks: [], elementsNotInModel: 0, notes: [], sets: [], toCreate: [], attachedSets: [] };
  // a SYNCHRO task's objects are named both ways (read4d.ts synchroToImport): by their own GlobalIds when the attached
  // model holds them (it is that SYNCHRO project, opened with open_model), else by the express ids of the design model
  // they came from
  const ownSp = imp.source === 'synchro' && !!inModel && imp.links.some((l) => (l.guids ?? []).some((g) => inModel.has(g)));
  // the attached model is this SYNCHRO project's own 3D, opened with a unit its caller gave (open_model length_unit): the paths are placed by
  // that unit, as the model is, and the unit the file is taken to have is not said
  const row = ownSp ? modelRow(db, projId) : undefined, unit = row && /\.sp$/i.test(row.path) ? rowLengthUnit(row) : undefined;
  const k = unit && imp.pathScale ? LENGTH_UNITS[unit] / imp.pathScale : 1, mm = (x: number) => Math.round(x * k * 1000) / 1000 || 0;
  plan.notes = [...imp.notes, ...(imp.unitNote && !unit ? [imp.unitNote] : []), ...(ownSp ? [] : imp.designModelNotes ?? [])];
  if (imp.paths) plan.paths = imp.paths.map((p) => ({ ...p, keyframes: p.keyframes.map((f) => ({ ...f, position_m: f.position_m.map(mm) })) }));
  for (const l0 of imp.links) {
    const l = imp.source !== 'synchro' ? l0 : ownSp ? { ...l0, expressIds: [] } : { ...l0, guids: [] };
    const t = match(l.task, nameOf.get(l.task));
    const guids = [...(l.guids ?? []).filter((g) => !inModel || inModel.has(g) || (plan.elementsNotInModel++, false)), ...(l.expressIds ?? []).flatMap((x) => { const g = byExpress.get(x); if (!g) plan.elementsNotInModel++; return g ? [g] : []; })];
    if (!t) { plan.unmatchedTasks.push(l.task); if (guids.length) plan.forNew.set(l.task, guids); continue; }
    plan.matched.add(t.task_code);
    if (guids.length) plan.proposals.push({ activity: t.task_code, guids });
  }
  plan.sets = (imp.sets ?? []).map((st) => ({ name: st.name, guids: st.guids ?? (ix ? resolveSet(ix, st) : []) }));
  const known = new Map([...rows(db, T4D.set).filter((r) => r.proj_id === projId).map((r) => [r.name.toLowerCase(), JSON.parse(r.guids || '[]') as string[]] as const), ...plan.sets.map((s) => [s.name.toLowerCase(), s.guids] as const)]);
  if (creatable) {
    for (const t of imp.tasks) {
      const a = match(t.id, t.name);
      if (!a) { plan.unmatchedTasks.push(t.id); if (o.createActivities) plan.toCreate.push(t); continue; }
      plan.matched.add(a.task_code);
      // the attached set, else a set named like the task (TimeLiner's "Attach Selection Sets to Tasks by Task Name")
      const g = t.attached ? known.get(t.attached.toLowerCase()) : known.get(t.name.trim().toLowerCase());
      if (g?.length) plan.proposals.push({ activity: a.task_code, guids: g, ...roleOf(t.type) });
    }
  }
  if (tasksOnly) {
    plan.attachedSets = [...new Set(imp.tasks.map((t) => t.attached).filter((x): x is string => !!x))].map((n) => ({ name: n, known: known.has(n.toLowerCase()) }));
  }
  plan.unmatchedTasks = [...new Set(plan.unmatchedTasks)];
  return plan;
}

/** Apply a plan: the sets, the activities to create (TimeLiner tasks: planned dates as duration, a start-on-or-after
 *  constraint), then the links. Run inside one undoable change. */
export function applyImport(db: Db, projId: string, plan: ImportPlan, ix: IfcIndex | null, o: { source: string; hoursPerDay: number; calendarDays: boolean }) {
  if (plan.sets.length) { const S = t4d(db, T4D.set); for (const st of plan.sets) { S.rows = S.rows.filter((r) => !(r.proj_id === projId && r.name === st.name)); S.rows.push({ set_id: String(nextId(db, T4D.set)), proj_id: projId, name: st.name, guids: JSON.stringify(st.guids), source: o.source }); } }
  const created: { id: string; name: string }[] = [];
  const proposals = [...plan.proposals];
  if (plan.toCreate.length) {
    const proj = rows(db, 'PROJECT').find((p) => p.proj_id === projId)!;
    const cal = calendarResolver(db, []).fallback(proj.clndr_id);
    const hpd = cal.hoursPerDay() || o.hoursPerDay;
    const used = new Set(rows(db, 'TASK').filter((t) => t.proj_id === projId).map((t) => t.task_code));
    const known = new Map(rows(db, T4D.set).filter((r) => r.proj_id === projId).map((r) => [r.name.toLowerCase(), JSON.parse(r.guids || '[]') as string[]]));
    let n = 0;
    const ops = plan.toCreate.map((t) => {
      // the other tool's own ID when it has one that is free, else TL0010, TL0020...
      let id = t.id && t.id !== t.name && t.id.length <= 40 && !used.has(t.id) ? t.id : '';
      while (!id || used.has(id)) id = `TL${String(++n * 10).padStart(4, '0')}`;
      used.add(id);
      const st = parseP6Date(t.start ?? ''), fi = parseP6Date(t.finish ?? '');
      const days = st != null && fi != null ? Math.max(0, Math.round((cal.workBetween(st, fi) / 60 / hpd) * 10) / 10) : 1;
      created.push({ id, name: t.name || t.id });
      const g = [...((t.attached ? known.get(t.attached.toLowerCase()) : known.get(t.name.trim().toLowerCase())) ?? []), ...(plan.forNew.get(t.id) ?? [])];
      if (g.length) proposals.push({ activity: id, guids: g, ...roleOf(t.type) });
      return { op: 'add_activity', id, name: t.name || t.id, duration_days: days, project: proj.proj_short_name, ...(t.start ? { constraint: { type: 'start_on_or_after', date: t.start } } : {}) };
    });
    const r = applyOps(db, ops, { hoursPerDay: o.hoursPerDay, calendarDays: o.calendarDays });
    if (!r.ok) throw new Error(r.error!.message);
  }
  return { ...(created.length ? { created_activities: created } : {}), ...(proposals.length ? linkElements(db, projId, proposals, 'add', ix) : { added: 0 }) };
}
