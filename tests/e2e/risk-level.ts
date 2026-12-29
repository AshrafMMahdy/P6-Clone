// Item 29.7 on the real desktop app: "Resource level after each iteration" on both Risks screens (the Risks window's Analysis tab and
// Extensions > Monte Carlo): ticking it sets the iterations to the levelled default for the programme's size, unticking back to 2,000; its
// hover text says how it levels; a levelled run shows each P-value's 95% band. Then the window's heap: half the machine (owner 2026-11-30).
//   node tests/e2e/risk-level.ts [screenshot dir]   (after node scripts/build.mjs; on Linux under xvfb-run)
// EXPECT_MACHINE_MB: the machine's memory as the app sees it (its container's limit when it has one), to check the heap against; when unset
// it is read here the way the app reads it.
import { _electron as electron } from 'playwright';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { machineMemBytes } from '../../core/machine.ts';
import { leveledIterations } from '../../core/risk/montecarlo.ts';
const ok = (c: boolean, m: string) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const shots = process.argv[2];
const root = join(import.meta.dirname, '..', '..'), ud = mkdtempSync(join(tmpdir(), 'p6lvl-'));
const sample = join(root, 'Sample XERs', '129 trial.xer'); // 2,068 activities, resources with limits
for (const f of [join(root, 'dist', 'main.cjs'), join(root, 'dist', 'schedulecraft-mcp-app.cjs'), sample]) if (!existsSync(f)) throw new Error(`${f} is missing: node scripts/build.mjs first`);
const app = await electron.launch({ args: [root, '--user-data', ud, '--import', sample], cwd: root });
await app.evaluate(({ dialog }) => { dialog.showErrorBox = () => {}; process.on('uncaughtException', () => process.exit(1)); });
const win = await app.firstWindow();
await win.setViewportSize({ width: 1400, height: 900 }).catch(() => {});
const errors: string[] = []; win.on('pageerror', (e) => errors.push(e.message));
const menu = (id: string) => app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send('menu', id), id);
const shot = async (name: string) => { if (shots) await win.screenshot({ path: join(shots, name) }); };
const LEVEL = 'label:has-text("Resource level after each iteration")';
const HOW = /forward and backward as with Preserve scheduled early and late dates cleared, so the float and criticality are the levelled ones/;

try {
  await win.waitForSelector('button:has-text("View Diagnostics...")', { timeout: 60_000 }); await win.click('button:has-text("Next >")'); await win.click('button:has-text("Finish")');
  await win.waitForSelector('.grid-row', { timeout: 120_000 });
  for (let i = 0; i < 4 && (await win.locator('.dialog').count()); i++) { await win.keyboard.press('Escape'); await win.waitForTimeout(150); }
  const expected = leveledIterations(2068);

  // ---- the window's heap: half the machine, under Electron's own ceiling for a window (about 3.5 GB: V8's pointer compression; main/heap.ts)
  const machineMb = Number(process.env.EXPECT_MACHINE_MB) || Math.round(machineMemBytes() / 1048576);
  const flag = await app.evaluate(({ app }) => app.commandLine.getSwitchValue('js-flags'));
  ok(flag === `--max-old-space-size=${Math.floor(machineMb / 2)}`, `the window is started with half the machine: ${flag} on a machine of ${machineMb} MB`);
  const heapMb = Math.round(await win.evaluate(() => (performance as unknown as { memory: { jsHeapSizeLimit: number } }).memory.jsHeapSizeLimit) / 1048576);
  const half = Math.floor(machineMb / 2), ELECTRON_WINDOW_CEILING_MB = 3586; // (measured on Electron 44, whatever the flag above it)
  ok(heapMb <= half + 256 && heapMb >= Math.min(half, ELECTRON_WINDOW_CEILING_MB), `the window's heap: ${heapMb} MB (half the machine is ${half} MB; Electron holds a window to ${ELECTRON_WINDOW_CEILING_MB})`);

  // ---- Risks window, Analysis tab
  await menu('project.risks'); await win.waitForSelector('.tab:has-text("Estimates")');
  await win.click('.tab:has-text("Estimates")'); await win.click('button:has-text("Set defaults")'); await win.waitForSelector('text=/Estimates set for \\d+ activities/', { timeout: 60_000 });
  await win.click('.tab:has-text("Analysis")');
  const iters = win.locator('label:has-text("Iterations") input').first();
  ok((await iters.inputValue()) === '2000', `Risks window: 2,000 iterations before the box is ticked (${await iters.inputValue()})`);
  ok(HOW.test((await win.locator(LEVEL).first().getAttribute('title')) ?? ''), 'Risks window: the hover text says it levels forward and backward, Preserve cleared');
  await win.locator(`${LEVEL} input`).first().check();
  ok((await iters.inputValue()) === String(expected), `Risks window: ticked, the iterations go to the levelled default for 2,068 activities, ${expected} (${await iters.inputValue()})`);
  await win.locator(`${LEVEL} input`).first().uncheck();
  ok((await iters.inputValue()) === '2000', `Risks window: unticked, back to 2,000 (${await iters.inputValue()})`);
  await win.locator(`${LEVEL} input`).first().check();
  await iters.fill('20'); await win.locator('label:has-text("Seed") input').first().fill('42');
  await win.click('button:has-text("Run Risk Analysis")'); await win.waitForSelector('text=/Last run: 20 iterations, seed 42/', { timeout: 300_000 });
  const finishTable = await win.locator('table.tbl').first().innerText();
  for (const k of ['P10', 'P50', 'P80', 'P90']) ok(new RegExp(`${k}\\s+[^\\n]*\\(95%: [^)]+ – [^)]+\\)`).test(finishTable), `Risks window: the levelled run shows ${k} with its 95% band`);
  await shot('risks-window-levelled.png');

  // ---- Extensions > Monte Carlo
  await menu('tools.extensions'); await win.waitForSelector('text=DCMA 14-point');
  await win.locator('.dirbtn', { has: win.locator('b', { hasText: /^Monte Carlo$/ }) }).click(); await win.waitForTimeout(150);
  const it2 = win.locator('.winbody').last().locator('label:has-text("Iterations") input').first();
  const lvl2 = win.locator('.winbody').last().locator(LEVEL).first();
  ok(HOW.test((await lvl2.getAttribute('title')) ?? ''), 'Monte Carlo panel: the hover text says it levels forward and backward, Preserve cleared');
  await lvl2.locator('input').check();
  ok((await it2.inputValue()) === String(expected), `Monte Carlo panel: ticked, ${expected} iterations (${await it2.inputValue()})`);
  await lvl2.locator('input').uncheck();
  ok((await it2.inputValue()) === '2000', `Monte Carlo panel: unticked, back to 2,000 (${await it2.inputValue()})`);
  await lvl2.locator('input').check();
  await it2.fill('20'); await win.locator('.winbody').last().locator('label:has-text("Seed") input').first().fill('42');
  await win.click('button:has-text("Run Monte Carlo")'); await win.waitForSelector('[data-p="P90"]', { timeout: 300_000 });
  for (const k of ['P10', 'P50', 'P80', 'P90']) {
    const card = await win.locator(`[data-p="${k}"]`).innerText();
    ok(/\S+ – \S+/.test(card.split('\n').slice(2).join(' ')), `Monte Carlo panel: the ${k} card shows its 95% band (${card.replace(/\n/g, ' | ')})`);
  }
  await shot('monte-carlo-panel-levelled.png');
  ok(!errors.length, `no page errors (${errors.join(' | ')})`);
} finally {
  await app.close();
}
