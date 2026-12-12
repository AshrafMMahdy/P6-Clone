import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseXer } from '../core/xer/parse.ts';
import { printProblem } from '../renderer/print/check.ts';
import { printPages } from '../renderer/print/schedule.ts';
import { SAMPLES_DIR } from './helpers.ts';

// (item 68, review) the print check shared by the MCP server and the CLI: what P6 takes, refused in words otherwise
test('a print is checked as P6 takes it, for the schedule and a report', () => {
  const db = parseXer(new Uint8Array(readFileSync(join(SAMPLES_DIR, 'Baseline Zone 2 Rev.01.xer')))).db;
  const type = db.tables.ACTVTYPE.rows[0];
  const says = (a: Record<string, unknown>, kind: 'schedule' | 'report' = 'schedule') => printProblem(db, a, kind)?.message ?? '';
  // grouping by an activity code type is P6's Group and Sort by a code; it prints in bands of that code
  assert.equal(says({ group_by: `code:${type.actv_code_type_id}` }), '');
  const projIds = [db.tables.PROJECT.rows[0].proj_id];
  const grouped = printPages(db, { projIds, setup: { content: 'table' }, groupBy: `code:${type.actv_code_type_id}` });
  assert.ok(grouped.activities > 0);
  assert.match(says({ group_by: 'code:nope' }), /group_by takes "wbs", "none" or "code:<activity code type id>"/);
  assert.ok(printProblem(db, { group_by: 'phase' }, 'schedule')!.hint.includes(`code:${type.actv_code_type_id} (${type.actv_code_type})`));
  // a name every object has is not a filter
  assert.match(says({ filter: 'toString' }), /filter "toString" is not a filter/);
  assert.equal(says({ filter: 'critical' }), '');
  // the timescale's own dates: real ones, both, in order, with range "custom"
  assert.equal(says({ settings: { range: 'custom', from: '2026-01-05', to: '2026-03-01' } }), '');
  assert.match(says({ settings: { range: 'custom', from: '2026-02-31', to: '2026-03-01' } }), /settings.from takes a date that exists/);
  assert.match(says({ settings: { range: 'custom', from: '2026-01-05' } }), /needs settings.from and settings.to/);
  assert.match(says({ settings: { range: 'custom', from: '2026-05-01', to: '2026-03-01' } }), /is after settings.to/);
  assert.match(says({ settings: { from: '2026-01-05', to: '2026-03-01' } }), /only with settings.range "custom"/);
  // camelCase is taken as snake_case is, the font path too
  assert.equal(says({ settings: { fontPt: 9, fontPath: '/fonts/x.ttf', showLinks: true } }), '');
  // a report's PDF takes its page only, and settings only for a PDF
  assert.equal(says({ settings: { paper: 'A3', landscape: true, font_pt: 8, header: false }, path: 'r.pdf' }, 'report'), '');
  assert.match(says({ settings: { content: 'gantt' }, path: 'r.pdf' }, 'report'), /settings.content is not a print setting of a report/);
  assert.match(says({ settings: { paper: 'A3' }, path: 'r.csv' }, 'report'), /"r.csv" is not a PDF/);
  assert.match(says({ settings: { paper: 'A3' } }, 'report'), /without a path the rows come back/);
  // a report has no filter, grouping or sort of the schedule's to check
  assert.equal(says({ group_by: 'anything' }, 'report'), '');
});
