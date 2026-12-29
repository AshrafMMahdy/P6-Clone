// What P6 refuses to hold, checked where ScheduleCraft lets a value be written anywhere (set_fields, add_row, delete_calendar's
// replacement) and again before a changed project is saved: an ID used twice where P6 needs it unique, a row that is its own
// ancestor (WBS, resources, cost accounts, code values, calendars, roles, OBS, EPS), a relationship from an activity to itself.
// Each check looks at the rows a call changed (`only`) so a flaw the file already had is not blamed on the edit; with no `only`
// it looks at every row (the check before a save).
import { KEYS, refTarget, rows, type Db, type Row } from '../db.ts';
import { realOf } from '../journal.ts';
import { wordOf } from '../xer/validate.ts';
import { plural } from '../notes.ts';

/** A problem: its message, and a key that names the thing itself (not its count), so a flaw the file already had can be told from one an edit made. */
/** count: how many rows share the flaw (a value used by 3 rows is 3); an edit may not raise it. */
export interface Problem { key: string; message: string; count: number }
interface Unique { table: string; field: string; scope: string[]; what: string; skip?: (r: Row) => boolean }
/** Values P6 holds unique: the field, within the scope fields' values. */
export const UNIQUE: Unique[] = [
  { table: 'TASK', field: 'task_code', scope: ['proj_id'], what: 'Activity ID' },
  { table: 'PROJECT', field: 'proj_short_name', scope: [], what: 'Project ID', skip: (r) => !!r._baseline_of },
  { table: 'RSRC', field: 'rsrc_short_name', scope: [], what: 'Resource ID' },
  { table: 'ROLES', field: 'role_short_name', scope: [], what: 'Role ID' },
  { table: 'PROJWBS', field: 'wbs_short_name', scope: ['proj_id', 'parent_wbs_id'], what: 'WBS code (among the elements under one parent)', skip: (r) => r.proj_node_flag === 'Y' },
  { table: 'ACTVTYPE', field: 'actv_code_type', scope: ['proj_id'], what: 'Activity code type' },
  { table: 'ACTVCODE', field: 'short_name', scope: ['actv_code_type_id', 'parent_actv_code_id'], what: 'Activity code value (among the values of one type under one parent)' },
  { table: 'PCATTYPE', field: 'proj_catg_type', scope: [], what: 'Project code type' },
  { table: 'PCATVAL', field: 'proj_catg_short_name', scope: ['proj_catg_type_id', 'parent_proj_catg_id'], what: 'Project code value (among the values of one type under one parent)' },
  { table: 'RCATTYPE', field: 'rsrc_catg_type', scope: [], what: 'Resource code type' },
  { table: 'RCATVAL', field: 'rsrc_catg_short_name', scope: ['rsrc_catg_type_id', 'parent_rsrc_catg_id'], what: 'Resource code value (among the values of one type under one parent)' },
  { table: 'ACCOUNT', field: 'acct_short_name', scope: ['parent_acct_id'], what: 'Cost account ID (among the accounts under one parent)' },
  { table: 'EPS', field: 'eps_short_name', scope: ['parent_eps_id'], what: 'EPS ID (among the nodes under one parent)' },
  { table: 'UDFTYPE', field: 'udf_type_label', scope: ['table_name'], what: 'User-defined field title' },
];

/** A project by its Project ID (never its internal number). */
const projectName = (db: Db, projId: string): string => rows(db, 'PROJECT').find((p) => p.proj_id === projId)?.proj_short_name || projId;
const label = (r: Row, T: string): string => String(r[UNIQUE.find((u) => u.table === T)?.field ?? ''] ?? (T === 'CALENDAR' ? r.clndr_name : undefined) ?? r[KEYS[T]] ?? '');

/** The ID problems of the rows of `table` (`only`, else all): a value another row of the same scope also has. */
export function duplicates(db: Db, table: string, only?: Row[]): Problem[] {
  const out: Problem[] = [];
  for (const u of UNIQUE.filter((x) => x.table === table)) {
    const all = realOf(rows(db, table)).filter((r) => !u.skip?.(r) && String(r[u.field] ?? '') !== '');
    const key = (r: Row) => [...u.scope.map((f) => r[f] ?? ''), r[u.field]].join('\u0001');
    const count = new Map<string, number>();
    for (const r of all) count.set(key(r), (count.get(key(r)) ?? 0) + 1);
    const seen = new Set<string>();
    for (const r of only ? only.filter((x) => !u.skip?.(x) && String(x[u.field] ?? '') !== '') : all) {
      const k = key(r);
      if ((count.get(k) ?? 0) < 2 || seen.has(k)) continue;
      seen.add(k);
      out.push({ key: `dup|${table}|${u.field}|${k}`, message: `${u.what} "${r[u.field]}" would be used by ${plural(count.get(k) ?? 0, `${wordOf(table)} row`)}${u.scope.includes('proj_id') && r.proj_id ? ` in project ${projectName(db, r.proj_id)}` : ''}; P6 needs it unique.`, count: count.get(k) ?? 2 });
    }
  }
  return out;
}

/** The parent fields of a table: those that point at the table itself (parent_wbs_id, parent_rsrc_id, base_clndr_id...). */
export const parentFields = (db: Db, table: string): string[] => (db.tables[table] ? realOf(db.tables[table].fields) : []).filter((f) => f !== KEYS[table] && refTarget(f, table) === table);

/** The cycle problems of the rows of `table` (`only`, else all): a row that is its own ancestor. */
export function cycles(db: Db, table: string, only?: Row[]): Problem[] {
  const out: Problem[] = [], key = KEYS[table];
  if (!key || !db.tables[table]) return out;
  const all = realOf(rows(db, table));
  for (const f of parentFields(db, table)) {
    const byId = new Map(all.map((r) => [r[key], r]));
    // every row ON a cycle (each row has one parent: a walk up from each row not yet seen, each row walked once in all), so the list is the
    // whole one: a save compares it with the one made at open, and a list cut at a count named a row the file already had as made by this session.
    // Only a row ON a cycle is its own ancestor; one whose parents lead into a cycle it is not part of (a child under it) is not blamed.
    const state = new Map<string, 1 | 2>(), onCycle = new Set<string>(); // 1: on the walk in hand, 2: walked
    for (const r of all) {
      const path: string[] = [];
      let x: Row | undefined = r;
      while (x && !state.has(x[key])) { state.set(x[key], 1); path.push(x[key]); x = byId.get(x[f]); }
      if (x && state.get(x[key]) === 1) for (let i = path.indexOf(x[key]); i < path.length; i++) onCycle.add(path[i]);
      for (const id of path) state.set(id, 2);
    }
    // (a row naming itself as parent is on a cycle even where its id is shared with another row, which the walk by id reaches instead:
    // item 76, review — each key once)
    const said = new Set<string>();
    for (const r of only ?? all) {
      if (!(onCycle.has(r[key]) || (r[f] && r[f] === r[key]))) continue;
      const k = `cycle|${table}|${f}|${r[key]}`;
      if (said.has(k)) continue;
      said.add(k);
      out.push({ key: k, message: `The ${wordOf(table)} ${label(r, table) || r[key]} would be its own ancestor (a parent cycle); P6 rejects that.`, count: 1 });
    }
  }
  return out;
}

/** Relationships from an activity to itself. */
export const selfLinks = (rs: Row[], db?: Db): Problem[] => rs.filter((r) => r.task_id && r.task_id === r.pred_task_id).map((r) => ({ key: `self|${r.task_pred_id ?? r.task_id}`, message: `Activity ${(db && rows(db, 'TASK').find((t) => t.task_id === r.task_id)?.task_code) || r.task_id} would be its own predecessor.`, count: 1 }));

/** Everything P6 refuses in the rows a call changed. */
export function problemsIn(db: Db, table: string, only?: Row[]): Problem[] {
  return [...duplicates(db, table, only), ...cycles(db, table, only), ...(table === 'TASKPRED' ? selfLinks(only ?? realOf(rows(db, 'TASKPRED')), db) : [])];
}

/** What P6 would reject in the project(s) to be saved (all of the file when projIds is not given): checked before a changed project is written. */
export function p6Refusals(db: Db, projIds?: string[]): Problem[] {
  const inScope = projIds ? new Set(projIds) : null;
  const out: Problem[] = [];
  for (const t of Object.keys(db.tables)) {
    if (t.startsWith('_')) continue;
    const rs = realOf(rows(db, t));
    const only = inScope && realOf(db.tables[t].fields).includes('proj_id') ? rs.filter((r) => inScope.has(r.proj_id)) : undefined;
    if (UNIQUE.some((u) => u.table === t) || parentFields(db, t).length || t === 'TASKPRED') out.push(...problemsIn(db, t, only));
  }
  return out;
}
