// Package the app as a normal Windows program folder (no installer, no extra tools):
// release/ScheduleCraft/ScheduleCraft.exe plus a shortcut with the app icon. Uses Electron's own prebuilt runtime.
// Usage: node scripts/package.mjs
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { iconIco } from './icon.mjs';
import { copyIfc, copyReasoner } from './ort-files.mjs';
import { copyWhiqAgent } from './whiq-agent-files.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(process.execPath, [join(root, 'scripts/build.mjs')], { stdio: 'inherit' });

const out = join(root, 'release', 'ScheduleCraft');
// a fresh program folder, but its Data folder (the user's projects, settings and the agent's files, main/dataPaths.ts) stays
if (existsSync(out)) for (const f of readdirSync(out)) if (f !== 'Data') rmSync(join(out, f), { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'node_modules/electron/dist'), out, { recursive: true });
renameSync(join(out, 'electron.exe'), join(out, 'ScheduleCraft.exe'));
rmSync(join(out, 'resources', 'default_app.asar'), { force: true });

const app = join(out, 'resources', 'app');
mkdirSync(app, { recursive: true });
// (dist/ifc stays behind: copyIfc puts the IFC engine at app/ifc, once)
cpSync(join(root, 'dist'), join(app, 'dist'), { recursive: true, filter: (p) => !p.endsWith('.map') && !p.startsWith(join(root, 'dist', 'ifc')) });
await copyReasoner(root, app); // the schedule reasoner and its WebAssembly runtime (the main process runs it)
copyIfc(root, app); // 4D: the IFC engine (the main process reads models)
// the embedded platform agent (the AI panel): its servers, the packages they load, its engines, the platform's sandbox
// service (resources/whiq-agent); Pyodide, the code sandbox when WSL has none (resources/pyodide)
const agent = copyWhiqAgent(join(root, 'vendor', 'whiq-agent'), join(out, 'resources', 'whiq-agent'));
console.log(`platform agent: ${agent.packages} packages, ${agent.mb} MB`);
// the agent's Chromium (its browser, 4D frames and video, HTML to PDF): Chrome for Testing, the build the agent's puppeteer is
// pinned to, by the platform's own installer (scripts/install-chromium.mjs, as its Windows release ships one, item 26.2.3)
execFileSync(process.execPath, [join(root, 'vendor', 'whiq-agent', 'scripts', 'install-chromium.mjs'), join(out, 'resources', 'chromium')], { stdio: 'inherit' });
{ // the app finds chrome.exe in it as main/whiq-host.ts bundledChrome does (a walk of four levels)
  const has = (d, n) => readdirSync(d, { withFileTypes: true }).some((e) => (e.isFile() && e.name === 'chrome.exe') || (e.isDirectory() && n < 4 && has(join(d, e.name), n + 1)));
  if (!has(join(out, 'resources', 'chromium'), 0)) throw new Error('Chrome for Testing did not install into resources/chromium');
}
if (!existsSync(join(root, 'vendor', 'pyodide'))) throw new Error('vendor/pyodide is missing: node scripts/fetch-pyodide.mjs');
cpSync(join(root, 'vendor', 'pyodide'), join(out, 'resources', 'pyodide'), { recursive: true });
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
// same name as the development build, so both use the same saved database
writeFileSync(join(app, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, description: pkg.description, main: 'dist/main.cjs' }, null, 2));
writeFileSync(join(out, 'ScheduleCraft.ico'), iconIco());

// a shortcut with the icon, next to the exe (copy it to the Desktop or Start menu if wanted)
const lnk = join(root, 'release', 'ScheduleCraft.lnk');
const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}');$s.TargetPath='${join(out, 'ScheduleCraft.exe').replace(/'/g, "''")}';$s.WorkingDirectory='${out.replace(/'/g, "''")}';$s.IconLocation='${join(out, 'ScheduleCraft.ico').replace(/'/g, "''")},0';$s.Description='ScheduleCraft';$s.Save()`;
if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
console.log(`packaged: ${out}${existsSync(lnk) ? `\nshortcut: ${lnk}` : ''}`);
