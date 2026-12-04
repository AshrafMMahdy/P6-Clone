// Item 30: P6's Suspend / Resume dates in the calculation (Oracle: the suspend/resume period behaves like non-work time for task and resource
// dependent activities; a Suspend date with no Resume date is ignored; the remaining work starts at the Resume date).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleProjects } from '../core/schedule/cpm.ts';
import type { Db, Row } from '../core/db.ts';

const CAL = '(0||CalendarData()((0||DaysOfWeek()((0||1()())(0||2()((0||0(s|08:00|f|16:00)())))(0||3()((0||0(s|08:00|f|16:00)())))(0||4()((0||0(s|08:00|f|16:00)())))(0||5()((0||0(s|08:00|f|16:00)())))(0||6()((0||0(s|08:00|f|16:00)())))(0||7()())))(0||Exceptions()())))';
const tbl = (name: string, rs: Row[]) => ({ name, fields: [...new Set(rs.flatMap((r) => Object.keys(r)))], rows: rs });

function db(task: Partial<Row>): Db {
  return { tables: {
    PROJECT: tbl('PROJECT', [{ proj_id: '1', proj_short_name: 'P', clndr_id: '1', plan_start_date: '2024-01-08 00:00', last_recalc_date: '2024-01-10 08:00' }]),
    CALENDAR: tbl('CALENDAR', [{ clndr_id: '1', default_flag: 'Y', clndr_name: 'Std', clndr_data: CAL }]),
    PROJWBS: tbl('PROJWBS', [{ wbs_id: '10', proj_id: '1', parent_wbs_id: '', proj_node_flag: 'Y' }]),
    TASK: tbl('TASK', [
      { task_id: '100', proj_id: '1', wbs_id: '10', clndr_id: '1', task_code: 'A', task_type: 'TT_Task', duration_type: 'DT_FixedDUR2', target_drtn_hr_cnt: '40', remain_drtn_hr_cnt: '24', act_start_date: '2024-01-08 08:00', act_end_date: '', suspend_date: '', resume_date: '', ...task },
      { task_id: '101', proj_id: '1', wbs_id: '10', clndr_id: '1', task_code: 'B', task_type: 'TT_Task', duration_type: 'DT_FixedDUR2', target_drtn_hr_cnt: '8', remain_drtn_hr_cnt: '8', act_start_date: '', act_end_date: '' },
    ]),
    TASKPRED: tbl('TASKPRED', [{ task_pred_id: '1', task_id: '101', pred_task_id: '100', pred_type: 'PR_FS', lag_hr_cnt: '0' }]),
  } };
}
const dates = (d: Db) => d.tables.TASK.rows.map((t) => [t.task_code, t.early_start_date, t.early_end_date]);

test('suspended with a later Resume date: the remaining work starts at the Resume date, and its successor after it', () => {
  const d = db({ suspend_date: '2024-01-09 16:00', resume_date: '2024-01-15 08:00' });
  assert.ok(scheduleProjects(d, ['1']).ok);
  assert.deepEqual(dates(d), [['A', '2024-01-15 08:00', '2024-01-17 16:00'], ['B', '2024-01-18 08:00', '2024-01-18 16:00']]);
});

test('no Resume date, a Resume date before the data date, or a Resume date not after the Suspend date: the remaining work starts at the data date', () => {
  for (const t of [{ suspend_date: '2024-01-09 16:00' }, { suspend_date: '2024-01-08 16:00', resume_date: '2024-01-09 08:00' }, { suspend_date: '2024-01-16 08:00', resume_date: '2024-01-15 08:00' }]) {
    const d = db(t);
    assert.ok(scheduleProjects(d, ['1']).ok);
    assert.deepEqual(dates(d)[0], ['A', '2024-01-10 08:00', '2024-01-12 16:00'], JSON.stringify(t));
  }
});

test('a level of effort or a milestone is not suspended (P6 takes Suspend / Resume on task and resource dependent activities only)', () => {
  const d = db({ task_type: 'TT_LOE', suspend_date: '2024-01-09 16:00', resume_date: '2024-01-15 08:00' });
  assert.ok(scheduleProjects(d, ['1']).ok);
  assert.notEqual(dates(d)[0][1], '2024-01-15 08:00');
});
