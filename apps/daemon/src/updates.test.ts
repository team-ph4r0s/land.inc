import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, utimesSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  compareVersions,
  newer,
  validVersion,
  validateReleaseUrl,
  pruneUpdateDirs,
  githubRepo,
  prepareRelease,
  findNpmCli,
  UpdatesService,
  run,
  type Runner,
} from './updates.ts';
import type { OfficeRelease } from '@land/protocol';

test('npm discovery supports direct node launches, stale hints, PATH installs and refuses shims', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-npm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const node = join(root, 'runtime', 'node.exe');
  const bundled = join(dirname(node), 'node_modules/npm/bin/npm-cli.js');
  const pathDir = join(root, 'npm global with spaces');
  const globalCli = join(pathDir, 'node_modules/npm/bin/npm-cli.js');
  const options = { node, path: '', appData: '' };
  mkdirSync(dirname(bundled), { recursive: true }); writeFileSync(bundled, '// fixture');
  assert.equal(findNpmCli('', options), bundled);
  assert.equal(findNpmCli(join(root, 'stale', 'npm-cli.js'), options), bundled);
  const hint = join(root, 'chosen', 'npm-cli.js');
  mkdirSync(dirname(hint)); writeFileSync(hint, '// selected npm');
  assert.equal(findNpmCli(hint, options), hint);
  rmSync(bundled);
  mkdirSync(dirname(globalCli), { recursive: true }); writeFileSync(globalCli, '// global npm');
  assert.equal(findNpmCli('', { ...options, path: [join(root, 'missing'), `"${pathDir}"`].join(delimiter) }), globalCli);
  const shim = join(pathDir, 'npm.cmd'); writeFileSync(shim, '@echo off');
  assert.throws(() => findNpmCli(shim, options), /Не найден npm CLI/);
  mkdirSync(bundled); // a directory named npm-cli.js is not a CLI
  assert.throws(() => findNpmCli(bundled, options), /Не найден npm CLI/);
  const roaming = join(root, 'roaming', 'npm/node_modules/npm/bin/npm-cli.js');
  mkdirSync(dirname(roaming), { recursive: true }); writeFileSync(roaming, '// user npm');
  assert.equal(findNpmCli('', { ...options, appData: join(root, 'roaming') }), roaming);
});

test('npm discovered without npm_execpath actually runs under the current Node runtime', () => {
  const cli = findNpmCli('');
  assert.match(execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true }).trim(), /^\d+\.\d+\.\d+$/);
});

test('release versions compare numerically and remotes cannot contain credential URLs or arbitrary hosts', () => {
  assert.equal(newer('1.10', '1.9'), true);
  assert.equal(newer('2.0', '1.999'), true);
  assert.equal(newer('1.0', '1.0'), false);
  for (const v of ['1', '1.00', '01.0', '../1.0']) assert.equal(validVersion(v), false);
  for (const v of ['1.0', '1.0.0', '2.0.0-rc.1']) assert.equal(validVersion(v), true);
  assert.equal(compareVersions('1.5', '1.5.0'), 0);
  assert.equal(compareVersions('2.0.0', '1.5'), 1);
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('2.0.0-rc.1', '2.0.0'), -1);
  assert.equal(newer('2.0.0', '1.5'), true);
  assert.equal(newer('1.10.0', '1.9.0'), true);
  assert.equal(newer('2.0.0-rc.1', '2.0.0'), false);
  assert.equal(validateReleaseUrl('https://github.com/example/office/releases/tag/v2.0.0'), 'https://github.com/example/office/releases/tag/v2.0.0');
  assert.equal(validateReleaseUrl('https://api.github.com/repos/example/office/releases/latest'), 'https://api.github.com/repos/example/office/releases/latest');
  for (const url of [
    'http://github.com/example/office/releases/tag/v2.0.0',
    'https://token@github.com/example/office/releases/tag/v2.0.0',
    'https://user:pass@github.com/example/office/releases/tag/v2.0.0',
    'https://evil.example/example/office/releases/tag/v2.0.0',
    'https://github.com:8443/example/office/releases/tag/v2.0.0',
  ]) assert.throws(() => validateReleaseUrl(url));
  assert.equal(githubRepo('https://github.com/example/office.git'), 'example/office');
  assert.equal(githubRepo('git@github.com:example/office.git'), 'example/office');
  for (const url of ['https://token@github.com/example/office', 'https://evil.example/example/office', 'file:///tmp/repo']) assert.throws(() => githubRepo(url));
});

test('update preflight rejects dirty copies, active work and stale release selections', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-version-'));
  writeFileSync(join(root, 'VERSION'), '1.0');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let idle = true;
  const service = new UpdatesService(() => {}, () => idle, { fake: true, root });
  await service.check();
  const release = service.state.available!;
  idle = false;
  await assert.rejects(service.install(release.version, release.sha), /завершения/);
  idle = true;
  await assert.rejects(service.install('1.2', release.sha), /изменился/);
  await service.install(release.version, release.sha);
  assert.equal(service.state.phase, 'done');
  assert.equal(service.state.current, '1.0'); // fake mode never installs code
  const runner: Runner = async (_command, args) => args[0] === 'status' ? ' M user-file' : '';
  const real = new UpdatesService(() => {}, () => true, { managed: true, runner, root });
  real.state.available = release;
  await assert.rejects(real.install(release.version, release.sha), /локальные изменения/);
});

test('release check dereferences annotated tags and ignores stale versions', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-version-'));
  writeFileSync(join(root, 'VERSION'), '1.0');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runner: Runner = async (_command, args) => {
    if (args[0] === 'remote') return 'https://github.com/example/office.git';
    if (args[0] === 'api') return JSON.stringify({ tag_name: 'v1.10', body: 'Notes' });
    return `${'b'.repeat(40)}\trefs/tags/v1.10\n${'c'.repeat(40)}\trefs/tags/v1.10^{}`;
  };
  const service = new UpdatesService(() => {}, () => true, { runner, root });
  await service.check();
  assert.equal(service.state.available?.sha, 'c'.repeat(40));
  assert.equal(service.state.available?.version, '1.10');
});

test('staging a release uses an independent Git checkout and refuses a changed tag before npm', { timeout: 45_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'land-update-'));
  const origin = join(dir, 'origin'), source = join(dir, 'source'), base = join(dir, 'updates');
  mkdirSync(origin); mkdirSync(base);
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  try {
    git(origin, ['init']);
    const pkg = { name: 'update-fixture', version: '1.0.0', private: true, scripts: { typecheck: 'node -e ""', test: 'node -e ""', build: 'node -e ""' } };
    writeFileSync(join(origin, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(origin, 'package-lock.json'), JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { '': { name: pkg.name, version: pkg.version } } }));
    writeFileSync(join(origin, 'VERSION'), '1.0\n');
    git(origin, ['add', '.']); git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'first']);
    writeFileSync(join(origin, 'VERSION'), '1.1\n');
    git(origin, ['add', '.']); git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'second']);
    git(origin, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'tag', '-a', 'v1.1', '-m', '1.1']);
    const sha = git(origin, ['rev-parse', 'HEAD']);
    git(dir, ['clone', origin, source]);
    git(source, ['checkout', '--detach', 'HEAD~1']);
    const release: OfficeRelease = { version: '1.1', tag: 'v1.1', sha, url: '', notes: '' };
    let npmCalls = 0;
    const npmCli = findNpmCli('');
    const runner: Runner = async (command, args, cwd) => {
      if (command === 'git' && args[0] === 'remote' && args[1] === 'get-url') return 'https://github.com/example/office.git';
      if (command === 'git' && args[0] === 'fetch') return run(command, args.map((a) => a === 'origin' ? origin : a), cwd);
      if (command === process.execPath) { assert.equal(args[0], npmCli); npmCalls++; return ''; } // no network or dependency scripts in this fixture
      return run(command, args, cwd);
    };
    await assert.rejects(prepareRelease(source, base, { ...release, sha: 'a'.repeat(40) }, '', () => {}, runner), /Тег релиза изменился/);
    assert.equal(npmCalls, 0);
    const target = await prepareRelease(source, base, release, '', () => {}, runner);
    assert.equal(readFileSync(join(target, 'VERSION'), 'utf8').trim(), '1.1');
    assert.equal(readFileSync(join(source, 'VERSION'), 'utf8').trim(), '1.0');
    assert.equal(npmCalls, 4);
    assert.equal(existsSync(join(base, 'active.json')), false); // preparation alone cannot activate a release
    writeFileSync(join(source, 'user.txt'), 'keep me');
    await assert.rejects(prepareRelease(source, base, release, process.execPath, () => {}, runner), /локальные изменения/);
    assert.equal(readFileSync(join(source, 'user.txt'), 'utf8'), 'keep me');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pruneUpdateDirs retains recent and protected directories while removing stale ones', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'land-prune-'));
  const outside = mkdtempSync(join(tmpdir(), 'land-prune-outside-'));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const makeDir = (parent: string, name: string, ageSeconds: number) => {
    const dir = join(parent, name);
    mkdirSync(dir, { recursive: true });
    const time = new Date(Date.now() - ageSeconds * 1000);
    utimesSync(dir, time, time);
    return dir;
  };
  const versionsDir = join(base, 'versions');
  const backupsDir = join(base, 'backups');
  const vNewest = makeDir(versionsDir, '2.0.0-new', 10);
  const vSecond = makeDir(versionsDir, '1.9.0-mid', 20);
  const vActive = makeDir(versionsDir, '1.5.0-active', 50);
  const vPrevious = makeDir(versionsDir, '1.4.0-prev', 60);
  const vStale = makeDir(versionsDir, '1.0.0-stale', 70);
  const bNewest = makeDir(backupsDir, 'backup-new', 10);
  const bProtected = makeDir(backupsDir, 'backup-keep', 50);
  const bStale = makeDir(backupsDir, 'backup-stale', 70);
  const vStaleReal = realpathSync(vStale);
  const bStaleReal = realpathSync(bStale);
  writeFileSync(join(base, 'active.json'), JSON.stringify({ active: vActive, previous: vPrevious }));
  const removed = pruneUpdateDirs(base, { keepVersions: 2, keepBackups: 1, protect: [bProtected, outside] });
  assert.deepEqual(new Set(removed), new Set([vStaleReal, bStaleReal]));
  for (const kept of [vNewest, vSecond, vActive, vPrevious, bNewest, bProtected, outside]) {
    assert.equal(existsSync(kept), true);
  }
  assert.equal(existsSync(vStale), false);
  assert.equal(existsSync(bStale), false);
});

test('UpdatesService watchdog fails stuck updates after watchdogMs', { timeout: 1_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-watchdog-'));
  writeFileSync(join(root, 'VERSION'), '1.0');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const phases: string[] = [];
  let resolveFailed!: () => void;
  const failed = new Promise<void>((resolve) => { resolveFailed = resolve; });
  const service = new UpdatesService(
    (state) => {
      phases.push(state.phase);
      if (state.phase === 'failed') resolveFailed();
    },
    () => true,
    { managed: true, root, watchdogMs: 25 },
  );
  t.after(() => service.dispose());
  service.set({ phase: 'preparing', message: 'Подготовка' });
  await failed;
  assert.equal(service.state.phase, 'failed');
  assert.match(service.state.message, /не ответило/);
  assert.deepEqual(phases, ['preparing', 'failed']);
});
