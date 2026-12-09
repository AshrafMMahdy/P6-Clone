// Builds tests/fixtures/asta/synthetic.pp (item 61): an Asta Powerproject .pp made here, with no one's data in it — Asta's own tables
// (schema.sql, the columns Powerproject 13+ writes; no rows) and a small programme of our own: a finished task, one in progress, one not
// started, a milestone, their links, a 5-day calendar with one holiday, and the report date the progress was reported to. MPXJ reads it
// as it reads a real .pp (tests/asta-pp.test.ts). Run: node tests/fixtures/asta/make-synthetic-pp.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'synthetic.pp');
rmSync(out, { force: true });
const db = new DatabaseSync(out);
db.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));

const put = (table, row) => {
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
};
const P = { PROJID: 0 };
/** Asta's duration text: hours as a double between < and > */
const num = (h) => h.toExponential(15).replace('e+', 'E+').replace(/E\+(\d)$/, 'E+0$1');
const hours = (h) => (h ? `0,0,<${num(h)}>,` : '0,0,0,');
/** A Julian day number (Asta writes calendar exceptions as days counted that way) */
const jd = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000 + 2440587.5 + 0.5);

put('DODSCHEM', { SCHVER: 170101 });
put('PROJECT_SUMMARY', { ...P, ID: 1, PROJECT_START: '2026-03-02 08:00:00', PROJECT_END: '2026-04-20 17:00:00', SHORT_NAME: 'ASTA-TEST', LONG_NAME: 'Asta reader test programme', DURATION_TIME_UNIT: 13, PROGRESS_METHOD: 8,
  DURATION: `1,0,<${num(1185)}>,` /* the programme's span in elapsed hours, as Asta keeps it */ });
put('PROGRESS_PERIOD', { ...P, ID: 8, REPORT_DATE: '2026-03-16 00:00:00', NAME: 'Project Report Date' });
put('USERR', { ...P, ID: 45, NAME: 'Planner', CURRENT_PROGRESS_PERIOD: 8 });
for (const [id, name, type, bit] of [[4, 'Non Working', 1, 4], [5, 'Working', 0, 8], [6, 'Holiday', 1, 16]]) put('EXCEPTIONN', { ...P, ID: id, NAME: name, EXCEPTION_TYPE: type, UNIQUE_BIT_FIELD: bit });
// Monday to Friday 08:00-12:00 and 13:00-17:00, the weekend off (Asta's shift text, one day after another)
const day = (name, work) => (work ? `<"${name}">,5,4,0,80000,5,80000,120000,4,120000,130000,5,130000,170000,4,170000,0,` : `<"${name}">,3,4,0,90000,70,90000,170000,4,170000,0,`);
put('WORK_PATTERN', { ...P, ID: 2, NAME: '8hr-day, 5 day Week', DEFAULT_OFFSET: 2, DEFAULT_ALIGNMENT_DATE: '1999-11-30 00:00:00',
  SHIFTS: `7:1,${day('Sunday', false)}2,${day('Monday', true)}3,${day('Tuesday', true)}4,${day('Wednesday', true)}5,${day('Thursday', true)}6,${day('Friday', true)}7,${day('Saturday', false)}` });
// one holiday: Friday 3 April 2026 (from the day to the next, exception 6, Holiday)
put('CALENDAR', { ...P, ID: 3, NAME: '5 day week', DOMINANT_WORK_PATTERN: 2, WORK_PATTERNS: '1:1,2,19900101,19900101,20991231,', EXCEPTIONS: `1:${jd('2026-04-03')} 0,${jd('2026-04-04')} 0,6,` });

// the programme (an expanded task that is the project) on the root bar, and the bar its work sits on
put('BAR', { ...P, ID: 36, BAR_START: '2026-03-02 08:00:00', BAR_FINISH: '2026-04-20 17:00:00', NATURAL_ORDER: 1, NAME: 'Programme' });
put('EXPANDED_TASK', { ...P, ID: 37, BAR: 36, NAME: 'Programme', IS_PROJECT: 1, CALENDAR: 3, DURATION_TIME_UNIT: 22, OVERALL_PERCENT_COMPLETE: 0, LINKABLE_START: '2026-03-02 08:00:00', LINKABLE_FINISH: '2026-04-20 17:00:00' });
put('BAR', { ...P, ID: 100, EXPANDED_TASK: 37, BAR_START: '2026-03-02 08:00:00', BAR_FINISH: '2026-04-20 17:00:00', NATURAL_ORDER: 2, NAME: 'Works' });

// as Asta keeps a task (read from a real .pp): GIVEN_DURATION and DURATION what is left to do, ACTUAL_DURATION what is done,
// PLANNED_DURATION the whole; a started task's remaining work starts at GIVEN_START = RESUME; LINKABLE_START / _FINISH the bar's ends
const task = (id, name, start, finish, total, done, pct, resume) => put('TASK', { ...P, ID: id, BAR: 100, NAME: name, CALENDAR: 3, UNIQUE_TASK_ID: String(id),
  DURATION_TIME_UNIT: 22, GIVEN_DURATION: hours(total - done), DURATION: hours(total - done), PLANNED_DURATION: hours(total), ACTUAL_DURATION: hours(done),
  GIVEN_START: resume ?? start, ...(resume ? { RESUME: resume } : {}), LINKABLE_START: start, LINKABLE_FINISH: finish, EARLY_START_DATE: resume ?? start,
  EARLY_END_DATE_RS: finish, OVERALL_PERCENT_COMPLETE: pct, OVERALL_PERCENT_COMPL_WEIGHT: 1 });
// reported to Monday 16 March 2026: set-up finished, foundations half done (the rest from the report date on), the frame not started —
// 20 working days over Good Friday (3 April, the calendar's holiday), so it finishes on Monday 20 April, not Friday 17 April
task(201, 'Site set-up', '2026-03-02 08:00:00', '2026-03-06 17:00:00', 40, 40, 100);
task(202, 'Foundations', '2026-03-09 08:00:00', '2026-03-20 17:00:00', 80, 40, 50, '2026-03-16 08:00:00');
task(203, 'Frame', '2026-03-23 08:00:00', '2026-04-20 17:00:00', 160, 0, 0);
put('MILESTONE', { ...P, ID: 204, BAR: 100, NAME: 'Frame complete', CALENDAR: 3, GIVEN_DATE_TIME: '2026-04-20 17:00:00', ACTUAL_DURATION: hours(0), LINKABLE_START: '2026-04-20 17:00:00', LINKABLE_FINISH: '2026-04-20 17:00:00', DURATION: '0,0,0,', DURATION_TIME_UNIT: 23 });
// the progress: a completed section of each started task (its share of the task, its dates, the hours done in it)
put('TASK_COMPLETED_SECTION', { ...P, ID: 301, TASK: 201, OVERALL_PERCENT_COMPLETE: 100, ACTUAL_START: '2026-03-02 08:00:00', ACTUAL_END: '2026-03-06 17:00:00', DURATION: hours(40), LINKABLE_START: '2026-03-02 08:00:00', LINKABLE_FINISH: '2026-03-06 17:00:00', DURATION_TIME_UNIT: 22 });
put('TASK_COMPLETED_SECTION', { ...P, ID: 302, TASK: 202, OVERALL_PERCENT_COMPLETE: 50, ACTUAL_START: '2026-03-09 08:00:00', ACTUAL_END: '2026-03-13 17:00:00', DURATION: hours(40), LINKABLE_START: '2026-03-09 08:00:00', LINKABLE_FINISH: '2026-03-13 17:00:00', DURATION_TIME_UNIT: 22 });
// finish to start, no lag (LINK_KIND 0)
for (const [id, from, to] of [[401, 201, 202], [402, 202, 203], [403, 203, 204]]) put('LINK', { ...P, ID: id, START_TASK: from, END_TASK: to, LINK_KIND: 0, START_LAG_TIME: '0,0,0,', END_LAG_TIME: '0,0,0,', START_LAG_TIME_UNIT: 23, END_LAG_TIME_UNIT: 23 });
db.close();
console.log(`written ${out}`);
