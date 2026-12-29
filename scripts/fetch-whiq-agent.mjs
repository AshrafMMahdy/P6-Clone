// Fetches the platform's agent into vendor/whiq-agent/, read-only, from a local clone of the platform repo (WHIQ_REPO,
// default ../White-Hat-IQ-2 beside this repo): the latest commit of the platform's published branch (whiq-agent.lock.json
// names the repo, the branch and the paths), so the agent follows the platform with nothing to repin (item 26.2, owner
// 2026-11-28). The agent is the platform's as it is (item 26.2.2: it follows the platform, the platform carries nothing for
// this app), with the settings any local install gives it (WHIQ_LOCAL_MODE, ...): nothing is patched. Only the platform's objects and its remote-tracking
// branch change in that repo (a git fetch), never its working tree or its branches. Then the agent's workspaces are cut down
// to the agent's own (the platform's other apps are not fetched) and an API-only page stands in for the platform's front end,
// which the agent server insists on (ScheduleCraft's AI panel is the front end here). The commit taken is written to
// vendor/whiq-agent/.whiq-agent-commit and printed.
//   node scripts/fetch-whiq-agent.mjs [--commit <sha>] [--install] [--build] [--engines]
//   --commit: that commit of the platform instead of the branch's latest (to rebuild an earlier app exactly)
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(readFileSync(join(root, 'whiq-agent.lock.json'), 'utf8'));
const repo = resolve(process.env.WHIQ_REPO ?? join(root, '..', 'White-Hat-IQ-2'));
const out = join(root, 'vendor', 'whiq-agent');
const argv = process.argv.slice(2);
const args = new Set(argv);
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

if (!existsSync(join(repo, '.git'))) throw new Error(`No platform repo at ${repo}; set WHIQ_REPO to a clone of ${lock.repo}.`);
const named = argv.includes('--commit') ? argv[argv.indexOf('--commit') + 1] : '';
if (argv.includes('--commit') && !/^[0-9a-f]{7,40}$/i.test(named ?? '')) throw new Error('--commit takes a commit of the platform (its hash).');
let commit;
if (named) {
  try { commit = git('rev-parse', '--verify', `${named}^{commit}`); } catch {
    throw new Error(`The platform repo at ${repo} does not have ${named}. Run: git -C "${repo}" fetch origin ${lock.branch}`);
  }
} else {
  try { git('fetch', '-q', 'origin', lock.branch); } catch (e) {
    throw new Error(`Could not fetch ${lock.branch} from the platform's origin (${String(e.stderr || e.message).trim()}). Online, run this again; or name a commit the repo already has with --commit <sha>.`);
  }
  commit = git('rev-parse', 'FETCH_HEAD^{commit}');
}
/** Empty the fetched tree's `tops` (top-level names), keeping every node_modules folder inside them (installed, not fetched). */
function clearExcept(dir, tops) {
  if (!existsSync(dir)) return mkdirSync(dir, { recursive: true });
  const clear = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, e.name);
      if (e.name === 'node_modules') continue;
      if (e.isDirectory() && !e.isSymbolicLink()) clear(q); else rmSync(q, { force: true });
    }
  };
  for (const t of tops) { const p = join(dir, t); if (!existsSync(p)) continue; if (statSync(p).isDirectory()) clear(p); else rmSync(p, { force: true }); }
}
const stamp = join(out, '.whiq-agent-commit');
if (existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === commit && !args.has('--force')) {
  console.log(`vendor/whiq-agent is already at the platform's ${commit.slice(0, 8)}`);
} else {
  // the platform's files go; what was installed or built beside them stays (node_modules, engines)
  clearExcept(out, new Set(lock.paths.map((p) => p.split('/')[0])));
  // git archive | tar: the tree exactly as committed, no working copy of the platform involved, and with its own line
  // endings whatever this machine's core.autocrlf
  const tar = spawnSync('git', ['-c', 'core.autocrlf=false', '-C', repo, 'archive', '--format=tar', commit, ...lock.paths], { maxBuffer: 1 << 30 });
  if (tar.status !== 0) throw new Error(`git archive failed: ${tar.stderr}`);
  const x = spawnSync('tar', ['-x', '-f', '-'], { cwd: out, input: tar.stdout, maxBuffer: 1 << 30 }); // (in the folder: GNU tar reads "C:" in a path as a remote host)
  if (x.status !== 0) throw new Error(`tar failed: ${x.stderr}`);
  // the platform's root lists every app as a workspace; only the agent's are here
  const pkgPath = join(out, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.workspaces = lock.workspaces;
  pkg.scripts = {};
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  const dist = join(out, '03 Shared Platform Agents', 'app', 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>White Hat IQ agent</title><p>API only: ScheduleCraft AI panel is the front end.</p>\n');
  writeFileSync(stamp, commit + '\n');
  console.log(`fetched the platform's ${commit.slice(0, 8)} (${lock.branch}, ${lock.paths.length} paths) into vendor/whiq-agent`);
}
const run = (cmd, a, cwd, env = {}) => {
  console.log(`> ${cmd} ${a.join(' ')}`);
  const r = spawnSync(cmd, a, { cwd, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status})`);
};
if (args.has('--install')) run('npm', ['install', '--no-audit', '--no-fund'], out);
if (args.has('--build')) run('node', ['scripts/build-servers.mjs'], out, { ONLY: '03 Shared Platform Agents' });
// --engines: the platform's own engines at its pins (downloaded, sha256-checked and smoke-tested by its script), except
// The ScheduleCraft engine, which is this repo's own build (dist-cli: node scripts/build-cli.mjs), the same code as the app
if (args.has('--engines')) {
  const lockFile = JSON.parse(readFileSync(join(out, 'engines.lock'), 'utf8'));
  for (const name of Object.keys(lockFile.engines ?? {})) if (name !== 'schedulecraft') run('node', ['scripts/engines-fetch.mjs', '--only', name], out);
  const cli = join(root, 'dist-cli');
  if (!existsSync(join(cli, 'schedulecraft-mcp.cjs'))) throw new Error('No dist-cli/schedulecraft-mcp.cjs: run node scripts/build-cli.mjs first.');
  const to = join(out, 'engines', 'schedulecraft');
  rmSync(to, { recursive: true, force: true });
  cpSync(cli, to, { recursive: true });
  console.log(`schedulecraft engine: this repo's dist-cli copied to ${to}`);
}
