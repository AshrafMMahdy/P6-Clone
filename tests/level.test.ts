import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleProjects } from '../core/schedule/cpm.ts';
import { levelResources } from '../core/level/level.ts';
import { assignResource, recalcAssignment } from '../core/resource/assign.ts';
import type { Db, Row } from '../core/db.ts';

const CAL = '(0||CalendarData()((0||DaysOfWeek()((0||1()())(0||2()((0||0(s|08:00|f|16:00)())))(0||3()((0||0(s|08:00|f|16:00)())))(0||4()((0||0(s|08:00|f|16:00)())))(0||5()((0||0(s|08:00|f|16:00)())))(0||6()((0||0(s|08:00|f|16:00)())))(0||7()())))(0||Exceptions()())))';
const tbl = (name: string, rs: Row[]) => ({ name, fields: [...new Set(rs.flatMap((r) => Object.keys(r)))], rows: rs });

function db2(): Db {
  const task = (id: string, code: string): Row => ({ task_id: id, proj_id: '1', wbs_id: '10', clndr_id: '1', task_code: code, task_type: 'TT_Task', duration_type: 'DT_FixedDUR2', target_drtn_hr_cnt: '16', remain_drtn_hr_cnt: '16', act_start_date: '', act_end_date: '', priority_type: 'PT_Normal' });
  return { tables: {
    PROJECT: tbl('PROJECT', [{ proj_id: '1', proj_short_name: 'P', clndr_id: '1', plan_start_date: '2024-01-08 00:00', last_recalc_date: '2024-01-08 00:00' }]),
    CALENDAR: tbl('CALENDAR', [{ clndr_id: '1', default_flag: 'Y', clndr_name: 'Std', clndr_data: CAL }]),
    PROJWBS: tbl('PROJWBS', [{ wbs_id: '10', proj_id: '1', parent_wbs_id: '', proj_node_flag: 'Y' }]),
    RSRC: tbl('RSRC', [{ rsrc_id: '7', rsrc_short_name: 'CREW', rsrc_name: 'Crew', rsrc_type: 'RT_Labor', def_qty_per_hr: '1', max_qty_per_hr: '1' }]),
    RSRCRATE: tbl('RSRCRATE', [{ rsrc_rate_id: '1', rsrc_id: '7', start_date: '', cost_per_qty: '50', max_qty_per_hr: '1' }]),
    TASK: tbl('TASK', [task('100', 'A'), task('101', 'B')]),
    TASKPRED: tbl('TASKPRED', []),
  } };
}

test('two parallel activities sharing a one-unit resource are serialised', () => {
  const db = db2();
  scheduleProjects(db, ['1']);
  for (const t of db.tables.TASK.rows) assignResource(db, t, '7');
  const a = db.tables.TASKRSRC.rows[0];
  assert.equal(a.target_qty, '16');
  assert.equal(a.target_cost, '800');
  const r = levelResources(db, ['1'], {});
  assert.equal(r.delayed, 1);
  const [A, B] = db.tables.TASK.rows;
  // P6's default, "Preserve scheduled early and late dates": the leveled dates are the Remaining Early dates, the early dates stay as scheduled
  assert.deepEqual([A.restart_date, B.restart_date, B.early_start_date], ['2024-01-08 08:00', '2024-01-10 08:00', '2024-01-08 08:00']);
  assert.match(r.log, /delayed/);
});

test('fixed units: changing units changes duration; fixed duration: changes units/time', () => {
  const db = db2();
  const t = db.tables.TASK.rows[0];
  const a = assignResource(db, t, '7');
  recalcAssignment(db, t, a, 'target_qty', 32);
  assert.equal(t.target_drtn_hr_cnt, '16');
  assert.equal(a.target_qty_per_hr, '2');
  t.duration_type = 'DT_FixedQty';
  recalcAssignment(db, t, a, 'target_qty', 64);
  assert.equal(t.target_drtn_hr_cnt, '32');
  assert.equal(a.target_cost, '3200');
});

test('item 30: "Consider assignments in other projects with priority equal/higher than" - the other project\'s work holds the resource first and is not moved', () => {
  const db = db2();
  // a second project B (Project Leveling Priority 1) with one activity on the same one-unit crew, the same days as A and B of project 1
  db.tables.PROJECT.rows.push({ proj_id: '2', proj_short_name: 'Q', clndr_id: '1', plan_start_date: '2024-01-08 00:00', last_recalc_date: '2024-01-08 00:00', priority_num: '1' });
  db.tables.PROJECT.rows[0].priority_num = '10';
  db.tables.PROJWBS.rows.push({ wbs_id: '20', proj_id: '2', parent_wbs_id: '', proj_node_flag: 'Y' });
  db.tables.TASK.rows.push({ task_id: '200', proj_id: '2', wbs_id: '20', clndr_id: '1', task_code: 'Q1', task_type: 'TT_Task', duration_type: 'DT_FixedDUR2', target_drtn_hr_cnt: '16', remain_drtn_hr_cnt: '16', act_start_date: '', act_end_date: '', priority_type: 'PT_Normal' });
  scheduleProjects(db, ['1', '2']);
  for (const t of db.tables.TASK.rows) assignResource(db, t, '7');
  const so = (flag: string, prio: string) => { db.tables.SCHEDOPTIONS = tbl('SCHEDOPTIONS', [{ proj_id: '1', level_outer_assign_flag: flag, level_outer_assign_priority: prio }]); };
  const level = () => { const d = structuredClone(db); levelResources(d, ['1'], {}); return d.tables.TASK.rows.filter((t) => t.proj_id === '1').map((t) => t.restart_date); };
  // off: project 1 alone, A then B
  so('N', '5');
  assert.deepEqual(level(), ['2024-01-08 08:00', '2024-01-10 08:00']);
  // on, Q's priority 1 within 5: Q holds the crew on its two days, A and B follow
  so('Y', '5');
  assert.deepEqual(level(), ['2024-01-10 08:00', '2024-01-12 08:00']);
  // on, but Q's priority 1 is not within 0 (a priority of 0 or better): not considered
  so('Y', '0');
  assert.deepEqual(level(), ['2024-01-08 08:00', '2024-01-10 08:00']);
  // Q itself is never moved by a leveling of project 1
  const d = structuredClone(db); so('Y', '5'); levelResources(d, ['1'], {});
  assert.equal(d.tables.TASK.rows.find((t) => t.task_id === '200')!.restart_date || d.tables.TASK.rows.find((t) => t.task_id === '200')!.early_start_date, '2024-01-08 08:00');
});
