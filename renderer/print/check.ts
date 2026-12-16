/** (item 68) What prints the schedule or a report is taken as P6 takes it, or refused naming the field and what it takes: an unknown
 *  filter printed every activity, a paper or font size outside the lists printed the default, an unknown group or sort the default, a
 *  date that is not one (or a custom range without its dates) the project's span, and a setting it does not have did nothing — all
 *  without a word. One check for the MCP server and the CLI. */
import { parseP6Date } from '../../core/dates.ts';
import type { Db } from '../../core/db.ts';
import { COLUMN_BY_ID, COLUMNS, extraColumns } from '../model.ts';
import { FILTERS, userFilters } from '../views/activityRows.ts';
import { PAGE_DEFAULT, PAPERS } from './layout.ts';

export interface PrintProblem { message: string; hint: string }
export interface PrintArgs { settings?: unknown; filter?: unknown; group_by?: unknown; sort_by?: unknown; path?: unknown }

/** The settings each print reads: the schedule (export_pdf, the CLI's print) all of them; a report's PDF its page only. */
const SCHEDULE = ['paper', 'landscape', 'margins', 'font_pt', 'content', 'table_share', 'columns', 'show_links', 'show_baseline', 'show_legend', 'show_grid', 'range', 'from', 'to', 'header', 'footer', 'font_path'];
const REPORT = ['paper', 'landscape', 'margins', 'font_pt', 'header', 'footer', 'font_path'];
const camel = (k: string) => k.replace(/_([a-z])/g, (_, x: string) => x.toUpperCase());

class Refused { readonly message: string; readonly hint: string; constructor(message: string, hint: string) { this.message = message; this.hint = hint; } }
const refuse = (message: string, hint: string): never => { throw new Refused(message, hint); };

/** `kind` 'schedule': settings, filter, group_by and sort_by; 'report': the page settings, and only for a PDF (`path` ending .pdf). */
export function printProblem(db: Db, a: PrintArgs, kind: 'schedule' | 'report'): PrintProblem | null {
  try { check(db, a, kind); return null; } catch (e) { if (e instanceof Refused) return { message: e.message, hint: e.hint }; throw e; }
}

function check(db: Db, a: PrintArgs, kind: 'schedule' | 'report'): void {
  const st = a.settings;
  const names = kind === 'schedule' ? SCHEDULE : REPORT;
  if (st != null) {
    if (typeof st !== 'object' || Array.isArray(st)) refuse('"settings" is an object of print settings, so nothing was printed.', `The print settings: ${names.join(', ')}.`);
    if (kind === 'report' && Object.keys(st as object).length && !/\.pdf$/i.test(String(a.path ?? ''))) {
      refuse(`settings lay out a report's PDF; ${a.path ? `"${a.path}" is not a PDF` : 'without a path the rows come back in the answer'}, so they would do nothing and nothing was run.`, 'Leave settings out, or send a path ending in .pdf.');
    }
    const s = st as Record<string, unknown>;
    for (const [k, v] of Object.entries(s)) {
      const c = camel(k);
      if (!names.some((n) => camel(n) === c)) {
        const other = kind === 'schedule' && ['filter', 'group_by', 'sort_by', 'groupBy', 'sortBy'].includes(k) ? ` ${k} is an argument of its own, beside settings.`
          : kind === 'report' && SCHEDULE.some((n) => camel(n) === c) ? ` A report has no Gantt chart, columns or timescale of its own to set: ${k} is a setting of the schedule's printout (save {format: "pdf"}).` : '';
        refuse(`settings.${k} is not a print setting${kind === 'report' ? ' of a report' : ''}, so nothing was printed.`, `The print settings: ${names.join(', ')}.${other}`);
      }
      const bad = (what: string): never => refuse(`settings.${k} takes ${what}; it was sent as ${JSON.stringify(v)}, so nothing was printed.`, `Send settings.${k} as ${what}, or leave it out for P6's default.`);
      const part = (sub: string, ok: string[], each: (x: unknown) => boolean, what: string) => {
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
          if (!ok.includes(pk)) refuse(`settings.${k}.${pk} is not part of ${sub}, so nothing was printed.`, `${sub} takes ${ok.join(', ')}.`);
          if (!each(pk === 'show' ? { show: pv } : pv)) refuse(`settings.${k}.${pk} takes ${pk === 'show' ? 'true or false' : what}; it was sent as ${JSON.stringify(pv)}, so nothing was printed.`, `Send settings.${k}.${pk} as ${pk === 'show' ? 'true or false' : what}.`);
        }
      };
      switch (c) {
        case 'paper': if (typeof v !== 'string' || !Object.keys(PAPERS).some((p) => p.toLowerCase() === v.toLowerCase())) bad(`one of ${Object.keys(PAPERS).join(', ')}`); break;
        case 'landscape': case 'showLinks': case 'showBaseline': case 'showLegend': case 'showGrid': if (typeof v !== 'boolean') bad('true or false'); break;
        // (item 76: font_pt was held to 5-14, table_share to 10-90 and the margins to 0-60 mm, ranges nothing needed: what is refused now is only what
        // cannot print — no size, no share of the width, or margins that leave no paper)
        case 'fontPt': if (typeof v !== 'number' || !Number.isFinite(v) || !(v > 0)) bad('a number of points above 0'); break;
        case 'tableShare': if (typeof v !== 'number' || !(v > 0 && v < 100)) bad('a number above 0 and below 100 (the % of the width for the columns; content "table" or "gantt" gives one of them the whole width)'); break;
        case 'content': if (v !== 'both' && v !== 'table' && v !== 'gantt') bad('"both", "table" or "gantt"'); break;
        case 'range': if (v !== 'project' && v !== 'custom') bad('"project" or "custom" (with from and to)'); break;
        case 'from': case 'to': if (typeof v !== 'string' || parseP6Date(v) == null) bad('a date that exists, YYYY-MM-DD (a time HH:MM may follow)'); break;
        case 'columns': if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) bad('a list of column ids (e.g. ["task_code", "task_name", "start", "finish"])'); break;
        case 'fontPath': if (typeof v !== 'string') bad('the path of a TrueType font (.ttf)'); break;
        case 'margins':
          if (typeof v !== 'object' || v === null || Array.isArray(v)) bad('{top, bottom, left, right} in mm');
          part('the margins', ['top', 'bottom', 'left', 'right'], (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0, 'a number of 0 or more (mm)');
          break;
        case 'header': case 'footer':
          if (v === false) break;
          if (typeof v !== 'object' || v === null || Array.isArray(v)) bad('{show, left, center, right} (or false: none)');
          part(`the ${c}`, ['show', 'left', 'center', 'right'], (x) => (typeof x === 'object' && x !== null && 'show' in x ? typeof (x as { show: unknown }).show === 'boolean' : typeof x === 'string'), 'text (variables such as [Page] of [Pages])');
          break;
      }
    }
    // the timescale's own dates go with range "custom", both of them, the start first (P6's Timescale Start and Finish)
    const get = (n: string) => s[n] ?? s[camel(n)];
    const [range, from, to] = [get('range'), get('from'), get('to')];
    if (range === 'custom' && (from == null || to == null)) refuse('settings.range "custom" needs settings.from and settings.to (the timescale\'s start and finish), so nothing was printed.', 'Send both dates, YYYY-MM-DD, or range "project" for the project\'s span.');
    if (range !== 'custom' && (from != null || to != null)) refuse('settings.from and settings.to set the timescale only with settings.range "custom", so nothing was printed.', 'Add range: "custom", or leave the dates out for the project\'s span.');
    // the margins leave room on the paper (its size and turn as sent, else the print's defaults, PAGE_DEFAULT)
    const mg = get('margins') as Record<string, number> | undefined;
    if (mg && typeof mg === 'object') {
      const pk = Object.keys(PAPERS).find((p) => p.toLowerCase() === String(get('paper') ?? PAGE_DEFAULT.paper).toLowerCase()) ?? PAGE_DEFAULT.paper;
      const land = typeof get('landscape') === 'boolean' ? get('landscape') === true : PAGE_DEFAULT.landscape;
      const [pw, ph] = land ? [PAPERS[pk as keyof typeof PAPERS][1], PAPERS[pk as keyof typeof PAPERS][0]] : PAPERS[pk as keyof typeof PAPERS];
      const across = (mg.left ?? 0) + (mg.right ?? 0), down = (mg.top ?? 0) + (mg.bottom ?? 0);
      if (across >= pw || down >= ph) refuse(`settings.margins leave no room on ${pk} paper (${pw} x ${ph} mm${land ? ', landscape' : ''}): left and right take ${across} mm, top and bottom ${down} mm, so nothing was printed.`, `Send margins that add up to less than the paper: under ${pw} mm across and ${ph} mm down.`);
    }
    if (from != null && to != null && parseP6Date(String(from))! > parseP6Date(String(to))!) refuse(`settings.from (${from}) is after settings.to (${to}), so nothing was printed.`, 'Send the earlier date as from.');
  }
  if (kind === 'report') return;
  if (a.filter != null && a.filter !== '') {
    const f = String(a.filter);
    const own = userFilters(db);
    if (!Object.hasOwn(FILTERS, f) && !own.some((u) => `user:${u.id}` === f)) refuse(`filter "${f}" is not a filter, so nothing was printed.`, `The filters: ${Object.entries(FILTERS).map(([id, [title]]) => `${id} (${title})`).join(', ')}${own.length ? `; the project's own: ${own.map((u) => `user:${u.id} (${u.name})`).join(', ')}` : ''}.`);
  }
  if (a.group_by != null && a.group_by !== '') {
    const g = String(a.group_by);
    const types = db.tables.ACTVTYPE?.rows ?? [];
    const code = /^code:(.+)$/.exec(g);
    if (g !== 'wbs' && g !== 'none' && !(code && types.some((t) => t.actv_code_type_id === code[1]))) {
      refuse(`group_by takes "wbs", "none" or "code:<activity code type id>"; it was sent as ${JSON.stringify(a.group_by)}, so nothing was printed.`, `Send "wbs" (the WBS bands, P6's default), "none"${types.length ? `, or one of the activity code types: ${types.map((t) => `code:${t.actv_code_type_id} (${t.actv_code_type})`).join(', ')}` : ' (this file has no activity code types to group by)'}.`);
    }
  }
  if (a.sort_by != null && a.sort_by !== '') {
    const v = String(a.sort_by);
    const col = /^col:([^:]+)(:desc)?$/.exec(v);
    const known = (id: string) => !!COLUMN_BY_ID.get(id) || [...COLUMNS, ...extraColumns(db)].some((c) => c.id === id);
    if (!['task_code', 'task_name', 'total_float', 'finish', 'start'].includes(v) && !(col && known(col[1]))) refuse(`sort_by "${v}" is not a sort, so nothing was printed.`, 'Send start (the default), finish, total_float, task_code, task_name, or a column as "col:<id>" ("col:<id>:desc" descending).');
  }
}
