import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
const scripts = pkg.scripts || {};

function expandScript(name: string, depth = 0): string[] {
  if (depth > 6) throw new Error(`script expansion is too deep: ${name}`);
  const body = scripts[name];
  if (typeof body !== 'string' || !body.trim()) throw new Error(`missing package script: ${name}`);
  const tokens = body.split('&&').map((part) => part.trim()).filter(Boolean);
  const expanded: string[] = [];
  for (const token of tokens) {
    const nested = /^pnpm run ([A-Za-z0-9:._-]+)$/.exec(token);
    if (nested) expanded.push(...expandScript(nested[1], depth + 1));
    else expanded.push(token);
  }
  return expanded;
}

const gateCommands = ['check-auth-status.ts', 'check-clerk-resolver-parity.mjs'];
const releaseBuildText = scripts['build:astro'] || '';
for (const gate of ['auth:status:check', 'resolver:parity:check']) {
  assert(releaseBuildText.includes(gate), `release build:astro must keep ${gate}`);
}
assert(scripts['build:astro:site'], 'deploy build script build:astro:site must exist');
const deployBuild = expandScript('build:astro:site');
const deployBuildText = scripts['build:astro:site'] || '';
for (const gate of gateCommands) {
  assert(!deployBuild.some((command) => command.includes(gate)), `deploy build must not run ${gate}`);
  assert(!deployBuildText.includes(gate.replace('.ts', '').replace('.mjs', '')), `deploy build text must not reference ${gate}`);
}
for (const required of ['tsx scripts/build-d1-franchise-pages.ts', 'astro build', 'node scripts/copy-legacy-static.mjs', 'node scripts/build-sitemap.mjs']) {
  assert(deployBuild.some((command) => command.includes(required)), `deploy build must include ${required}`);
}

const workflow = readFileSync(path.join(root, '.github', 'workflows', 'd1-static-publish.yaml'), 'utf8');
assert(/run:\s*pnpm run build:astro:site\b/.test(workflow), 'direct-deploy workflow must call build:astro:site');
assert(!/run:\s*pnpm run build:astro\s*$/m.test(workflow), 'direct-deploy workflow must not call release build:astro');

// Prove the two release gates do fail without their optional fixtures/runtime, and that the deploy build avoids them.
const parity = spawnSync(process.execPath, ['scripts/check-clerk-resolver-parity.mjs'], {
  cwd: root,
  encoding: 'utf8',
  env: { PATH: process.env.PATH || '' },
});
// A machine that has the sibling checkout runs the real comparison (0); one without it must report UNVERIFIED (2).
const hasSibling = existsSync(path.join(root, '..', 'Franchisor.id'));
assert.equal(parity.status, hasSibling ? 0 : 2, 'resolver parity check must compare with a sibling checkout and fail loudly without one');
const sqliteBlocked = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/check-auth-status.ts'], {
  cwd: root,
  encoding: 'utf8',
  env: { PATH: process.env.PATH || '', NODE_OPTIONS: '--no-experimental-sqlite' },
});
assert.notEqual(sqliteBlocked.status, 0, 'auth status check must fail loudly without node:sqlite');
assert.match(sqliteBlocked.stderr + sqliteBlocked.stdout, /UNVERIFIED auth status check/);

console.log('deploy build path check passed: build:astro:site runs without release gates on Node 20-compatible steps');
