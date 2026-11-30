// The desktop app's live tools as its embedded agent gets them (item 29.5, owner 2026-11-30): one ui tool for the screen, edit and
// report as the engine's, save for the engine; every argument a call gave and nothing used is said (29.5.1). The steps on screen
// (the cursor, the dialogs) need the app: tests/e2e/whiq-tools.ts and tests/e2e/print.ts run them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIVE_LOOKUPS } from '../core/query/liveTools.ts';
import { livePart, liveTools, runLive, UI_ACTIONS } from '../renderer/ai/live.ts';
import { unusedNotes } from '../renderer/ai/liveBridge.ts';

const tool = (n: string) => [...liveTools(), ...LIVE_LOOKUPS].find((t) => t.name === n)!;

test('the window offers ui, edit and report on screen; the bespoke tools are gone (undo, print options, the four report tools, the five screen tools)', () => {
  assert.deepEqual(liveTools().map((t) => t.name), ['ui', 'edit', 'report']);
  const ui = tool('ui');
  assert.deepEqual((ui.parameters as any).properties.action.enum, ['screen', 'menu', 'click', 'type', 'select']);
  // what the removed tools did is said where it is now done: Undo and Redo, Page Setup and printing, through ui
  assert.match(ui.description, /Edit > Undo and Edit > Redo/);
  assert.match(ui.description, /File > Page Setup\.\.\. \(paper, margins, text size, what is printed, the printed columns, Gantt options, timescale, header and footer\)/);
  assert.match(ui.description, /row is the text of the row it is in/);
  // the page count the print-options tool answered: where it is now (owner 2026-11-30)
  assert.match(ui.description, /Page Setup does not show how many pages the printout has: the user sees it in Print Preview; to know it yourself, read the PDF once the user has saved it/);
  assert.ok((tool('edit').parameters as any).properties.operations.items.properties.op.enum.includes('create_report'));
  assert.match(tool('edit').description, /create_report, sent alone/);
  assert.deepEqual((tool('report').parameters as any).properties.action.enum, ['list', 'run']);
  for (const t of liveTools()) assert.ok(!/ui_menu|ui_click|ui_type|ui_screen|select_activity|edit_project|export_project|set_print_options|open_report|run_report_dialog|list_reports/.test(t.description), `${t.name} names no removed tool`);
});

test('each part of ui and report says what it takes; an argument of another part is said with the part that takes it (29.5.1)', () => {
  assert.deepEqual(livePart('ui', {})!.takes, ['action']);
  assert.deepEqual(livePart('ui', { action: 'click' })!.takes, ['action', 'target', 'row']);
  assert.deepEqual(unusedNotes(tool('ui'), { action: 'click', target: 'OK', path: 'File > New...', speed: 2 }), [
    'path was not used: ui {action: click} does not take it (ui {action: menu} does). ui {action: click} takes: action, target, row.',
    'speed was not used: ui {action: click} does not take it. ui {action: click} takes: action, target, row.',
  ]);
  assert.deepEqual(unusedNotes(tool('report'), { action: 'run', report: 'R1', output: 'pdf', max_rows: 5 }), [
    'max_rows was not used: report {action: run, output} does not take it (report {action: run} does). report {action: run, output} takes: action, report, output.',
  ]);
  assert.deepEqual(unusedNotes(tool('report'), { report: 'R1' }), ['report was not used: report {action: list} does not take it (report {action: run, output}, report {action: run} does). report {action: list} takes: action.']);
  assert.deepEqual(unusedNotes(tool('report'), { action: 'run', report: 'R1', weeks: 4, offset: 0, max_rows: 5 }), []);
  assert.deepEqual(unusedNotes(tool('edit'), { operations: [], handle: 'h1' }), ['handle was not used: edit does not take it. edit takes: operations.']);
  // a lookup by its schema, a section by its own arguments
  assert.deepEqual(unusedNotes(tool('project_summary'), { wbs: { depth: 2, deep: 3 }, colour: 'red' }).map((n) => n.split(':')[0]), ['wbs.deep was not used', 'colour was not used']);
  assert.deepEqual(unusedNotes(tool('get_activity'), { activity_id: 'A1', trace: true }), []);
  // usage by its kind: earned value takes no resource or page; the resources' summary does
  assert.deepEqual(unusedNotes(tool('usage'), { of: 'activities', resource: 'R1', limit: 5 }).map((n) => n.split(' (')[0]), ['resource was not used: usage {of: activities} does not take it', 'limit was not used: usage {of: activities} does not take it']);
  assert.deepEqual(unusedNotes(tool('usage'), { of: 'resources', resource: 'R1', limit: 5, period: 'none' }), []);
  assert.match(unusedNotes(tool('usage'), { resource: 'R1' })[0], /^resource was not used: usage \{of: activities\} does not take it \(usage \{of: resources\} does\)\. usage \{of: activities\} takes: of, period, project\.$/);
  // report's pages by the engine's names
  assert.deepEqual(unusedNotes(tool('report'), { action: 'run', report: 'R1', max_rows: 10, offset: 10, limit: 5 }).map((n) => n.split(':')[0]), ['limit was not used']);
  for (const [act, keys] of Object.entries(UI_ACTIONS)) assert.deepEqual(unusedNotes(tool('ui'), { action: act, ...Object.fromEntries(keys.map((k) => [k, 'x'])) }), [], act);
});

test('report refuses an action it does not have, naming its own, and a run without a report; create_report mixed with other operations is refused, nothing changed (ui\u2019s refusals, which carry the screen: tests/live-screen.test.ts)', async () => {
  assert.deepEqual(await runLive('report', { action: 'open' }), { error: 'report: action "open" is not an accepted value. action is one of: list, run.' });
  assert.deepEqual(await runLive('report', { action: 'run' }), { error: 'report {action: run} needs report. Nothing was done.' });
  assert.deepEqual(await runLive('report', { action: 'run', output: 'pdf', report: '' }), { error: 'report {action: run, output} needs report. Nothing was done.' });
  const mixed = await runLive('edit', { operations: [{ op: 'create_report', name: 'R', subject: 'activities' }, { op: 'add_activity', id: 'A1' }] }) as { error: string };
  assert.match(mixed.error, /^create_report is an operation of its own: send it alone .* Nothing was changed\.$/);
  // the list answers as the engine's: {reports: [...]}, so a note can ride on it
  const list = await runLive('report', {}) as { reports: { id: string; name: string }[] };
  assert.ok(Array.isArray(list.reports) && list.reports.length > 0 && list.reports.every((r) => r.id && r.name));
});
