// The assistant operating the app in front of the user, like remote control: a cursor glides to what it clicks,
// menus open on screen with the chosen item highlighted, typing appears character by character. Every change goes
// through the normal undoable edit path (Ctrl+Z), and deletions ask first.
import { TOOLS, type ToolDef } from '../../core/query/tools.ts';
import { applyOps, OP_GUIDE, OP_NAMES } from '../../core/project/ops.ts';
import { rows } from '../../core/db.ts';
import { getDb, getUi, mutate, setUi } from '../store.ts';
import { DataError } from '../../core/notes.ts';
import { listReports, parseSpec, runReport, SUBJECTS, subjectColumns, reportFilters } from '../reports/engine.ts';
import { openDialog } from '../store.ts';

export interface MenuNode { label: string; id?: string; accelerator?: string; submenu?: MenuNode[] }
let menuTree: MenuNode[] = [];
/** Projects the assistant created this session (lower-case IDs): its own work, edited without delete prompts. */
const aiCreated = new Set<string>();
let run: (id: string) => void = () => {};
/** App wiring: the menu tree (from the main process) and the command runner. */
export async function initLive(runMenu: (id: string) => void): Promise<void> {
  run = runMenu;
  try { menuTree = (await window.p6.menuTree()) as MenuNode[]; } catch { menuTree = []; }
}
/** The app's menu commands as paths ("File > Page Setup..."), read from the menu bar: the ui tool's description lists them. */
export function menuPaths(): string[] {
  const out: string[] = [];
  const walk = (items: MenuNode[], at: string[]) => { for (const n of items) { const p = [...at, n.label]; if (n.id) out.push(p.join(' > ')); if (n.submenu) walk(n.submenu, p); } };
  walk(menuTree, []);
  return out;
}
/** ui's actions and the arguments each takes (the answers say an argument an action does not take: liveBridge). */
export const UI_ACTIONS: Record<string, string[]> = { screen: [], menu: ['path'], click: ['target', 'row'], type: ['field', 'text'], select: ['activity_id'] };
/** report's actions: list, and run — with output the Run Report dialog, without it the rows. */
export const REPORT_OUTPUTS = ['preview', 'printer', 'pdf', 'html', 'text', 'excel'];
const UI_STEP: Record<string, string> = { screen: 'ui_screen', menu: 'ui_menu', click: 'ui_click', type: 'ui_type', select: 'select_activity' };
const REPORT_FIELDS = 'subject: activities | assignments | wbs | resources | relationships. columns: ids (activities: any activity column id such as task_code, task_name, start, finish, total_float, ev_bac, ev_pv, ev_ev, ev_spi, ev_cpi; other subjects: leave columns out for the subject\'s default columns; a column the subject does not have is refused with the columns it has). filter: all, critical, longest, notstarted, inprogress, completed, open, milestones, negfloat, late, constrained, started30, finished30, starting30, finishing30, nopreds, or user:<id>. group_by: activities wbs|none; assignments resource|activity|none; resources none|type; relationships none|pred. sort_by: a column id; sort_desc. group: the Reports window group (default "My Reports").';
/** The window's on-screen tools (item 29.5, owner 2026-11-30: one tool a job, every on-screen action kept): ui, edit and report. */
export function liveTools(): ToolDef[] {
  const menus = menuPaths();
  return [
    { name: 'ui', description: 'The app in front of the user, worked on screen as the user works it: menus open visibly, a cursor moves to what it clicks, typing appears. '
      + 'action: screen (the default) — what is on screen now: the window, the open dialog with its tabs, fields and their values (each by the label type finds it by), buttons, what it says, and its lists (the rows in view, with rows_total when a list scrolls; a row out of view is clicked by its words all the same), the selected activity; '
      + 'menu — choose a menu command (path, such as "Tools > Schedule..." or "View > Zoom > Zoom In"); '
      + 'click — click a visible button, tab, label or list row by its text or tooltip (target: dialog buttons such as "OK", toolbar buttons such as "Zoom In", the windows on the left such as "Activities", detail tabs such as "Relationships", a row of a list such as a column in View > Columns, a table row by any of its cells); where several share a name, as each column\u2019s "Show" and "Hide" in File > Page Setup > Columns, row is the text of the row it is in (such as "Total Float"); '
      + 'type — type text into a field of the open dialog, found by its label (field, such as "Current Data Date"; text: a checkbox or an option takes true or false, a dropdown one of its options); '
      + 'select — select an activity in the Activities window by its Activity ID (activity_id) and scroll it into view. '
      // (item 29.5, owner 2026-11-30: Page Setup shows no page count, as P6's does not; the print-options tool that answered it is gone, and
      // a live count costs 0.2-0.6 s a change on 11-16k activities — so the agent is told where the count is instead)
      + 'Each answer gives the screen after it. Undo and redo are Edit > Undo and Edit > Redo. Printing is set in File > Page Setup... (paper, margins, text size, what is printed, the printed columns, Gantt options, timescale, header and footer), then File > Print Preview, File > Print... or File > Save as PDF..., which the user completes. '
      + 'Page Setup does not show how many pages the printout has: the user sees it in Print Preview; to know it yourself, read the PDF once the user has saved it (File > Save as PDF...) into a folder you can read.'
      + (menus.length ? ` The menu commands: ${menus.join('; ')}.` : ''),
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: Object.keys(UI_ACTIONS), description: 'screen (the default), menu, click, type or select' },
        path: { type: 'string', description: 'menu: the command, such as "Tools > Schedule..."' },
        target: { type: 'string', description: 'click: the text or tooltip of what is clicked' },
        row: { type: 'string', description: 'click: the text of the row the target is in, where several share its name' },
        field: { type: 'string', description: 'type: the label of the field' },
        text: { type: 'string', description: 'type: what is typed' },
        activity_id: { type: 'string', description: 'select: the Activity ID' },
      } } },
    { name: 'edit', description: 'Change the open project, or create a new one, with JSON operations (the engine\u2019s edit operations). Each call is one undoable step (all or nothing: if one operation fails nothing changes and the error names it); changed activities are selected so the user sees them; deleting asks the user first. A batch that starts with add_project (or copy_project) creates that project and opens it on screen; later operations in the batch and later calls go to it. Build big schedules in several calls (about one WBS area, 30-60 operations, per call). '
      + 'A report of your own is the operation create_report, sent alone ({op: "create_report", name, subject, columns, filter, group_by, sort_by, sort_desc, title, group}): the Report Wizard is clicked through on screen, page by page, so the user watches each (subject area, columns, filter, group and sort, title), and the report is saved in the Reports window. ' + REPORT_FIELDS + '\n' + OP_GUIDE,
      parameters: { type: 'object', properties: { operations: { type: 'array', items: { type: 'object', properties: { op: { type: 'string', enum: [...OP_NAMES, 'create_report'] } }, required: ['op'] } } }, required: ['operations'] } },
    { name: 'report', description: 'Reports in Tools > Reports, on screen, as the engine\u2019s report. action list (the default): the reports (P6\u2019s standard reports by group, and the user\u2019s own), with ids. '
      + 'action run: report, an id or name from the list. Without output the report is shown in the Reports window (the user sees it selected and previewed) and its columns and rows come back so you can read and explain it: every row, or a page with max_rows and offset (total_rows says how many; next_offset while more remain); weeks: the lookahead weeks of the Lookahead report. '
      + `With output (${REPORT_OUTPUTS.join(', ')}: preview is Print Preview, text is ASCII / CSV) the Run Report dialog opens with that output chosen: for preview you may then click "OK" (ui); for the printer and the files the user presses OK and chooses where to save. A report of your own is edit\u2019s operation create_report.`,
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'run'], description: 'list (the default) or run' },
        report: { type: 'string', description: 'run: an id or name from the list' },
        output: { type: 'string', enum: REPORT_OUTPUTS, description: 'run: the Run Report dialog with this output chosen; without it, the rows' },
        weeks: { type: 'number', description: 'run without output: the lookahead weeks (Lookahead report)' },
        max_rows: { type: 'number', description: 'run without output: rows a page (default: every row)' },
        offset: { type: 'number', description: 'run without output: rows to skip: the next_offset of the previous page' },
      } } },
  ];
}
/** The part of a live tool a call runs, by its arguments: its name in the notes, the arguments it takes, and the other parts with theirs. */
export function livePart(name: string, a: Record<string, unknown>): { label: string; takes: string[]; others: [string, string[]][] } | null {
  if (name === 'ui') {
    const act = String(a.action ?? 'screen');
    return { label: `ui {action: ${act}}`, takes: ['action', ...(UI_ACTIONS[act] ?? [])], others: Object.entries(UI_ACTIONS).filter(([k]) => k !== act).map(([k, v]) => [`ui {action: ${k}}`, v]) };
  }
  if (name === 'usage') {
    // the lookup each kind runs: earned value of the activities, the resources' summary (core/query/liveTools.ts)
    const keys = (n: string) => Object.keys(((TOOLS.find((t) => t.name === n)?.parameters as { properties?: Record<string, unknown> })?.properties) ?? {});
    const parts: [string, string[]][] = [['usage {of: activities}', keys('earned_value')], ['usage {of: resources}', keys('resource_summary')]];
    const me = a.of === 'resources' ? 1 : 0;
    return { label: parts[me][0], takes: ['of', 'period', ...parts[me][1]], others: parts.filter((_, i) => i !== me) };
  }
  if (name === 'report') {
    const parts: [string, string[]][] = [['report {action: list}', []], ['report {action: run, output}', ['report', 'output']], ['report {action: run}', ['report', 'weeks', 'max_rows', 'offset']]];
    const me = String(a.action ?? 'list') === 'list' ? 0 : a.output != null ? 1 : 2;
    return { label: parts[me][0], takes: ['action', ...parts[me][1]], others: parts.filter((_, i) => i !== me) };
  }
  return null;
}

// ---- on-screen cursor
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let cursor: HTMLDivElement | null = null;
function cur(): HTMLDivElement {
  if (cursor && document.body.contains(cursor)) return cursor;
  cursor = document.createElement('div');
  cursor.className = 'ai-cursor';
  cursor.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M2 2 L2 18 L6.5 13.5 L10 20.5 L13 19 L9.5 12.5 L16 12.5 Z" fill="#fff" stroke="#1a3d7c" stroke-width="1.6"/></svg><span>AI</span>';
  cursor.style.left = `${window.innerWidth - 300}px`; cursor.style.top = `${window.innerHeight - 120}px`;
  document.body.appendChild(cursor);
  return cursor;
}
async function moveTo(el: Element): Promise<void> {
  const r = el.getBoundingClientRect(), c = cur();
  c.classList.add('on');
  c.style.left = `${r.left + Math.min(r.width / 2, 40)}px`; c.style.top = `${r.top + r.height / 2}px`;
  await sleep(520);
}
async function clickEl(el: HTMLElement): Promise<void> {
  el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  await moveTo(el);
  el.classList.add('ai-press');
  const ring = document.createElement('div'); ring.className = 'ai-ripple';
  const c = cur(); ring.style.left = c.style.left; ring.style.top = c.style.top; document.body.appendChild(ring);
  await sleep(180);
  // pressed and released as a mouse does, then clicked: a row that is picked on the press (View > Columns) is picked
  const at = el.getBoundingClientRect(), xy = { bubbles: true, cancelable: true, clientX: at.left + at.width / 2, clientY: at.top + at.height / 2, button: 0 };
  el.dispatchEvent(new MouseEvent('mousedown', xy)); el.dispatchEvent(new MouseEvent('mouseup', xy));
  el.click();
  setTimeout(() => { el.classList.remove('ai-press'); ring.remove(); }, 450);
  await sleep(350);
}
const hideSoon = () => setTimeout(() => cursor?.classList.remove('on'), 2500);

// ---- a menu shown on screen (native menus cannot be opened by a script, so ScheduleCraft draws one)
async function showMenu(path: string[]): Promise<void> {
  const box = document.createElement('div'); box.className = 'ai-menu';
  let x0 = 0; // left of the chosen top-level title
  const layer = (items: MenuNode[], pick: string, depth: number) => {
    const col = document.createElement('div'); col.className = 'ai-menu-col'; col.style.left = `${x0 + depth * 210}px`;
    for (const n of items) { const d = document.createElement('div'); d.textContent = n.label + (n.submenu ? '  ›' : n.accelerator ? `   ${n.accelerator}` : ''); if (n.label === pick) d.className = 'pick'; col.appendChild(d); }
    box.appendChild(col);
  };
  const bar = document.createElement('div'); bar.className = 'ai-menu-bar';
  for (const m of menuTree) { const t = document.createElement('span'); t.textContent = m.label; if (m.label === path[0]) t.className = 'pick'; bar.appendChild(t); }
  box.appendChild(bar);
  document.body.appendChild(box);
  let items = menuTree;
  for (let i = 0; i < path.length; i++) {
    const n = items.find((x) => x.label === path[i]);
    if (!n) break;
    if (i === 0) { const t = [...bar.children].find((c) => c.textContent === n.label) as HTMLElement | undefined; x0 = t?.offsetLeft ?? 0; await moveTo(t ?? bar); items = n.submenu ?? []; continue; }
    layer(items, path[i], i - 1);
    await sleep(380);
    items = n.submenu ?? [];
  }
  if (path.length === 1) layer(menuTree.find((m) => m.label === path[0])?.submenu ?? [], '', 0);
  await sleep(420);
  box.remove();
}

// ---- finding things on screen
const visible = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').replace(/[.…]+$/, '').trim().toLowerCase();
/** Where the agent looks: the open dialog on top, else the window. */
const scopeNow = (): ParentNode => { const dlgs = [...document.querySelectorAll<HTMLElement>('.dialog')]; return dlgs.length ? dlgs[dlgs.length - 1] : document; };
const FIELD = 'input, select, textarea';
/** An element's own words: its text without that of the buttons and fields inside it (a row's name, a legend holding a dropdown). */
function rowText(r: Element): string {
  let t = r.textContent ?? '';
  for (const b of r.querySelectorAll('button, select, textarea')) t = t.replace(b.textContent ?? '', ' ');
  return norm(t);
}
/** A row's words: a table row's cells joined with " | ", any other row its own words. */
const rowWords = (r: Element): string => (r.matches('tr') ? [...r.children].map((c) => rowText(c)).filter(Boolean).join(' | ') : rowText(r));
/** Whether a list or table row is the one named t: by its words, or by one of its cells (a table row by its Activity ID). */
const isRow = (r: Element, t: string): boolean => rowWords(r) === t || (r.matches('tr') && [...r.children].some((c) => rowText(c) === t));
/** The rows the user can pick from (a dialog's lists and tables): each list by its heading, and the rows in view in it, each with its
 *  words, its buttons and whether it is selected; a list scrolled has rows_total (every row is clicked by its words, in view or not). */
function listRows(scope: ParentNode): Record<string, unknown>[] {
  return [...scope.querySelectorAll<HTMLElement>('.listbox, .tblwrap')].filter(visible).map((box) => {
    const items = box.classList.contains('listbox') ? [...box.children] : [...box.querySelectorAll('tbody tr')];
    const prev = box.previousElementSibling, head = box.querySelector('thead');
    const name = prev && !prev.matches(`${FIELD}, button`) && !prev.querySelector(`${FIELD}, button`) ? rowText(prev) : head ? [...head.querySelectorAll('th, td')].map((c) => rowText(c)).filter(Boolean).join(' | ') : '';
    const at = box.getBoundingClientRect();
    const inView = items.filter((r) => { const b = r.getBoundingClientRect(); return b.bottom > at.top && b.top < at.bottom; });
    const rows = inView.map((r) => { const b = [...r.querySelectorAll('button')].map((x) => x.textContent?.trim() ?? '').filter(Boolean); return { text: rowWords(r), ...(b.length ? { buttons: b } : {}), ...(r.classList.contains('sel') ? { selected: true as const } : {}) }; }).filter((r) => r.text);
    return { list: name, rows, ...(inView.length < items.length ? { rows_total: items.length } : {}) };
  });
}
/** The label a field is known by on screen: its own <label>; in a table row, the row's own text (with its column's heading when the
 *  row has several fields), or its column's heading and the row's number; else the text just before it (or before its wrapper). */
function ownLabel(i: HTMLElement): string {
  const own = i.closest('label');
  if (own && rowText(own)) return rowText(own);
  // a field that names itself (the grey hint inside it, its tooltip)
  const named = norm(i.getAttribute('aria-label') ?? i.getAttribute('placeholder') ?? i.title);
  if (named) return named;
  const tr = i.closest('tr');
  if (tr) {
    const cells = [...tr.children], at = cells.findIndex((c) => c.contains(i));
    const text = norm(cells.filter((c) => !c.querySelector(FIELD)).map((c) => rowText(c)).join(' '));
    const head = norm(tr.closest('table')?.querySelector('thead tr')?.children[at]?.textContent);
    if (text) return tr.querySelectorAll(FIELD).length > 1 && head ? `${text} ${head}` : text;
    if (head) { const body = [...(tr.parentElement?.children ?? [])].filter((r) => r.querySelector(FIELD)); return `${head} ${body.indexOf(tr) + 1}`; }
  }
  let n: Element | null = i;
  for (let up = 0; up < 2 && n; up++, n = n.parentElement) {
    const prev = n.previousElementSibling;
    if (prev && !prev.matches(`${FIELD}, button`) && !prev.querySelector(`${FIELD}, button`) && norm(prev.textContent)) return norm(prev.textContent);
  }
  return '';
}
/** The fields on screen with the labels they are known by: a label two fields share is given its group's name before it ("paper size",
 *  "text size"), one still shared its number after it ("period", "period (2)"), and a field with no words its place ("field 7"). */
function fieldsOf(scope: ParentNode): { el: HTMLInputElement | HTMLSelectElement; label: string }[] {
  const all = [...scope.querySelectorAll<HTMLInputElement | HTMLSelectElement>(FIELD)].filter(visible).map((el) => ({ el, label: ownLabel(el) }));
  const counted = (list: typeof all) => { const c = new Map<string, number>(); for (const f of list) c.set(f.label, (c.get(f.label) ?? 0) + 1); return c; };
  const c1 = counted(all);
  const grouped = all.map((f) => { const lg = f.el.closest('fieldset')?.querySelector('legend'), legend = lg ? rowText(lg) : ''; return c1.get(f.label)! > 1 && legend && legend !== f.label ? { ...f, label: `${legend} ${f.label}`.trim() } : f; });
  const c2 = counted(grouped), seen = new Map<string, number>();
  // (a field with no words of its own anywhere is known by its place among the fields: "field 7", listed with its value and options)
  return grouped.map((f, n) => { if (!f.label) return { ...f, label: `field ${n + 1}` }; if (c2.get(f.label)! < 2) return f; const k = (seen.get(f.label) ?? 0) + 1; seen.set(f.label, k); return k === 1 ? f : { ...f, label: `${f.label} (${k})` }; });
}
/** What the user can click: buttons, tabs, the windows and toolbar buttons, menu items, labels, and the rows of lists and tables. With
 *  `row`, only what is in that row (the nearest row of a list or table, or the nearest box, holding that text). An exact name before one
 *  that starts with it, said in the answer. */
function findClickable(target: string, row?: string): { el: HTMLElement; exact: boolean } | { error: string } {
  const t = norm(target), scope = scopeNow();
  let pool = [...scope.querySelectorAll<HTMLElement>('button, .tab, .dirbtn, .tbtn, .ctxmenu > div, a, label, .listbox > *, .tblwrap tbody tr')].filter(visible);
  if (row != null) {
    const rw = norm(row);
    // the row: a list or table row named by those words (or by one of its cells), or the box around a text that is them; found in one pass
    const boxes = [...scope.querySelectorAll<HTMLElement>('*')].filter((e) => (e.matches('.listbox > *, tr') ? isRow(e, rw) : e.children.length === 0 && norm(e.textContent) === rw))
      .map((h) => h.closest<HTMLElement>('tr, .listbox > *') ?? h.parentElement).filter((b): b is HTMLElement => !!b);
    if (!boxes.length) return { error: `No row "${row}" is visible.` };
    pool = pool.filter((el) => boxes.some((b) => b.contains(el)));
  }
  const rowOf = (e: HTMLElement) => e.matches('.listbox > *, tr');
  const exact = pool.find((e) => (rowOf(e) ? isRow(e, t) : norm(e.textContent) === t) || norm(e.title) === t);
  if (exact) return { el: exact, exact: true };
  const start = pool.find((e) => (rowOf(e) ? rowWords(e) : norm(e.textContent)).startsWith(t) || norm(e.title).startsWith(t));
  return start ? { el: start, exact: false } : { error: `Nothing called "${target}" is visible${row != null ? ` in the row "${row}"` : ''}.` };
}
function findField(label: string): { el: HTMLInputElement | HTMLSelectElement; label: string; exact: boolean } | null {
  const t = norm(label), fields = fieldsOf(scopeNow());
  const exact = fields.find((f) => f.label === t);
  if (exact) return { ...exact, exact: true };
  const start = fields.find((f) => f.label.startsWith(t));
  return start ? { ...start, exact: false } : null;
}
function screen(): unknown {
  const ui = getUi();
  const dlgs = [...document.querySelectorAll<HTMLElement>('.dialog')];
  const d = dlgs[dlgs.length - 1];
  const sel = ui.selTask ? rows(getDb(), 'TASK').find((t) => t.task_id === ui.selTask) : undefined;
  const lists = d ? listRows(d) : [];
  return {
    window: ui.view, open_projects: ui.openProjects.length, selected_activity: sel ? `${sel.task_code} ${sel.task_name}` : null,
    dialog: d ? {
      title: d.querySelector('.dialog-title span')?.textContent,
      buttons: [...d.querySelectorAll('button')].filter((b) => visible(b) && !b.closest('.listbox, .tblwrap')).map((b) => b.textContent?.trim()).filter(Boolean),
      tabs: [...d.querySelectorAll('.tab')].map((b) => b.textContent?.trim()),
      // every field by the label ui type finds it by; a checkbox or an option by whether it is ticked; a dropdown with its options
      fields: fieldsOf(d).map(({ el, label }) => ({ label,
        value: el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio') ? el.checked : el.value,
        ...(el instanceof HTMLSelectElement ? { options: [...el.options].map((o) => o.text.trim()) } : {}),
        ...(el.disabled ? { disabled: true } : {}) })),
      ...(lists.length ? { lists } : {}),
      // what the dialog says besides its fields (a note, a warning, "Projects to schedule: …"), in its own words
      ...(() => { const said = [...d.querySelectorAll<HTMLElement>('p, .muted, h3, h4')].filter((e) => visible(e) && !e.closest('label, .listbox, .tblwrap')).map((e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean); return said.length ? { text: said } : {}; })(),
    } : null,
    toolbar: [...document.querySelectorAll<HTMLElement>('.toolbar .tbtn, .tbar .tbtn')].map((b) => b.title).filter(Boolean),
  };
}

/** The finders as ui uses them (the browser check of item 29.5 reads every dialog's fields through them). */
export const __liveFinders = { fieldsOf, findField, findClickable, scopeNow };

/** Run one live tool. Returns what the model should know. */
/** `givenUp`: true once the main process gave the call up (no answer in time): nothing is changed after that (item 26). */
export async function runLive(name: string, args: Record<string, any>, givenUp: () => boolean = () => false): Promise<unknown> {
  const out = await runCall(name, args, givenUp) as Record<string, unknown> | null;
  // every ui answer gives the screen after it, a refusal too
  return name === 'ui' && out && typeof out === 'object' && 'error' in out && !('screen' in out) ? { ...out, screen: screen() } : out;
}
/** What each step cannot run without (the merged tools' schemas cannot say it per action): refused in words, never guessed. */
const NEEDS: Record<string, string[]> = { ui_menu: ['path'], ui_click: ['target'], ui_type: ['field', 'text'], select_activity: ['activity_id'], open_report: ['report'], run_report_dialog: ['report'] };
async function runCall(name: string, args: Record<string, any>, givenUp: () => boolean): Promise<unknown> {
  // each action runs the steps it always ran: ui's actions; report's list, its rows and its Run Report dialog; edit's create_report alone, the Report Wizard
  const act = String(args.action ?? (name === 'ui' ? 'screen' : 'list'));
  if (name === 'ui' && !UI_STEP[act]) return { error: `ui: action ${JSON.stringify(args.action)} is not an accepted value. action is one of: ${Object.keys(UI_ACTIONS).join(', ')}.` };
  if (name === 'report' && act !== 'list' && act !== 'run') return { error: `report: action ${JSON.stringify(args.action)} is not an accepted value. action is one of: list, run.` };
  const ops = name === 'edit' && Array.isArray(args.operations) ? args.operations as Record<string, unknown>[] : [];
  const own = ops.filter((o) => o?.op === 'create_report');
  if (own.length && ops.length > 1) return { error: 'create_report is an operation of its own: send it alone (operations: [{op: "create_report", …}]), and the other operations in another edit call. Nothing was changed.' };
  const step = name === 'ui' ? UI_STEP[act] : name === 'report' ? (act === 'list' ? 'list_reports' : args.output != null ? 'run_report_dialog' : 'open_report') : own.length ? 'create_report' : name;
  if (step === 'create_report') { const { op: _op, ...spec } = own[0]; args = spec; }
  // (text may be empty: typing "" clears a field)
  const missing = (NEEDS[step] ?? []).filter((k) => args[k] == null || (k !== 'text' && String(args[k]).trim() === ''));
  if (missing.length) return { error: `${name === 'ui' ? `ui {action: ${act}}` : name === 'report' ? `report {action: run${args.output != null ? ', output' : ''}}` : name} needs ${missing.join(' and ')}. Nothing was done.` };
  try {
    switch (step) {
      case 'ui_screen': return screen();
      case 'ui_menu': {
        const path = String(args.path ?? '').split('>').map((s) => s.trim()).filter(Boolean);
        let items = menuTree, node: MenuNode | undefined;
        for (const p of path) { node = items.find((m) => norm(m.label) === norm(p)) ?? items.find((m) => norm(m.label).startsWith(norm(p))); if (!node) return { error: `No menu item "${p}" in ${path.join(' > ')}.` }; items = node.submenu ?? []; }
        if (!node?.id) return { error: `"${path.join(' > ')}" is a submenu, not a command.` };
        const chosen = path.map((p, i) => { let it = menuTree; for (let k = 0; k < i; k++) it = it.find((m) => norm(m.label) === norm(path[k]) || norm(m.label).startsWith(norm(path[k])))?.submenu ?? []; return it.find((m) => norm(m.label) === norm(p))?.label ?? it.find((m) => norm(m.label).startsWith(norm(p)))?.label ?? p; });
        await showMenu(chosen);
        run(node.id);
        await sleep(400);
        // a part matched by its start is said: the answer names what was chosen (item 26, rule 1)
        const guessed = chosen.some((c, i) => norm(c) !== norm(path[i]));
        return { done: chosen.join(' > '), ...(guessed ? { note: `"${path.join(' > ')}" is not an exact menu path; "${chosen.join(' > ')}" was chosen (the first item starting with each part).` } : {}), screen: screen() };
      }
      case 'ui_click': {
        const found = findClickable(String(args.target ?? ''), args.row != null ? String(args.row) : undefined);
        if ('error' in found) return { error: found.error, screen: screen() };
        const el = found.el;
        if ((el as HTMLButtonElement).disabled) return { error: `"${args.target}" is disabled right now.`, screen: screen() };
        await clickEl(el);
        await sleep(300);
        // what was clicked, by its own text; one matched by its start is said (item 26, rule 1)
        const name = (el.matches('.listbox > *, tr') ? rowWords(el) : (el.textContent ?? '').trim()) || el.title;
        return { clicked: name, ...(args.row != null ? { row: args.row } : {}), ...(found.exact ? {} : { note: `Nothing is called "${args.target}" exactly; "${name}", the first whose text starts with it, was clicked.` }), screen: screen() };
      }
      case 'ui_type': {
        const found = findField(String(args.field));
        if (!found) return { error: `No field labelled "${args.field}" is on screen (screen.dialog.fields gives each field's label).` };
        const el = found.el, text = String(args.text);
        // a field the dialog has greyed out takes nothing (as a disabled button is not clicked)
        if (el.disabled) return { error: `"${found.label}" is greyed out right now: nothing was typed.` };
        const tick = el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio');
        // a checkbox or an option takes true or false, checked before anything is touched; it is pressed once, and only to change it
        if (tick) {
          if (text !== 'true' && text !== 'false') return { error: `"${found.label}" is a ${el.type === 'radio' ? 'choice' : 'checkbox'}: type true or false. Nothing was changed.` };
          if (el.type === 'radio' && text === 'false' && el.checked) return { error: `"${found.label}" is one of several choices: choose another with true. Nothing was changed.` };
          el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          await moveTo(el);
          if (String(el.checked) !== text) await clickEl(el);
        } else {
          // a dropdown takes one of its options: another text is refused with the options, before anything is touched (item 26, rule 1)
          const opt = el instanceof HTMLSelectElement ? [...el.options].find((o) => norm(o.text) === norm(text) || o.value === text) : undefined;
          if (el instanceof HTMLSelectElement && !opt) return { error: `"${found.label}" has no option "${text}"; its options: ${[...el.options].map((o) => `"${o.text.trim()}"`).join(', ')}. Nothing was changed.` };
          await clickEl(el);
          const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
          if (el instanceof HTMLSelectElement || el.type === 'date' || el.type === 'datetime-local') {
            setter.call(el, opt ? opt.value : text); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
          } else {
            setter.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true }));
            for (let i = 1; i <= text.length; i++) { setter.call(el, text.slice(0, i)); el.dispatchEvent(new Event('input', { bubbles: true })); await sleep(28); }
          }
        }
        return { typed: text, into: found.label, ...(found.exact ? {} : { note: `No field is labelled "${args.field}" exactly; "${found.label}", the first whose label starts with it, was typed into.` }), screen: screen() };
      }
      case 'select_activity': {
        // an activity of a project that is not open is refused, naming where it is (item 26, rule 1: it was selected in a closed project)
        const t = rows(getDb(), 'TASK').find((x) => x.task_code === String(args.activity_id) && getUi().openProjects.includes(x.proj_id));
        if (!t) {
          const elsewhere = rows(getDb(), 'TASK').filter((x) => x.task_code === String(args.activity_id)).map((x) => rows(getDb(), 'PROJECT').find((p) => p.proj_id === x.proj_id)?.proj_short_name).filter(Boolean);
          return { error: elsewhere.length ? `Activity "${args.activity_id}" is not in the open project(s); it is in ${elsewhere.join(', ')}: open that project first.` : `No activity "${args.activity_id}" in the open project(s).` };
        }
        const btn = [...document.querySelectorAll<HTMLElement>('.dirbtn')].find((b) => norm(b.textContent) === 'activities');
        if (getUi().view !== 'activities' && btn) await clickEl(btn);
        setUi({ view: 'activities', selTasks: [t.task_id], selTask: t.task_id, revealTask: t.task_id });
        await sleep(350);
        const row = document.querySelector<HTMLElement>('.grid-row.sel');
        if (row) await moveTo(row);
        return { selected: `${t.task_code} ${t.task_name}`, screen: screen() };
      }
      case 'edit': {
        if (!Array.isArray(args.operations)) return { error: 'operations must be a list of edit operations ([{op: ...}, ...]); nothing was changed.' };
        const ops = args.operations;
        const dels = ops.filter((o: { op?: string }) => o?.op === 'delete_activity' || o?.op === 'dissolve_activity' || o?.op === 'delete_wbs' || o?.op === 'delete_relationship' || o?.op === 'delete_resource' || o?.op === 'delete_code_value');
        const projId = getUi().openProjects[0];
        let proj = projId ? rows(getDb(), 'PROJECT').find((p) => p.proj_id === projId)?.proj_short_name : undefined;
        // deleting inside a project the assistant created in this session (e.g. trimming a copy) needs no confirmation
        const ownWork = !!proj && aiCreated.has(proj.toLowerCase()) && ops.every((o: Record<string, unknown>) => o?.project == null || String(o.project).toLowerCase() === proj!.toLowerCase());
        const mk = ops.findIndex((o: Record<string, unknown>) => o?.op === 'add_project' || o?.op === 'copy_project');
        const inNew = mk >= 0 && dels.every((o: Record<string, unknown>) => ops.indexOf(o) > mk && o.project == null);
        if (dels.length && !ownWork && !inNew && !(await window.p6.confirm(`The AI assistant wants to make ${ops.length} change(s), including ${dels.length} deletion(s).`, [...dels.map((o: Record<string, unknown>) => `${o.op} ${o.id ?? `${o.pred ?? ''} ${o.succ ?? ''}`}`), ...(ops.length > dels.length ? [`and ${ops.length - dels.length} other change(s)`] : [])].join('\n') + '\n\nAllow? (You can undo with Ctrl+Z.)'))) return { error: 'The user declined.' };
        // the agent was told the call failed while the user was deciding: nothing is changed now (item 26: a given-up call does not land later)
        if (givenUp()) return { error: 'This call was given up before the user answered (no answer in time): nothing was changed.' };
        // operations need not name the project: the open one, or the one this batch creates (from its add_project on)
        // (item 64.1, rule A: a field the agent sent that the operation has no use for refuses the call, as the agent's edit does; the
        // project put in here is not the agent's, so an operation with no use for it is not refused for it)
        const projectAdded = new WeakSet<object>();
        const withProj = ops.map((o: Record<string, unknown>) => {
          if ((o?.op === 'add_project' || o?.op === 'copy_project') && typeof o.id === 'string') { proj = o.id.trim(); return o; }
          if (!proj || o?.op === 'add_calendar' || o?.op === 'add_holidays' || o?.op === 'add_resource') return o;
          const w = { project: proj, ...o };
          if (o?.project === undefined) projectAdded.add(w);
          return w;
        });
        let r!: ReturnType<typeof applyOps>;
        const before = new Set(rows(getDb(), 'TASK').map((t) => t.task_id));
        mutate(`AI: ${ops.length} change(s)`, (d) => { r = applyOps(d, withProj, { hoursPerDay: getUi().prefs.hoursPerDay, calendarDays: true, strictFields: true, projectAdded }); if (!r.ok) throw new Error(`operation ${r.error!.index + 1} (${(r.error!.op as { op?: string })?.op ?? '?'}): ${r.error!.message} Nothing in this call was applied.`); });
        // a created project is opened on screen, like File > Open
        const created = withProj.filter((o: Record<string, unknown>) => o?.op === 'add_project' || o?.op === 'copy_project').at(-1) as { id?: string } | undefined;
        const newId = created && rows(getDb(), 'PROJECT').find((p) => p.proj_short_name === String(created.id).trim() && !p._baseline_of)?.proj_id;
        if (created?.id) aiCreated.add(String(created.id).trim().toLowerCase());
        if (newId) setUi({ openProjects: [newId], view: 'activities', selTasks: [], selTask: undefined, selWbs: undefined, collapsed: {} });
        const codes = new Set(ops.flatMap((o: Record<string, unknown>) => [o.id, o.activity, o.pred, o.succ].filter(Boolean).map(String)));
        const touched = rows(getDb(), 'TASK').filter((t) => !before.has(t.task_id) || codes.has(t.task_code)).map((t) => t.task_id);
        if (touched.length) setUi({ view: 'activities', selTasks: touched, selTask: touched[0], revealTask: touched[0] });
        return { ...r, note: 'Applied as one step; the user can undo it with Ctrl+Z. Run Tools > Schedule (F9) to recalculate other activities.' };
      }
      case 'list_reports': return { reports: listReports(getDb()).map((e) => ({ id: e.id, name: e.name, group: e.group, kind: e.kind, description: e.description })) };
      case 'open_report': {
        const ui0 = getUi();
        if (!ui0.openProjects.length) return { error: 'Open a project first.' };
        // weeks: a whole number of 1 or more when given (refused otherwise, not turned into 3), as run_report takes it
        if (args.weeks != null && !(Number.isSafeInteger(args.weeks) && args.weeks >= 1)) return { error: `weeks must be a whole number of 1 or more (got ${JSON.stringify(args.weeks)}).` };
        // (a refusal of the report's data is answered in its own words and next step: item 76, review)
        let ran: ReturnType<typeof runReport>;
        try { ran = runReport(getDb(), ui0.openProjects, String(args.report ?? ''), { prefs: ui0.prefs, weeks: args.weeks }); }
        catch (e) { if (e instanceof DataError) return { error: e.message, hint: e.hint }; throw e; }
        const { entry, report } = ran;
        setUi({ view: 'reports' });
        await sleep(400);
        const item = [...document.querySelectorAll<HTMLElement>('.report-item')].find((el) => el.textContent?.replace(/ \*$/, '') === entry.name);
        if (item) await clickEl(item); else setUi({ detailTab: entry.id });
        // a reading tool returns what is asked: every row by default, offset / limit for a part (item 26, rule 3); wrong numbers are refused
        const whole = (v: unknown, what: string) => (v == null ? undefined : typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null) ?? (() => { throw new Error(`${what} must be a whole number of 0 or more.`); })();
        const from = whole(args.offset, 'offset') ?? 0, count = whole(args.max_rows, 'max_rows');
        if (count === 0) throw new Error('max_rows must be a whole number of 1 or more.');
        const next = count != null && from + count < report.rows.length ? from + count : undefined;
        return { id: entry.id, name: entry.name, title: report.title, subtitle: report.subtitle, columns: report.columns, total_rows: report.rows.length, ...(from || count != null ? { offset: from } : {}), ...(next != null ? { truncated: true, next_offset: next } : {}), rows: report.rows.slice(from, count != null ? from + count : undefined).map((r) => (r.bold ? { group: r.cells.find(Boolean) ?? '', level: r.level } : Object.fromEntries(report.columns.map((c, i) => [c, r.cells[i] ?? ''])))) };
      }
      case 'create_report': {
        // an unknown subject is refused with the subjects (item 26, rule 1: it built an activities report)
        const subj = args.subject == null ? 'activities' : (Object.keys(SUBJECTS) as (keyof typeof SUBJECTS)[]).find((k) => k === args.subject);
        if (!subj) return { error: `Unknown subject "${args.subject}"; subjects: ${Object.keys(SUBJECTS).join(', ')}.` };
        const spec = parseSpec({ ...args, subject: subj, columns: Array.isArray(args.columns) && args.columns.length ? args.columns : SUBJECTS[subj].defaultColumns });
        if (!spec) return { error: 'Give the report a name.' };
        const known = new Set(subjectColumns(getDb(), spec.subject).map((c) => c.id));
        const unknown = spec.columns.filter((c) => !known.has(c));
        if (unknown.length) return { error: `Unknown column(s) for ${spec.subject}: ${unknown.join(', ')}`, columns: [...known] };
        if (spec.filter !== 'all' && !reportFilters(getDb()).some((f) => f.id === spec.filter)) return { error: `Unknown filter "${spec.filter}"`, filters: reportFilters(getDb()) };
        setUi({ view: 'reports' });
        openDialog('reportWizard', { preset: spec, runAfter: false });
        const top = () => [...document.querySelectorAll<HTMLElement>('.dialog')].at(-1);
        // AGREED LIMIT (owner, 2026-11-28): 6 pages, 1.1 s apart — the Report Wizard is clicked through its six pages so the user can watch each — why: item 26 rule 5, "Timers, memory, and safety - agreed" — necessary because it is the wizard's page count; 1.1 s arbitrary by agreement.
        for (let step = 0; step < 6; step++) {
          await sleep(1100);
          const btn = [...(top()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => /^(Next >|Finish)$/.test(b.textContent?.trim() ?? ''));
          if (!btn) return { error: 'The Report Wizard closed before it finished.' };
          await clickEl(btn);
        }
        await sleep(300);
        const e = listReports(getDb()).find((x) => x.kind === 'custom' && x.name === spec.name);
        return e ? { saved: e.name, id: e.id, group: e.group, note: `Saved and selected in the Reports window. report {action: run, report: "${e.name}"} reads it; with output, prints or exports it.` } : { error: 'The report was not saved.' };
      }
      case 'run_report_dialog': {
        const e = listReports(getDb()).find((x) => x.id === args.report || x.name.toLowerCase() === String(args.report ?? '').toLowerCase());
        if (!e) return { error: `No report "${args.report}".` };
        // an unknown output is refused with the outputs (item 26, rule 1: it opened a Print Preview)
        if (!REPORT_OUTPUTS.includes(String(args.output))) return { error: `Unknown output "${args.output}"; outputs: ${REPORT_OUTPUTS.join(', ')}.` };
        const out = String(args.output);
        setUi({ view: 'reports', detailTab: e.id });
        openDialog('runReport', { reportId: e.id, output: out });
        return { opened: 'Run Report', report: e.name, output: out };
      }
    }
    return { error: `Unknown tool ${name}` };
  } catch (e) {
    return { error: (e as Error).message };
  } finally { hideSoon(); }
}
