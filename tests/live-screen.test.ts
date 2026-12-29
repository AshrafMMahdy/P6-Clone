// The embedded agent's ui tool on the app's own dialogs, in Chromium (item 29.5, owner 2026-11-30: the bespoke print-options and undo
// tools are gone, so File > Page Setup and every other dialog must be workable on screen): each field of each dialog has a label the
// tool finds it by; Page Setup is set from end to end through ui, each column by its row; View > Columns picks a row on its press.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright';

const own = chromium.executablePath();
const CHROME = [process.env.SCHEDULECRAFT_CHROMIUM, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/google-chrome', own].find((p) => p && existsSync(p));

async function openPage(): Promise<{ page: Page; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'p6-live-screen-'));
  // the page's bundle: the dialogs and the ui tool as the app ships them; Node's modules (imported by code the dialogs never call here) answer nothing
  await build({ entryPoints: [join(import.meta.dirname, 'fixtures', 'live-screen-page.tsx')], bundle: true, format: 'esm', platform: 'browser', outfile: join(dir, 'page.js'), logLevel: 'error',
    loader: { '.ttf': 'empty', '.woff2': 'empty', '.woff': 'empty', '.svg': 'dataurl', '.png': 'dataurl', '.css': 'empty' },
    plugins: [{ name: 'node-modules', setup(b) {
      b.onResolve({ filter: /^node:|^(fs|path|crypto|vm|os|url|zlib|stream|util|child_process|worker_threads)$/ }, (a) => ({ path: a.path, namespace: 'node-stub' }));
      b.onLoad({ filter: /.*/, namespace: 'node-stub' }, () => ({ contents: 'module.exports = new Proxy({}, { get: (_t, k) => (k === "__esModule" ? false : () => { throw new Error("no Node in the page"); }) });', loader: 'js' }));
    } }] });
  await build({ entryPoints: [join(import.meta.dirname, '..', 'renderer', 'styles.css')], bundle: true, outfile: join(dir, 'page.css'), logLevel: 'error', loader: { '.ttf': 'empty', '.woff2': 'empty', '.woff': 'empty', '.svg': 'dataurl', '.png': 'dataurl' } });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="page.css"></head><body><div id="root"></div><script type="module" src="page.js"></script></body></html>');
  const type = (f: string) => (f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html');
  const srv = createServer((q, r) => { const f = join(dir, q.url === '/' ? 'index.html' : q.url!.slice(1)); if (!existsSync(f)) { r.statusCode = 404; r.end(); return; } r.setHeader('content-type', type(f)); r.end(readFileSync(f)); });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const browser = await chromium.launch({ executablePath: CHROME });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${(srv.address() as { port: number }).port}/`);
  await page.waitForFunction(() => 'page' in window, null, { timeout: 30_000 }).catch(() => { throw new Error(`the page did not load: ${errors.join(' | ')}`); });
  return { page, close: async () => { await browser.close(); srv.close(); rmSync(dir, { recursive: true, force: true }); assert.deepEqual(errors, []); } };
}
const ui = (page: Page, args: Record<string, unknown>) => page.evaluate((a) => (window as any).page.live.runLive('ui', a), args) as Promise<any>;

test('File > Page Setup set from end to end through ui: every setting the print-options tool took, each column by its row', { skip: !CHROME && 'no Chromium here', timeout: 180_000 }, async () => {
  const { page, close } = await openPage();
  try {
    assert.equal((await ui(page, { action: 'menu', path: 'File > Page Setup...' })).done, 'File > Page Setup...');
    const first = await ui(page, {});
    // the fields by the labels ui types into; two "Size" fields by their groups
    assert.deepEqual(first.dialog.fields.map((f: any) => f.label), ['paper size', 'portrait', 'landscape', 'top', 'bottom', 'left', 'right', 'text size']);
    assert.ok(first.dialog.fields[0].options.includes('A4 (210 x 297 mm)'));
    // what the dialog says besides its fields is read too
    assert.ok(first.dialog.text?.some((t: string) => /smaller text fits more rows per page/.test(t)) || (await ui(page, { action: 'click', target: 'Header' })).screen.dialog.text?.some((t: string) => /^Variables:/.test(t)), JSON.stringify(first.dialog.text));
    await ui(page, { action: 'click', target: 'Page' });
    const steps: Record<string, unknown>[] = [
      { action: 'type', field: 'paper size', text: 'A4' }, { action: 'type', field: 'text size', text: '9' }, { action: 'type', field: 'bottom', text: '15' },
      { action: 'type', field: 'portrait', text: 'true' },
      { action: 'click', target: 'Content' }, { action: 'type', field: 'columns only', text: 'true' }, { action: 'type', field: 'relationship lines', text: 'true' },
      { action: 'type', field: 'dates', text: 'true' }, { action: 'type', field: 'from', text: '2026-01-05' }, { action: 'type', field: 'to', text: '2026-06-30' },
      { action: 'click', target: 'Columns' }, { action: 'type', field: 'same columns as the layout (view > columns)', text: 'false' },
      { action: 'click', target: 'Hide', row: 'Original Duration' }, { action: 'click', target: 'Show', row: 'Free Float' }, { action: 'click', target: '▲', row: 'Free Float' },
      // (here, on the Columns tab: a row that is not there, or a name not in the row, is refused; nothing else is clicked)
      { refused: { action: 'click', target: 'Show', row: 'No Such Column' }, error: 'No row "No Such Column" is visible.' },
      { refused: { action: 'click', target: 'Show', row: 'Total Float' }, error: 'Nothing called "Show" is visible in the row "Total Float".' },
      { action: 'click', target: 'Header' }, { action: 'type', field: 'center', text: '[Project Name] — print test' },
      { action: 'click', target: 'Footer' }, { action: 'type', field: 'right', text: 'Sheet [Page]/[Pages]' },
    ];
    const answers = [];
    for (const s of steps) {
      if (s.refused) { assert.equal((await ui(page, s.refused as Record<string, unknown>)).error, s.error); continue; }
      const r = await ui(page, s); assert.equal(r.error, undefined, `${JSON.stringify(s)}: ${JSON.stringify(r).slice(0, 300)}`); answers.push(r);
    }
    // the screen lists each column's row with its buttons, and says which row a click was in
    const lists = answers[12].screen.dialog.lists;
    assert.deepEqual(lists.map((l: any) => l.list), ['printed', 'available']);
    assert.ok(lists[1].rows.some((r: any) => r.text === 'original duration' && r.buttons.join() === 'Show'));
    assert.equal(answers[13].row, 'Free Float');
    assert.equal((await ui(page, { action: 'click', target: 'OK' })).error, undefined);
    const saved = JSON.parse(await page.evaluate(() => localStorage.getItem('schedulecraft.pageSetup') ?? '{}'));
    assert.deepEqual({ paper: saved.paper, landscape: saved.landscape, fontPt: saved.fontPt, margins: saved.margins, content: saved.content, showLinks: saved.showLinks, range: saved.range, from: saved.from, to: saved.to, header: saved.header.center, footer: saved.footer.right, columns: saved.columns },
      { paper: 'A4', landscape: false, fontPt: 9, margins: { top: 10, bottom: 15, left: 10, right: 10 }, content: 'table', showLinks: true, range: 'custom', from: '2026-01-05', to: '2026-06-30', header: '[Project Name] — print test', footer: 'Sheet [Page]/[Pages]',
        columns: ['task_code', 'task_name', 'rem_dur', 'pct', 'start', 'finish', 'free_float', 'total_float'] });
    // a field is found by its full label; the start of one is taken and said
    await page.evaluate(() => (window as any).page.show('')); // (the page's dialogs close on OK only in the app: shut here before it opens again)
    const part = await ui(page, { action: 'menu', path: 'File > Page Setup...' }).then(() => ui(page, { action: 'type', field: 'paper', text: 'A3' }));
    assert.equal(part.into, 'paper size');
    assert.match(part.note, /^No field is labelled "paper" exactly; "paper size", the first whose label starts with it, was typed into\.$/);
    assert.match((await ui(page, { action: 'type', field: 'portrait', text: 'false' })).error, /is one of several choices: choose another with true/); // (portrait is the chosen one here)
  } finally { await close(); }
});

test('a refusal touches nothing: a checkbox or option given neither true nor false, a greyed-out field, a missing argument, an action ui does not have; a box typed to the value it has is not pressed', { skip: !CHROME && 'no Chromium here', timeout: 180_000 }, async () => {
  const { page, close } = await openPage();
  try {
    await ui(page, { action: 'menu', path: 'File > Page Setup...' });
    await ui(page, { action: 'click', target: 'Content' });
    const value = async (label: string) => (await ui(page, {})).dialog.fields.find((f: any) => f.label === label);
    assert.match((await ui(page, { action: 'type', field: 'relationship lines', text: 'yes' })).error, /^"relationship lines" is a checkbox: type true or false\. Nothing was changed\.$/);
    assert.equal((await value('relationship lines')).value, false);
    assert.match((await ui(page, { action: 'type', field: 'whole project', text: 'false' })).error, /choose another with true\. Nothing was changed\.$/);
    assert.equal((await value('whole project')).value, true);
    // the dates are greyed out until "Dates" is chosen: nothing is typed into them
    assert.equal((await value('from')).disabled, true);
    const grey = await ui(page, { action: 'type', field: 'from', text: '2026-01-05' });
    assert.match(grey.error, /^"from" is greyed out right now: nothing was typed\.$/);
    assert.ok(grey.screen, 'a refusal carries the screen');
    assert.equal((await value('from')).value, '');
    // an option already off typed false stays as it is; a dropdown's unknown option is refused with its options
    assert.equal((await ui(page, { action: 'type', field: 'dates', text: 'false' })).error, undefined);
    assert.equal((await value('whole project')).value, true);
    // a box typed to the value it has is not pressed (pressing "same columns" twice would put the layout's columns back)
    await ui(page, { action: 'click', target: 'Columns' });
    await ui(page, { action: 'type', field: 'same columns as the layout (view > columns)', text: 'false' });
    await ui(page, { action: 'click', target: 'Hide', row: 'Original Duration' });
    const again = await ui(page, { action: 'type', field: 'same columns as the layout (view > columns)', text: 'false' });
    assert.ok(!again.screen.dialog.lists[0].rows.some((r: any) => r.text === 'original duration'), 'Original Duration stays hidden');
    // a missing argument is refused in words, never guessed
    assert.equal((await ui(page, { action: 'click' })).error, 'ui {action: click} needs target. Nothing was done.');
    assert.equal((await ui(page, { action: 'type', field: 'right' })).error, 'ui {action: type} needs text. Nothing was done.');
    assert.equal((await ui(page, { action: 'menu', path: ' ' })).error, 'ui {action: menu} needs path. Nothing was done.');
    assert.equal((await ui(page, { action: 'select' })).error, 'ui {action: select} needs activity_id. Nothing was done.');
    const odd = await ui(page, { action: 'drag' });
    assert.equal(odd.error, 'ui: action "drag" is not an accepted value. action is one of: screen, menu, click, type, select.');
    assert.equal(odd.screen.dialog.title, 'Page Setup');
  } finally { await close(); }
});

test('a text area is typed into; a long table is searched by row at once (3,000 rows), and its list is named by its heading with the rows in view', { skip: !CHROME && 'no Chromium here', timeout: 180_000 }, async () => {
  const { page, close } = await openPage();
  try {
    await page.evaluate(() => {
      const d = document.createElement('div'); d.className = 'dialog';
      d.innerHTML = '<div class="dialog-title"><span>Test</span></div><label>Notes <textarea></textarea></label><div>Activities</div><div class="tblwrap" style="height:200px;overflow:auto"><table class="tbl"><thead><tr><th>Activity ID</th><th>Name</th><th></th></tr></thead><tbody>'
        + Array.from({ length: 3000 }, (_, i) => `<tr><td>A${i}</td><td>Activity ${i}</td><td><button onclick="this.closest('tr').classList.add('sel')">Pick</button></td></tr>`).join('') + '</tbody></table></div>';
      document.body.appendChild(d);
    });
    const typed = await ui(page, { action: 'type', field: 'notes', text: 'two lines\nof notes' });
    assert.equal(typed.error, undefined, JSON.stringify(typed).slice(0, 200));
    assert.equal(await page.evaluate(() => document.querySelector('textarea')!.value), 'two lines\nof notes');
    const t0 = Date.now();
    const pick = await ui(page, { action: 'click', target: 'Pick', row: 'A2999' });
    const took = Date.now() - t0;
    assert.equal(pick.error, undefined);
    assert.equal(await page.evaluate(() => document.querySelector('tr.sel td')?.textContent), 'A2999');
    assert.ok(took < 10_000, `the row search took ${took} ms`); // (the old search grew with the square of the rows: 6 s at 1,500)
    const list = pick.screen.dialog.lists[0];
    assert.equal(list.list, 'activities');
    assert.equal(list.rows_total, 3000);
    assert.ok(list.rows.length > 0 && list.rows.length < 3000 && list.rows.some((r: any) => r.text === 'a2999 | activity 2999 | ' || r.text.startsWith('a2999 | activity 2999')), JSON.stringify(list.rows.slice(0, 3)));
    // a table row is clicked by one of its cells
    assert.equal((await ui(page, { action: 'click', target: 'A10' })).clicked, 'a10 | activity 10');
  } finally { await close(); }
});

test('View > Columns: a row is picked on its press, as a mouse picks it, then moved with ">"', { skip: !CHROME && 'no Chromium here', timeout: 180_000 }, async () => {
  const { page, close } = await openPage();
  try {
    await ui(page, { action: 'menu', path: 'View > Columns...' });
    const pick = await ui(page, { action: 'click', target: 'Free Float' });
    assert.equal(pick.clicked, 'free float');
    assert.ok(pick.screen.dialog.lists[0].rows.some((r: any) => r.text === 'free float' && r.selected));
    await ui(page, { action: 'click', target: '>' });
    await ui(page, { action: 'click', target: 'OK' });
    assert.deepEqual(await page.evaluate(() => (window as any).page.getUi().columns), ['task_code', 'task_name', 'orig_dur', 'rem_dur', 'pct', 'start', 'finish', 'total_float', 'free_float']);
  } finally { await close(); }
});

test('every field of every dialog has a label ui finds it by again (its own label, its table row and column, its group, its hint, or its place)', { skip: !CHROME && 'no Chromium here', timeout: 300_000 }, async () => {
  const { page, close } = await openPage();
  try {
    const names: string[] = await page.evaluate(() => (window as any).page.dialogs);
    let fields = 0, rendered = 0;
    for (const n of names) {
      await page.evaluate((x) => (window as any).page.show(x), n);
      await page.waitForTimeout(120);
      if (await page.locator('[data-failed]').count()) continue; // (needs an open project or the app around it: the e2e runs it)
      rendered++;
      const tabs: string[] = await page.evaluate(() => [...document.querySelectorAll('.dialog .tab')].map((t) => t.textContent!.trim()));
      for (const t of [null, ...tabs]) {
        if (t) await ui(page, { action: 'click', target: t });
        const r = await page.evaluate(() => {
          const scr = (window as any).page.live;
          const shown = [...document.querySelectorAll<HTMLElement>('.dialog input, .dialog select, .dialog textarea')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
          return scr.runLive('ui', {}).then((s: any) => ({ shown: shown.length, labels: (s.dialog?.fields ?? []).map((f: any) => f.label) as string[] }));
        });
        assert.equal(r.labels.length, r.shown, `${n} ${t ?? ''}: every field is listed`);
        assert.equal(new Set(r.labels).size, r.labels.length, `${n} ${t ?? ''}: labels are distinct ${JSON.stringify(r.labels)}`);
        assert.ok(r.labels.every((l: string) => l && l.length < 120), `${n} ${t ?? ''}: ${JSON.stringify(r.labels)}`);
        fields += r.shown;
      }
    }
    assert.ok(rendered >= 30 && fields >= 100, `${rendered} dialogs, ${fields} fields`);
  } finally { await close(); }
});
