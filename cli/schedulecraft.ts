#!/usr/bin/env node
// ScheduleCraft CLI — same core as the desktop app.
import { readFileSync, writeFileSync } from 'node:fs';
import { detectFormat, importChecks, readRaw, type Format } from '../renderer/io.ts';
import type { TextEncodingName } from '../core/encoding.ts';
import { findUnicodeFont } from '../renderer/print/system-font.ts';
import { writeOut } from './commands.ts';
import { validateXer } from '../core/xer/validate.ts';
import { NEW_XER_NOTE, NEW_XER_VERSION, writeXer } from '../core/xer/write.ts';
import { namesText } from '../core/notes.ts';
import { diffDbs, compareSchedules, compareText } from '../core/diff.ts';
import { worst, type Finding } from '../core/findings.ts';
import type { Db } from '../core/db.ts';
import { applyOps } from '../core/project/ops.ts';
import { runTool } from '../core/query/tools.ts';
import { reviewSchedule, reviewText } from '../core/query/review.ts';
import { makeCtx } from '../core/project/ctx.ts';
import { scheduleProjects } from '../core/schedule/cpm.ts';
import { syncAssignmentDates } from '../core/resource/assign.ts';
import { parseP6Date, formatP6Date } from '../core/dates.ts';

/** Plain-text rendering of a lookup result: tables for lists of objects, key: value otherwise. */
function queryText(v: unknown, indent = ''): string {
  if (Array.isArray(v)) {
    if (v.length && typeof v[0] === 'object' && v[0] && !Array.isArray(v[0])) {
      const cols = [...new Set(v.flatMap((r) => Object.keys(r as object)))];
      const cell = (x: unknown) => (x == null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x));
      // AGREED LIMIT (owner, 2026-11-28): 40 characters a cell in the text table — a column is never wider — why: item 26 rule 3, a list or text cut in an answer says so and
      // where the whole is — arbitrary by agreement (a terminal layout); the line under the table says when a cell was cut, and --json gives every cell whole
      const W = 40, w = cols.map((c) => Math.min(W, Math.max(c.length, ...v.map((r) => cell((r as Record<string, unknown>)[c]).length))));
      const cut = v.some((r) => cols.some((c) => cell((r as Record<string, unknown>)[c]).length > W));
      return [cols.map((c, i) => c.padEnd(w[i])).join('  '), ...v.map((r) => cols.map((c, i) => cell((r as Record<string, unknown>)[c]).slice(0, W).padEnd(w[i])).join('  ')), ...(cut ? [`(cells longer than ${W} characters are cut here; --json gives them whole)`] : [])].map((l) => indent + l).join('\n');
    }
    return v.map((x) => indent + '- ' + (typeof x === 'object' ? JSON.stringify(x) : String(x))).join('\n');
  }
  if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => (x && typeof x === 'object' ? `${indent}${k}:\n${queryText(x, indent + '  ')}` : `${indent}${k}: ${x ?? ''}`)).join('\n');
  return indent + String(v);
}


const USAGE = `schedulecraft <command> [options]

  Input files: XER, P6 XML, Microsoft Project XML or MPX (detected from the content). --out writes P6 XML
  when the path ends in .xml, else XER. XER text encoding is recognised (Windows-1252, 1256 Arabic, 1251, 1253,
  1255, 1250, GBK, Big5, Shift_JIS, UTF-8); --encoding <name> forces one when reading, --out-encoding when writing
  (default: the code page P6 would use for the text).

  new      --id P1 --name "Tower A" --start 2026-03-01 --currency EUR --out p1.xer [--version 19.12]
           (--currency: the base currency costs are kept in, an ISO 4217 code: never assumed)
  edit     <file.xer> --ops ops.json|- --out out.xer [--schedule] [--data-date D] [--hours-per-day 8] [--json]
           Operations (JSON array, applied as one transaction): add_project, set_project, add_calendar,
           add_holidays, add_wbs, add_activity, update_activity, delete_activity, dissolve_activity,
           add_relationship, update_relationship, delete_relationship, add_resource, assign_resource,
           unassign_resource. See README.
  query    <file.xer> summary|find|activity <ID>|wbs [code]|critical|resources [ID] [filters] [--json]
           find filters: --text --status not_started|in_progress|completed --critical --not-critical --wbs
                         --resource --starts-after --starts-before --finishes-after --finishes-before
                         --code "[TYPE=]value" --max-float --min-float --milestones --sort start|finish|total_float|duration --limit N
  review   <file.xer> [--json]                         Schedule quality review. Exit 0 pass, 1 warnings, 3 failures
  validate <file.xer> [--json]                       P6-style import diagnostics. Exit 0 ok/warnings, 1 errors, 2 fatal
  schedule <file.xer> [--data-date YYYY-MM-DD] [--out out.xer] [--version 19.12] [--json]
  progress <file.xer> --data-date YYYY-MM-DD --out out.xer [--version v]
  level    <file.xer> --out out.xer [--version v]
  export   <file.xer> --version <v> --out <path> [--format xer|xml]
  print    <file.xer> --out schedule.pdf|.html [--settings json|file.json] [--project ID] [--filter F] [--group wbs|none]
           [--sort S] [--paper A3] [--portrait] [--content both|table|gantt] [--columns task_code,task_name,...]
           [--links] [--no-legend] [--font file.ttf]   Prints the Activities layout like P6 (all pages). Arabic and
           other scripts use a TrueType font: --font, SCHEDULECRAFT_FONT, or a system font (DejaVu Sans, Noto, Arial...)
  export-excel <file.xer> --out schedule.xlsx [--project ID] [--sheets TASK,PROJCOST,...] [--columns '{"TASK":["task_code","actv_code_*"]}'] [--describe]   P6-style spreadsheet (TASK, TASKPRED, PROJCOST, RSRC, TASKRSRC; --columns picks each sheet's columns, --describe lists them)
  import-excel <file.xer> <sheet.xlsx> [--project ID] --out out.xer [--schedule] [--dry-run] [--json]
           Updates the project from the spreadsheet (one transaction). Exit 65 if a row is refused
  reports  <file.xer> [--json]                         Reports available (P6 standard reports by group)
  report   <file.xer> <id|name> [--out r.pdf|r.html|r.csv|r.xlsx] [--project ID] [--weeks N] [--settings json] [--json]
           Run a report (Tools > Reports). --definition json|file runs a Report Wizard definition instead of <id|name>
  diff     <a.xer> <b.xer> [--json]                   Table-level differences (rows keyed by internal ids). Exit 1 if any
  compare  <old.xer> <new.xer> [--json] [--hours-per-day 8]
           Schedule comparison like P6's Claim Digger: projects, WBS (code path), activities (Activity ID) and
           relationships (pred -> succ type) added, deleted and changed; renumbered internal ids do not matter. Exit 1 if any
`;

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i > 0 ? args[i + 1] : undefined; };
const flag = (name: string) => args.includes(`--${name}`);
const BOOL = new Set(['--driving', '--json', '--schedule', '--critical', '--not-critical', '--milestones', '--links', '--portrait', '--dry-run', '--no-legend']);
const positional: string[] = [];
for (let i = 1; i < args.length; i++) {
  if (args[i].startsWith('--')) { if (!BOOL.has(args[i])) i++; }
  else positional.push(args[i]);
}
/** --hours-per-day: hours a day for durations given in days (default 8, P6's own); refused when it is not a number of hours above 0 and at most 24 */
const hpd = () => { const v = opt('hours-per-day'); if (v == null) return 8; const n = Number(v); if (!v.trim() || !Number.isFinite(n) || n <= 0 || n > 24) throw new Error(`--hours-per-day must be a number of hours above 0 and at most 24 (got "${v}").`); return n; };

/** Read an XER, P6 XML, Microsoft Project XML or MPX file (by content and extension). */
function load(path: string): { db: Db; findings: Finding[]; format: Format } {
  if (!path) throw new Error('No file given.');
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(readFileSync(path)); } catch (e) { throw new Error(`Cannot read ${path}: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : (e as Error).message}`); }
  const format = detectFormat(path, bytes);
  return { ...readRaw(bytes, format, (opt('encoding') as TextEncodingName | undefined) ?? 'auto'), format };
}

/** --project ID, or every project in the file. */
function pickProjects(db: Db): string[] {
  const projs = (db.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of);
  const ids = opt('project') ? projs.filter((p) => p.proj_short_name === opt('project')).map((p) => p.proj_id) : projs.map((p) => p.proj_id);
  if (!ids.length) throw new Error(`No project "${opt('project')}" (in the file: ${projs.map((p) => p.proj_short_name).join(', ')}).`);
  return ids;
}

function printFindings(f: Finding[]): void {
  for (const x of f) {
    const where = [x.table, x.row != null ? `row ${x.row}` : '', x.field].filter(Boolean).join(' ');
    console.log(`${x.severity.toUpperCase().padEnd(7)} ${x.code.padEnd(20)} ${where ? `[${where}] ` : ''}${x.message}`);
    console.log(`        P6: ${x.p6}`);
  }
}

function exitCode(f: Finding[]): number {
  const w = worst(f);
  return w === 'fatal' ? 2 : w === 'error' ? 1 : 0;
}

async function main(): Promise<number> {
  switch (cmd) {
    case 'validate': {
      const { db, findings, format } = load(positional[0]);
      const all = importChecks(db, findings, format);
      if (flag('json')) console.log(JSON.stringify({ file: positional[0], version: db.header?.version, verdict: worst(all) ?? 'clean', findings: all }, null, 2));
      else {
        printFindings(all);
        const w = worst(all);
        console.log(`\n${all.length} finding(s). Verdict: ${w === 'fatal' ? 'P6 would REJECT this file' : w === 'error' ? 'P6 import would FAIL or drop data' : 'P6 would import this file'}.`);
      }
      return exitCode(all);
    }
    case 'export': {
      const { db } = load(positional[0]);
      const version = opt('version');
      const out = opt('out');
      if (!out) throw new Error('--out required');
      const format = opt('format') ?? 'xer';
      if (format !== 'xer' && format !== 'xml') throw new Error(`--format must be xer or xml (got "${format}").`);
      // the versions the MCP save writes: P6 XML 19.12 when none is asked (said); an XER keeps the version it was read with, else NEW_XER_VERSION (said)
      if (format === 'xml') {
        const { writeP6Xml, p6xmlLosses, p6xmlLossNotes } = await import('../core/xml/p6xml.ts');
        writeFileSync(out, writeP6Xml(db, { version: version ?? '19.12' }));
        if (version == null) console.log('Written as P6 XML version 19.12, the version given when none is asked (--version for another): a P6 older than 19.12 may refuse it.');
        for (const n of p6xmlLossNotes(p6xmlLosses(db))) console.log(n);
      } else {
        writeFileSync(out, writeXer(db, { version: version ?? db.header?.version ?? NEW_XER_VERSION }));
        if (version == null && !db.header?.version) console.log(NEW_XER_NOTE);
      }
      console.log(`Wrote ${out}`);
      return 0;
    }
    case 'schedule': case 'progress': case 'level': {
      const { db, findings } = load(positional[0]);
      const pre = validateXer(db, findings);
      if (worst(pre) === 'fatal') { printFindings(pre.filter((f) => f.severity === 'fatal')); return 2; }
      const { runScheduleCommand } = await import('./commands.ts');
      return runScheduleCommand(cmd, db, { dataDate: opt('data-date'), out: opt('out'), version: opt('version'), json: flag('json') });
    }
    case 'new': {
      const out = opt('out');
      if (!out) throw new Error('--out required');
      const db: Db = { tables: {} };
      const id = opt('id') ?? 'NEW', start = opt('start') ?? new Date().toISOString().slice(0, 10);
      const currency = opt('currency');
      if (!currency) throw new Error('--currency required: the base currency costs are kept in, an ISO 4217 code (EUR, GBP, SAR …)');
      const r = applyOps(db, [{ op: 'add_project', id, name: opt('name') ?? id, start, currency }]);
      if (!r.ok) { console.error(r.error!.message); return 65; }
      writeOut(out, db, opt('version'));
      if (flag('json')) console.log(JSON.stringify({ ok: true, project: id, out }));
      else console.log(`Created project ${id} in ${out}${opt('id') == null ? ' (no --id given: the Project ID is NEW)' : ''}, starting ${start}${opt('start') == null ? ' (no --start given: today)' : ''}`);
      return 0;
    }
    case 'edit': {
      const { db, findings } = load(positional[0]);
      const pre = validateXer(db, findings);
      if (worst(pre) === 'fatal') { printFindings(pre.filter((f) => f.severity === 'fatal')); return 2; }
      const src = opt('ops');
      if (!src) throw new Error('--ops <file.json> (or - for standard input) required');
      let ops: unknown;
      try { ops = JSON.parse(src === '-' ? readFileSync(0, 'utf8') : readFileSync(src, 'utf8')); }
      catch (e) { console.error(`--ops is not valid JSON: ${(e as Error).message}`); return 65; }
      const r = applyOps(db, ops, { hoursPerDay: hpd(), calendarDays: true });
      let sched: { ok: boolean; finish: string | null } | null = null;
      if (r.ok && flag('schedule')) {
        const dd = opt('data-date') ? parseP6Date(opt('data-date')) : null;
        const res = scheduleProjects(db, (db.tables.PROJECT?.rows ?? []).map((p) => p.proj_id), dd != null ? { dataDate: dd } : {});
        if (res.ok) syncAssignmentDates(db);
        sched = { ok: res.ok, finish: formatP6Date(res.stats.finish) };
        if (!res.ok) { r.ok = false; r.error = { index: -1, op: null, message: `Scheduling failed: ${res.findings.filter((f) => f.severity === 'error').map((f) => f.message).join('; ')}` }; }
      }
      const out = opt('out');
      if (r.ok && out) writeOut(out, db, opt('version'));
      if (flag('json')) console.log(JSON.stringify({ ...r, schedule: sched, out: r.ok ? out ?? null : null }, null, 2));
      else if (r.ok) { console.log(`Applied ${r.applied} operation(s)${sched ? `, scheduled (finish ${sched.finish})` : ''}${out ? `; wrote ${out}` : ' (no --out: nothing written)'}`); for (const w of r.warnings ?? []) console.log(`Warning: ${w}`); }
      else console.error(`${r.error!.index >= 0 ? `Operation ${r.error!.index + 1} failed` : 'Failed'}: ${r.error!.message}${r.error!.index >= 0 ? `\n  ${JSON.stringify(r.error!.op)}` : ''}\nNothing was changed.`);
      return r.ok ? 0 : 65;
    }
    case 'print': {
      const { db } = load(positional[0]);
      const out = opt('out');
      if (!out) throw new Error('--out <file.pdf|file.html> required');
      const src = opt('settings');
      let settings: Record<string, unknown> = {};
      if (src) { try { settings = JSON.parse(src.trim().startsWith('{') ? src : readFileSync(src, 'utf8')); } catch (e) { console.error(`--settings is not valid JSON: ${(e as Error).message}`); return 65; } }
      if (opt('paper')) settings.paper = opt('paper');
      if (flag('portrait')) settings.landscape = false;
      if (opt('content')) settings.content = opt('content');
      if (opt('columns')) settings.columns = opt('columns')!.split(',').map((x) => x.trim()).filter(Boolean);
      if (flag('links')) settings.show_links = true;
      if (flag('no-legend')) settings.show_legend = false;
      // (item 68) the print's settings, filter, grouping and sort are checked as the MCP server checks them (taken silently before)
      const { printProblem } = await import('../renderer/print/check.ts');
      const problem = printProblem(db, { settings, filter: opt('filter'), group_by: opt('group'), sort_by: opt('sort') }, 'schedule');
      if (problem) { console.error(`${problem.message} ${problem.hint}`); return 65; }
      const font = opt('font') ?? (settings.font_path ?? settings.fontPath) as string | undefined;
      const { printPages } = await import('../renderer/print/schedule.ts');
      const { pagesToPdf, pagesToHtml } = await import('../renderer/print/output.ts');
      const r = printPages(db, { projIds: pickProjects(db), setup: settings, filter: opt('filter'), groupBy: opt('group'), sortBy: opt('sort'), prefs: { hoursPerDay: hpd(), dateFormat: 'dd-MMM-yy', showTime: false, durationDecimals: 0, calendarDays: true } });
      writeFileSync(out, /\.html?$/i.test(out) ? pagesToHtml(r.pages, r.title) : await pagesToPdf(r.pages, r.title, { font: (cs) => findUnicodeFont(cs, font) }));
      if (r.unknownColumns.length) console.error(`Unknown column(s) left out: ${r.unknownColumns.join(', ')}`);
      if (flag('json')) console.log(JSON.stringify({ out, pages: r.pages.length, activities: r.activities, unknown_columns: r.unknownColumns }));
      else console.log(`Wrote ${out} (${r.pages.length} page${r.pages.length > 1 ? 's' : ''}, ${r.activities} activities)`);
      return 0;
    }
    case 'export-excel': {
      const { db } = load(positional[0]);
      const { writeXlsx } = await import('../core/excel/xlsx.ts');
      const { exportSheets, templateColumns, SHEETS } = await import('../core/excel/p6sheets.ts');
      let columns: Record<string, string[]> | undefined;
      try { columns = opt('columns') ? JSON.parse(opt('columns')!) : undefined; } catch { throw new Error('--columns takes JSON, e.g. {"TASK":["task_code","task_name","actv_code_*"]}'); }
      const template = { sheets: opt('sheets')?.split(',').map((x) => x.trim()).filter(Boolean), columns };
      const ids = pickProjects(db), t = templateColumns(db, ids, template, hpd(), true);
      if (flag('describe')) {
        if (flag('json')) console.log(JSON.stringify(t.available, null, 2));
        else for (const sh of SHEETS) console.log(`${sh}: ${t.available[sh].map((c) => `${c.field}${c.calc ? '*' : ''}${c.required ? '!' : ''}`).join(', ')}`);
        return 0;
      }
      const out = opt('out');
      if (!out) throw new Error('--out <file.xlsx> required');
      if (!Object.keys(t.columns).length) throw new Error(`No subject area to write (${t.unknown.join(', ')}); sheets: ${SHEETS.join(', ')}`);
      for (const u of t.unknown) console.error(`Unknown column or sheet: ${u}`);
      writeFileSync(out, await writeXlsx(exportSheets(db, ids, hpd(), true, template)));
      console.log(`Wrote ${out} (${Object.keys(t.columns).join(', ')})`);
      return 0;
    }
    case 'import-excel': {
      const { db, findings } = load(positional[0]);
      const pre = validateXer(db, findings);
      if (worst(pre) === 'fatal') { printFindings(pre.filter((f) => f.severity === 'fatal')); return 2; }
      if (!positional[1]) throw new Error('import-excel <file.xer> <sheet.xlsx> ...');
      const { readXlsx } = await import('../core/excel/xlsx.ts');
      const { applyImport, planImport } = await import('../core/excel/p6sheets.ts');
      const projs = (db.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of);
      const pid = opt('project') ?? (projs.length === 1 ? projs[0].proj_short_name : undefined);
      if (!pid) throw new Error(`The file holds several projects; say which with --project (${projs.map((p) => p.proj_short_name).join(', ')}).`);
      let bytes: Uint8Array;
      try { bytes = new Uint8Array(readFileSync(positional[1])); } catch (e) { throw new Error(`Cannot read ${positional[1]}: ${(e as Error).message}`); }
      const plan = planImport(db, await readXlsx(bytes), pid, hpd(), true);
      // a row P6 would refuse is skipped and listed, the rest applied (P6's import log); exit 65 when any was refused
      const r = flag('dry-run') || !plan.ops.length ? null : applyImport(db, plan, { hoursPerDay: hpd(), calendarDays: true });
      if (r?.applied && flag('schedule')) { const res = scheduleProjects(db, projs.map((p) => p.proj_id), {}); if (res.ok) syncAssignmentDates(db); }
      const out = opt('out');
      if (r?.applied && out) writeOut(out, db, opt('version'));
      const refused = (r?.refused ?? []).map((x) => ({ sheet: x.sheet, row: x.row, op: x.op, message: x.message }));
      if (flag('json')) console.log(JSON.stringify({ applied: !!r?.applied, operations_applied: r?.applied ?? 0, summary: plan.summary, warnings: [...plan.warnings, ...(r?.warnings ?? [])], refused, operations: flag('dry-run') ? plan.ops : undefined, out: r?.applied ? out ?? null : null }, null, 2));
      else {
        const x = plan.summary;
        console.log(`Activities: ${x.activitiesAdded} new, ${x.activitiesUpdated} changed, ${x.activitiesDeleted} deleted; relationships: ${x.relationshipsAdded} new, ${x.relationshipsUpdated} changed, ${x.relationshipsDeleted} deleted; expenses: ${x.expensesAdded} new, ${x.expensesUpdated} changed, ${x.expensesDeleted} deleted; resources: ${x.resourcesAdded} new, ${x.resourcesUpdated} changed; assignments: ${x.assignmentsAdded} new, ${x.assignmentsUpdated} changed, ${x.assignmentsDeleted} removed; ${x.unchanged} unchanged`);
        for (const w of [...plan.warnings, ...(r?.warnings ?? [])]) console.log(`Warning: ${w}`);
        for (const f of refused) console.error(`Row refused: ${f.sheet} row ${f.row} (${JSON.stringify(f.op)}): ${f.message}`);
        console.log(flag('dry-run') ? '(dry run: nothing changed)' : !plan.ops.length ? 'Nothing to change.' : !r?.applied ? 'Every changed row was refused; nothing was changed.' : out ? `Wrote ${out}` : '(no --out: nothing written)');
      }
      return refused.length ? 65 : 0;
    }
    case 'reports': {
      const { db } = load(positional[0]);
      const { listReports } = await import('../renderer/reports/engine.ts');
      const list = listReports(db);
      if (flag('json')) console.log(JSON.stringify(list.map((e) => ({ id: e.id, name: e.name, group: e.group, kind: e.kind })), null, 2));
      else for (const e of list) console.log(`${e.group.padEnd(13)} ${e.id.padEnd(16)} ${e.name}`);
      return 0;
    }
    case 'report': {
      const { db } = load(positional[0]);
      const { runReport, runSpec, parseSpec } = await import('../renderer/reports/engine.ts');
      const { reportHtml, reportPages, reportText, reportXlsx } = await import('../renderer/reports/output.ts');
      const { pagesToPdf } = await import('../renderer/print/output.ts');
      const { nowStamp } = await import('../core/report/reports.ts');
      const prefs = { hoursPerDay: hpd(), dateFormat: 'dd-MMM-yy' as const, showTime: false, durationDecimals: 0, calendarDays: true };
      const ids = pickProjects(db);
      const defSrc = opt('definition');
      let name: string, report;
      if (defSrc) { const spec = parseSpec(JSON.parse(defSrc.trim().startsWith('{') ? defSrc : readFileSync(defSrc, 'utf8'))); if (!spec) throw new Error('--definition needs "name" and "subject"'); report = runSpec(db, ids, spec, { prefs }); name = spec.name; }
      else { if (!positional[1]) throw new Error('report <file.xer> <report id or name> (see: schedulecraft reports <file.xer>)'); const r = runReport(db, ids, positional[1], { prefs, weeks: opt('weeks') ? Number(opt('weeks')) : undefined }); report = r.report; name = r.entry.name; }
      const out = opt('out');
      // (item 68) settings lay out a PDF only; with no --out or another kind of file they did nothing, without a word
      if (opt('settings') && !/\.pdf$/i.test(out ?? '')) { console.error(`--settings lay out a report's PDF; ${out ? `${out} is not a PDF` : 'without --out the rows are printed here'}, so nothing was run. Leave --settings out, or write a .pdf.`); return 65; }
      if (!out) {
        if (flag('json')) console.log(JSON.stringify(report, null, 2));
        else { console.log(`${report.title}${report.subtitle ? ` - ${report.subtitle}` : ''}`); console.log(queryText(report.rows.map((r) => Object.fromEntries(report.columns.map((c, i) => [c, (i === 0 && r.level ? '  '.repeat(r.level) : '') + (r.cells[i] ?? '')]))))); }
        return 0;
      }
      const ext = (/\.(\w+)$/.exec(out)?.[1] ?? '').toLowerCase();
      if (ext === 'pdf') {
        let settings: Record<string, unknown> = {}; const src = opt('settings'); if (src) settings = JSON.parse(src.trim().startsWith('{') ? src : readFileSync(src, 'utf8'));
        // (item 68) a report's page settings checked as the MCP server checks them
        const { printProblem } = await import('../renderer/print/check.ts');
        const problem = printProblem(db, { settings, path: out }, 'report');
        if (problem) { console.error(`${problem.message} ${problem.hint}`); return 65; }
        const font = opt('font') ?? (settings.font_path ?? settings.fontPath) as string | undefined;
        const pages = reportPages(db, ids, report, settings, prefs, name); writeFileSync(out, await pagesToPdf(pages, report.title, { font: (cs) => findUnicodeFont(cs, font) })); console.log(`Wrote ${out} (${pages.length} page${pages.length > 1 ? 's' : ''}, ${report.rows.length} rows)`); return 0; }
      if (ext === 'html' || ext === 'htm') writeFileSync(out, reportHtml(report, nowStamp()));
      else if (ext === 'csv' || ext === 'txt') writeFileSync(out, reportText(report));
      else if (ext === 'xlsx') writeFileSync(out, await reportXlsx(report));
      else throw new Error('--out must end in .pdf, .html, .csv, .txt or .xlsx');
      console.log(`Wrote ${out} (${report.rows.length} rows)`);
      return 0;
    }
    case 'query': {
      const { db } = load(positional[0]);
      const what = positional[1] ?? 'summary';
      const tool = ({ trace: 'trace_logic', ev: 'earned_value', projects: 'list_projects', summary: 'project_summary', find: 'find_activities', activity: 'get_activity', wbs: 'list_wbs', critical: 'critical_path', resources: 'resource_summary' } as Record<string, string>)[what];
      if (!tool) throw new Error(`unknown query "${what}" (projects, trace, ev, summary, find, activity, wbs, critical, resources)`);
      const n = (k: string) => (opt(k) != null ? Number(opt(k)) : undefined);
      const qargs: Record<string, unknown> = what === 'projects' ? { text: positional[2] ?? opt('text') }
        : what === 'trace' ? { activity_id: positional[2], predecessors: n('preds'), successors: n('succs'), driving_only: flag('driving') || undefined }
        : what === 'ev' ? (opt('limit') != null ? (() => { throw new Error('--limit is not an option of query ev: the answer lists the 25 weakest activities of each kind and says how many there are.'); })() : {})
        : what === 'activity' ? { activity_id: positional[2] }
        : what === 'resources' ? { resource: positional[2] ?? opt('resource'), limit: n('limit') }
        : what === 'wbs' ? { under: positional[2] ?? opt('under'), depth: n('depth') }
        : what === 'critical' ? { limit: n('limit') }
        : {
          text: opt('text'), status: opt('status'), critical: flag('critical') ? true : flag('not-critical') ? false : undefined, wbs: opt('wbs'), resource: opt('resource'),
          starts_after: opt('starts-after'), starts_before: opt('starts-before'), finishes_after: opt('finishes-after'), finishes_before: opt('finishes-before'),
          max_total_float_days: n('max-float'), min_total_float_days: n('min-float'), milestones_only: flag('milestones') || undefined, activity_code: opt('code'), sort: opt('sort'), limit: n('limit'),
        };
      const P = (db.tables.PROJECT?.rows ?? []).filter((p) => !p._baseline_of), projIds = opt('project') ? P.filter((p) => p.proj_short_name === opt('project')).map((p) => p.proj_id) : [];
      if (opt('project') && !projIds.length) throw new Error(`No project "${opt('project')}" in ${positional[0]}; its Project IDs: ${namesText(P.map((p) => p.proj_short_name))}.`);
      const res = runTool(tool, qargs, db, makeCtx(db, { hoursPerDay: hpd() }), projIds, hpd(), true);
      console.log(flag('json') ? JSON.stringify(res, null, 2) : queryText(res));
      return (res as { error?: string })?.error ? 66 : 0;
    }
    case 'review': {
      const { db, findings } = load(positional[0]);
      const pre = validateXer(db, findings);
      if (worst(pre) === 'fatal') { printFindings(pre.filter((f) => f.severity === 'fatal')); return 2; }
      const r = reviewSchedule(db, { hoursPerDay: hpd(), calendarDays: true });
      delete r.sentences; // (the checks carry their details: the sentence list is for the MCP answer's notes)
      console.log(flag('json') ? JSON.stringify(r, null, 2) : reviewText(r));
      return r.grade === 'fail' ? 3 : r.grade === 'warn' ? 1 : 0;
    }
    case 'diff': {
      const d = diffDbs(load(positional[0]).db, load(positional[1]).db);
      if (flag('json')) console.log(JSON.stringify(d, null, 2));
      else for (const e of d) console.log(e.kind === 'changed' ? `~ ${e.table}[${e.key}].${e.field}: ${e.a} -> ${e.b}` : `${e.kind === 'added' ? '+' : '-'} ${e.table}[${e.key}]`);
      if (!flag('json')) console.log(`${d.length} difference(s)`);
      return d.length ? 1 : 0;
    }
    case 'compare': {
      const [a, b] = [load(positional[0]), load(positional[1])];
      for (const [f, x] of [[positional[0], a], [positional[1], b]] as const) if (worst(x.findings) === 'fatal') { console.error(`${f}:`); printFindings(x.findings.filter((y) => y.severity === 'fatal')); return 2; }
      const cs = compareSchedules(a.db, b.db, hpd(), true);
      console.log(flag('json') ? JSON.stringify(cs, null, 2) : `Compare ${positional[0]} -> ${positional[1]}\n${compareText(cs)}`);
      return cs.length ? 1 : 0;
    }
    default:
      if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { console.log(USAGE); return 0; }
      console.error(`unknown command "${cmd}"

${USAGE}`);
      return 64;
  }
}

main().then((c) => process.exit(c), (e) => { console.error(String(e?.message ?? e)); process.exit(70); });
