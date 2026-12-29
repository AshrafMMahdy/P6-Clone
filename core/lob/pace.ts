// Scheduling an LOB project: ScheduleCraft's F9 over everything (LOB with one location is CPM), then continuity. A paced
// trade's earlier locations move later until each finishes as the next starts (the crew never waits), its last
// location staying where F9 put it (Vico's ASAP + Paced). The moves are written as start-on-or-after constraints on
// those activities, so real P6 schedules the exported XER to the same dates; F9 runs again until nothing moves.
import { rows, type Db } from '../db.ts';
import { formatP6Date, parseP6Date } from '../dates.ts';
import { applyOps } from '../project/ops.ts';
import { calendarResolver, scheduleProjects, type ScheduleResult } from '../schedule/cpm.ts';
import { activityId, LOB_UDF } from './expand.ts';
import { locationDurations } from './edit.ts';
import type { LobModel } from './model.ts';

export interface PaceResult { ok: boolean; error?: string; passes: number; paced: number; unpaced: string[]; schedule?: ScheduleResult }

/** F9 and continuity for these projects; models: the LOB model of each LOB project (by proj_id). */
// AGREED LIMIT (owner, 2026-11-28): 20 passes — pacing a plan's trades into continuous work; trades still moving after them are left as soon as possible and
// named in the answer with the count — why: item 26 rule 5 (classified in item 76) — necessary because continuity can fight the logic (a link back from a later
// trade) and push its dates later on every pass without end.
export const PACE_PASSES = 20;
export function scheduleLob(db: Db, projIds: string[], models: Map<string, LobModel>, o: { hoursPerDay: number; options?: Parameters<typeof scheduleProjects>[2] }): PaceResult {
  const cal = calendarResolver(db, []);
  // the constraints continuity wrote last time are recomputed from scratch: clear them on LOB activities not started
  const ownerUdf = rows(db, 'UDFTYPE').find((u) => u.table_name === 'TASK' && u.udf_type_label === LOB_UDF.task);
  const owned = new Set(ownerUdf ? rows(db, 'UDFVALUE').filter((v) => v.udf_type_id === ownerUdf.udf_type_id && v.udf_text).map((v) => v.fk_id) : []);
  // (a segment's manual start is put back as its own start-on-or-after)
  const anchors = new Map<string, string>();
  for (const [projId, m] of models) for (const t of m.tasks) for (const g of t.segments) if (g.start) { const d = locationDurations(m, t); const first = t.order.slice(t.order.indexOf(g.from), t.order.indexOf(g.to) + 1).find((c) => d.has(c)); if (first) anchors.set(`${projId}|${activityId(t.code, first)}`, `${g.start.slice(0, 10)} 00:00`); }
  for (const t of rows(db, 'TASK')) {
    if (!owned.has(t.task_id) || !models.has(t.proj_id) || t.act_start_date) continue;
    const anchor = anchors.get(`${t.proj_id}|${t.task_code}`);
    if (anchor) { t.cstr_type = 'CS_MSOA'; t.cstr_date = anchor; } else if (t.cstr_type === 'CS_MSOA') { t.cstr_type = ''; t.cstr_date = ''; }
  }
  let moved: string[] = [], paced = 0, last: ScheduleResult | undefined;
  for (let pass = 1; pass <= PACE_PASSES; pass++) {
    const s = scheduleProjects(db, projIds, o.options ?? {});
    last = s;
    if (!s.ok) return { ok: false, error: s.findings.filter((f) => f.severity === 'error').map((f) => f.message).join(' ') || 'the schedule failed', passes: pass, paced, unpaced: [], schedule: s };
    const ops: unknown[] = [];
    moved = [];
    for (const [projId, m] of models) {
      const proj = rows(db, 'PROJECT').find((p) => p.proj_id === projId);
      if (!proj) continue;
      const byCode = new Map(rows(db, 'TASK').filter((t) => t.proj_id === projId).map((t) => [t.task_code, t]));
      for (const t of m.tasks) {
        const d = locationDurations(m, t);
        for (const seg of t.segments) {
          if (seg.timing === 'asap') continue;
          const locs = t.order.slice(t.order.indexOf(seg.from), t.order.indexOf(seg.to) + 1).filter((c) => d.has(c));
          // from the last location back: each finishes as the next starts
          for (let k = locs.length - 2; k >= 0; k--) {
            const a = byCode.get(activityId(t.code, locs[k])), b = byCode.get(activityId(t.code, locs[k + 1]));
            if (!a || !b || a.act_start_date) continue;
            const c = cal.get(a.clndr_id) ?? cal.fallback(proj.clndr_id);
            const nextStart = parseP6Date(b.act_start_date || b.early_start_date), start = parseP6Date(a.early_start_date);
            if (nextStart == null || start == null) continue;
            const want = c.subWork(nextStart, Number(a.remain_drtn_hr_cnt || a.target_drtn_hr_cnt || 0) * 60);
            const date = formatP6Date(c.nextWorkStart(want));
            // already continuous (or later than it needs to be), at the dates' own resolution: P6 keeps dates to the minute, and a
            // duration such as 21.33 h left a fraction of a minute that "moved" the activity on every pass, so a paced trade was
            // reported unpaced ("continuity fights the logic") after the last pass (item 64, found by its before / after test)
            const at = parseP6Date(date);
            if (at == null || at <= start) continue;
            ops.push({ op: 'update_activity', id: a.task_code, project: proj.proj_short_name, constraint: { type: 'start_on_or_after', date } });
            // the activity moves now, so the one before it is measured against its new start in this same pass
            a.early_start_date = date;
            moved.push(t.code);
          }
        }
      }
    }
    if (!ops.length) return { ok: true, passes: pass, paced: (paced = new Set([...models.values()].flatMap((m) => m.tasks.filter((t) => t.segments.some((g) => g.timing !== 'asap')).map((t) => t.code))).size), unpaced: [], schedule: s };
    const r = applyOps(db, ops, { hoursPerDay: o.hoursPerDay });
    if (!r.ok) return { ok: false, error: r.error!.message, passes: pass, paced, unpaced: [] };
  }
  // still moving after PACE_PASSES passes: continuity fights the logic (e.g. a link back from a later trade); it yields
  return { ok: true, passes: PACE_PASSES, paced, unpaced: [...new Set(moved)], ...(last ? { schedule: scheduleProjects(db, projIds, o.options ?? {}) } : {}) };
}
