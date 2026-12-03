// evaluate {scenarios, replan: {soft}} (item 39): the soft links as the caller names them, read into one test of a link. A soft link is a
// sequencing choice the site may change when a delay comes (this elevation before that one, a crew following itself), not a physical need
// (no roofing before the sheets exist). Three ways to name them, any mix:
//   {pred, succ[, project]}           one relationship, by Activity IDs (a row of the logic register);
//   {from: filter, to: filter}        every relationship from an activity the first filter finds to one the second finds (either left out:
//                                     any activity); the filters are activity_table's (wbs, activity_code, resource, text, ...);
//   {across: "<activity code type>"[, where: filter]}
//                                     every relationship between activities holding different values of that code type ("links between
//                                     elevations"), both ends found by `where` when it is given.
import { rows, type Db } from '../core/db.ts';
import { makeCtx } from '../core/project/ctx.ts';
import { ROWS, runTool } from '../core/query/tools.ts';
import { fail } from './runtime.ts';

/** The activity filters a soft-link rule takes: activity_table's, its sort aside. */
export const SOFT_FILTERS = ['text', 'status', 'critical', 'wbs', 'resource', 'starts_after', 'starts_before', 'finishes_after', 'finishes_before', 'max_total_float_days', 'min_total_float_days', 'milestones_only', 'activity_code'];
const EG = 'e.g. {"soft": [{"across": "Elevation"}, {"from": {"resource": "ROOF"}, "to": {"resource": "ROOF"}}, {"pred": "A1000", "succ": "A1010"}]}';

/** The test of a link (pred, succ task ids) the rules make, and, for each rule, how many relationships of the projects as they stand it
 *  names whose successor has not started (a rule that names none is said). */
export function softLinks(db: Db, projIds: string[], replan: unknown, hpd: number): { soft: (pred: string, succ: string) => boolean; milestones: string[]; notes: string[] } {
  if (!replan || typeof replan !== 'object' || Array.isArray(replan)) fail('bad_input', 'replan must be an object {soft: [...]}.', EG);
  const extra = Object.keys(replan as object).filter((k) => k !== 'soft' && k !== 'milestones');
  if (extra.length) fail('bad_input', `replan has no ${extra.map((k) => `"${k}"`).join(', ')}: it takes soft and milestones.`, EG);
  const list = (replan as { soft?: unknown }).soft as unknown[];
  if (!Array.isArray(list) || !list.length) fail('bad_input', 'replan.soft must be a non-empty list of the soft links (the sequencing choices the site may change).', EG);
  const open = new Set(projIds), T = rows(db, 'TASK').filter((t) => open.has(t.proj_id) && t.task_type !== 'TT_WBS');
  const projName = new Map(rows(db, 'PROJECT').map((p) => [p.proj_id, String(p.proj_short_name)]));
  const ctx = makeCtx(db, { hoursPerDay: hpd });
  const found = (f: unknown, where: string): Set<string> => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) fail('bad_input', `${where} must be a filter object, as activity_table takes it.`, `Its keys: ${SOFT_FILTERS.join(', ')}. ${EG}`);
    const bad = Object.keys(f as object).filter((k) => !SOFT_FILTERS.includes(k));
    if (bad.length) fail('bad_input', `${where} has no filter ${bad.map((k) => `"${k}"`).join(', ')}.`, `Its keys: ${SOFT_FILTERS.join(', ')}.`);
    const r = runTool('find_activities', { ...(f as object), [ROWS]: true }, db, ctx, projIds, hpd, true) as { rows?: { task_id: string }[]; error?: string };
    if (r.error) fail('bad_input', `${where}: ${r.error.replace(/^Refused: /, '')}`, 'Fix that filter and call again; nothing was run.');
    return new Set((r.rows ?? []).map((t) => t.task_id));
  };
  // the milestones followed besides the finish (sectional completions): Activity IDs, or {id, project} where an ID is in several projects
  const mList = (replan as { milestones?: unknown }).milestones;
  if (mList != null && (!Array.isArray(mList) || !mList.length)) fail('bad_input', 'replan.milestones must be a non-empty list of Activity IDs (the sectional completions to follow), or left out.', 'e.g. {"soft": [...], "milestones": ["S1-COMP", "S2-COMP"]}');
  const milestones = ((mList as unknown[] | undefined) ?? []).map((m, i) => {
    const id = m && typeof m === 'object' ? (m as { id?: unknown }).id : m, proj = m && typeof m === 'object' ? (m as { project?: unknown }).project : undefined;
    if (typeof id !== 'string' || !id) fail('bad_input', `replan.milestones[${i}] must be an Activity ID.`, 'e.g. "S1-COMP", or {"id": "S1-COMP", "project": "P1"}.');
    const hits = T.filter((t) => t.task_code === id && (proj == null || projName.get(t.proj_id)?.toLowerCase() === String(proj).toLowerCase()));
    if (!hits.length) fail('bad_input', `replan.milestones[${i}]: no activity "${id}"${proj != null ? ` in project "${proj}"` : ''}.`, 'Use Activity IDs.');
    if (hits.length > 1) fail('bad_input', `replan.milestones[${i}]: activity "${id}" is in several projects (${hits.map((t) => projName.get(t.proj_id)).join(', ')}).`, `Say which: {"id": "${id}", "project": "${projName.get(hits[0].proj_id)}"}.`);
    return hits[0].task_id as string;
  });
  const tests: ((p: string, s: string) => boolean)[] = [];
  list.forEach((e: unknown, i: number) => {
    const at = `replan.soft[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) fail('bad_input', `${at} is not a soft link: received ${JSON.stringify(e)}.`, EG);
    const x = e as Record<string, unknown>, keys = Object.keys(x);
    const form = 'pred' in x || 'succ' in x ? 'pair' : 'across' in x ? 'across' : 'from' in x || 'to' in x ? 'between' : null;
    const allowed = { pair: ['pred', 'succ', 'project'], across: ['across', 'where'], between: ['from', 'to'] } as const;
    if (!form) fail('bad_input', `${at} names no link: it takes {pred, succ}, {from, to} or {across}.`, EG);
    const wrong = keys.filter((k) => !(allowed[form!] as readonly string[]).includes(k));
    if (wrong.length) fail('bad_input', `${at} mixes ${wrong.map((k) => `"${k}"`).join(', ')} into a ${form === 'pair' ? '{pred, succ}' : form === 'across' ? '{across, where}' : '{from, to}'} link.`, 'One way of naming the links per entry; put each in its own entry.');
    if (form === 'pair') {
      const one = (k: 'pred' | 'succ') => {
        const id = x[k], proj = x.project;
        if (typeof id !== 'string' || !id) fail('bad_input', `${at}.${k} must be an Activity ID.`, EG);
        const hits = T.filter((t) => t.task_code === id && (proj == null || projName.get(t.proj_id)?.toLowerCase() === String(proj).toLowerCase()));
        if (!hits.length) fail('bad_input', `${at}: no activity "${id}"${proj != null ? ` in project "${proj}"` : ''}.`, 'Use Activity IDs.');
        if (hits.length > 1) fail('bad_input', `${at}: activity "${id}" is in several projects (${hits.map((t) => projName.get(t.proj_id)).join(', ')}).`, `Say which with project, e.g. {"pred": "${id}", "succ": "...", "project": "${projName.get(hits[0].proj_id)}"}.`);
        return hits[0].task_id;
      };
      const p = one('pred'), s = one('succ');
      tests.push((a, b) => a === p && b === s);
    } else if (form === 'between') {
      const from = x.from == null ? null : found(x.from, `${at}.from`), to = x.to == null ? null : found(x.to, `${at}.to`);
      tests.push((a, b) => (!from || from.has(a)) && (!to || to.has(b)));
    } else {
      const type = String(x.across ?? '').trim().toLowerCase();
      const types = rows(db, 'ACTVTYPE');
      const ty = types.filter((t) => String(t.actv_code_type).toLowerCase() === type && (t.proj_id == null || t.proj_id === '' || open.has(t.proj_id)));
      if (!type || !ty.length) fail('bad_input', `${at}.across: no activity code type "${x.across}".`, types.length ? `The code types: ${[...new Set(types.map((t) => t.actv_code_type))].join(', ')}.` : 'The project has no activity codes: name the links by from/to filters or by pred/succ.');
      const ids = new Set(ty.map((t) => t.actv_code_type_id)), codeOf = new Map(rows(db, 'ACTVCODE').filter((c) => ids.has(c.actv_code_type_id)).map((c) => [c.actv_code_id, c.actv_code_type_id]));
      const value = new Map<string, string>();
      for (const a of rows(db, 'TASKACTV')) if (codeOf.has(a.actv_code_id)) value.set(a.task_id, a.actv_code_id);
      const where = x.where == null ? null : found(x.where, `${at}.where`);
      tests.push((a, b) => { const va = value.get(a), vb = value.get(b); return va != null && vb != null && va !== vb && (!where || (where.has(a) && where.has(b))); });
    }
  });
  // each rule's count on the projects as they stand: the links whose successor has not started (the ones a re-plan releases)
  const byId = new Map(T.map((t) => [t.task_id, t])), counts = tests.map(() => 0);
  for (const r of rows(db, 'TASKPRED')) {
    const s = byId.get(r.task_id);
    if (!s || !byId.has(r.pred_task_id) || s.act_start_date || s.act_end_date) continue;
    tests.forEach((t, i) => { if (t(r.pred_task_id, r.task_id)) counts[i]++; });
  }
  const none = counts.flatMap((n, i) => (n ? [] : [i]));
  return { soft: (a, b) => tests.some((t) => t(a, b)), milestones: [...new Set(milestones)], notes: none.length ? [`${none.map((i) => `replan.soft[${i}]`).join(', ')} name${none.length === 1 ? 's' : ''} no relationship whose successor has not started: ${none.length === 1 ? 'it releases' : 'they release'} nothing.`] : [] };
}
