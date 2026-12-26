import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, parse, win32 } from 'node:path';
import { test } from 'node:test';
import { isForbiddenPath, isUncOrDevicePath, sanitizeWorkspacePath } from './workspace-path.ts';

function makeTempDir(t: { after: (fn: () => void) => void }, prefix = 'land-ws-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function tryCreateSymlink(target: string, linkPath: string, type: 'file' | 'dir' = 'file'): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'EINVAL') {
      return false;
    }
    throw err;
  }
}

test('sanitizeWorkspacePath accepts valid paths inside workspace', (t) => {
  const root = makeTempDir(t);
  const nested = join(root, 'src', 'index.ts');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(nested, 'export const ok = true;\n');

  assert.equal(sanitizeWorkspacePath(root, root), root);
  assert.equal(sanitizeWorkspacePath(nested, root), nested);
});

test('sanitizeWorkspacePath rejects empty, non-absolute, and null-byte paths', (t) => {
  const root = makeTempDir(t);

  assert.throws(() => sanitizeWorkspacePath('', root), /абсолютн/);
  assert.throws(() => sanitizeWorkspacePath(root, ''), /абсолютн/);
  assert.throws(() => sanitizeWorkspacePath('relative/file.txt', root), /абсолютн/);
  assert.throws(() => sanitizeWorkspacePath(root, 'relative/root'), /абсолютн/);
  assert.throws(() => sanitizeWorkspacePath(`${root}\0evil`, root), /недопустим/);
  assert.throws(() => sanitizeWorkspacePath(root, `${root}\0evil`), /недопустим/);
});

test('sanitizeWorkspacePath rejects relative traversal outside workspace', (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'workspace');
  const outside = join(base, 'secret');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });

  assert.throws(() => sanitizeWorkspacePath('../secret', root), /абсолютн/);
  assert.throws(() => sanitizeWorkspacePath('../../etc/passwd', root), /абсолютн/);
  assert.throws(() => sanitizeWorkspacePath(join(root, '..', 'secret'), root), /выходит/);
  assert.throws(() => sanitizeWorkspacePath(join(root, '..', '..', 'etc', 'passwd'), root), /выходит/);
  assert.throws(() => sanitizeWorkspacePath(outside, root), /выходит/);
});

test('sanitizeWorkspacePath rejects UNC and Windows device paths', (t) => {
  const root = makeTempDir(t);
  const badPaths = [
    '\\\\server\\share\\file',
    '\\\\?\\C:\\Windows\\System32',
    '\\\\.\\pipe\\test',
    '//?/C:/work/file',
    '//./pipe/test',
    '\\??\\C:\\work\\file',
  ];

  for (const bad of badPaths) {
    assert.throws(() => sanitizeWorkspacePath(bad, root), /Сетевые|устройств|абсолютн/);
    assert.throws(() => sanitizeWorkspacePath(root, bad), /Сетевые|устройств|абсолютн/);
  }
});

test('sanitizeWorkspacePath rejects cross-drive paths on Windows', { skip: process.platform !== 'win32' }, (t) => {
  const root = makeTempDir(t);
  const rootDrive = win32.parse(root).root.toUpperCase();
  const otherDrive = rootDrive.startsWith('D:') ? 'C:\\evil' : 'D:\\evil';

  assert.throws(() => sanitizeWorkspacePath(otherDrive, root), /выходит/);
  assert.throws(() => sanitizeWorkspacePath('D:\\evil', 'C:\\work'), /выходит/);
});

test('sanitizeWorkspacePath rejects drive root as target', (t) => {
  const root = makeTempDir(t);
  const driveRoot = parse(root).root;

  assert.throws(() => sanitizeWorkspacePath(driveRoot, root), /Корень диска/);
});

test('sanitizeWorkspacePath resolves non-existent nested targets via nearest existing ancestor', (t) => {
  const root = makeTempDir(t);
  const existing = join(root, 'packages');
  mkdirSync(existing, { recursive: true });
  const futureTarget = join(existing, 'new-pkg', 'src', 'deep', 'file.ts');

  assert.equal(sanitizeWorkspacePath(futureTarget, root), futureTarget);

  const traversalFuture = join(existing, '..', '..', 'nope', 'secret.txt');
  assert.throws(() => sanitizeWorkspacePath(traversalFuture, root), /выходит/);
});

test('sanitizeWorkspacePath rejects dangling symlinks and escaping symlinks', (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'workspace');
  const outside = join(base, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });

  const danglingLink = join(root, 'dangling-link');
  const created = tryCreateSymlink(join(root, 'does-not-exist'), danglingLink, 'file');
  if (!created) {
    t.skip('OS denied symlink creation');
    return;
  }

  assert.throws(() => sanitizeWorkspacePath(danglingLink, root), /Символическая ссылка/);
  assert.throws(() => sanitizeWorkspacePath(join(danglingLink, 'nested.txt'), root), /Символическая ссылка/);

  const outsideFile = join(outside, 'secret.txt');
  writeFileSync(outsideFile, 'secret');
  const escapeLink = join(root, 'escape-link');
  if (tryCreateSymlink(outsideFile, escapeLink, 'file')) {
    assert.throws(() => sanitizeWorkspacePath(escapeLink, root), /выходит/);
  }
});

test('sanitizeWorkspacePath rejects ENOTDIR when a file is treated as a parent directory', { skip: process.platform === 'win32' }, (t) => {
  const root = makeTempDir(t);
  const regularFile = join(root, 'file.txt');
  writeFileSync(regularFile, 'hello');

  assert.throws(() => sanitizeWorkspacePath(join(regularFile, 'child.txt'), root), /не является каталогом/);
});

test('sanitizeWorkspacePath case sensitivity matches process.platform', (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'CamelCaseWorkspace');
  const altCaseRoot = join(base, 'camelcaseworkspace');
  mkdirSync(root, { recursive: true });
  const target = join(altCaseRoot, 'nested', 'file.txt');

  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  if (caseInsensitive) {
    const result = sanitizeWorkspacePath(target, root);
    assert.equal(result.toLowerCase(), target.toLowerCase());
  } else {
    assert.throws(() => sanitizeWorkspacePath(target, root), /выходит/);
  }
});

test('isForbiddenPath rejects credentials, system directories, invalid inputs, and allows benign workspace', (t) => {
  const workspace = makeTempDir(t);
  const home = homedir();

  assert.equal(isForbiddenPath(workspace), false);
  assert.equal(isForbiddenPath(join(workspace, 'src', 'app.ts')), false);

  assert.equal(isForbiddenPath(''), true);
  assert.equal(isForbiddenPath('relative/path'), true);
  assert.equal(isForbiddenPath(`${workspace}\0`), true);
  assert.equal(isForbiddenPath('\\\\server\\share\\file'), true);
  assert.equal(isForbiddenPath('\\\\?\\C:\\Windows\\System32'), true);
  assert.equal(isForbiddenPath('\\\\.\\pipe\\test'), true);
  assert.equal(isForbiddenPath(parse(workspace).root), true);

  for (const seg of ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.npmrc', '.land']) {
    assert.equal(isForbiddenPath(join(home, seg)), true, `expected ${seg} to be forbidden`);
    assert.equal(isForbiddenPath(join(home, seg, 'nested')), true, `expected ${seg}/nested to be forbidden`);
  }
  assert.equal(isForbiddenPath(join(home, 'Library', 'Keychains')), true);

  if (process.platform === 'win32') {
    assert.equal(isForbiddenPath('C:\\Windows'), true);
    assert.equal(isForbiddenPath('C:\\Windows\\System32'), true);
    assert.equal(isForbiddenPath('C:\\Program Files'), true);
    assert.equal(isForbiddenPath('C:\\ProgramData'), true);
  } else {
    assert.equal(isForbiddenPath('/etc'), true);
    assert.equal(isForbiddenPath('/etc/passwd'), true);
    assert.equal(isForbiddenPath('/usr/bin'), true);
    assert.equal(isForbiddenPath('/proc/self/environ'), true);
    assert.equal(isForbiddenPath('/'), true);
  }

  assert.equal(isForbiddenPath(join(workspace, '.env')), true);
});

test('isForbiddenPath rejects direct .env targets while allowing workspace dirs and benign templates', (t) => {
  const workspace = makeTempDir(t);
  writeFileSync(join(workspace, '.env'), 'SECRET=1\n');

  // Containing workspace directory stays allowed even when a .env file exists inside it.
  assert.equal(isForbiddenPath(workspace), false);
  assert.equal(isForbiddenPath(join(workspace, 'src', 'app.ts')), false);

  // Direct .env and .env.* secret files (and nested paths under them) are rejected case-insensitively.
  for (const name of ['.env', '.ENV', '.env.local', '.env.production', '.env.development.local']) {
    assert.equal(isForbiddenPath(join(workspace, name)), true, `expected ${name} to be forbidden`);
    assert.equal(isForbiddenPath(join(workspace, name, 'nested')), true, `expected ${name}/nested to be forbidden`);
  }

  // Explicitly allowed template files and non-.env.* names stay allowed.
  for (const name of ['.env.example', '.env.EXAMPLE', '.env.sample', '.env.template', '.env.dist', '.env-template', '.environment']) {
    assert.equal(isForbiddenPath(join(workspace, name)), false, `expected ${name} to be allowed`);
  }

  // Symlink resolving to .env must also be rejected when symlinks are permitted by the OS.
  const linkPath = join(workspace, 'env-link');
  if (tryCreateSymlink(join(workspace, '.env'), linkPath, 'file')) {
    assert.equal(isForbiddenPath(linkPath), true);
  }
});

test('sanitizeWorkspacePath rejects .env secret targets and symlinks to them while allowing templates', (t) => {
  const workspace = makeTempDir(t);
  const envFile = join(workspace, '.env');
  writeFileSync(envFile, 'PLACEHOLDER=1\n');

  for (const name of ['.env', '.ENV', '.env.local', '.env.production', '.env.development.local']) {
    assert.throws(
      () => sanitizeWorkspacePath(join(workspace, name), workspace),
      /\.env/,
      `expected sanitizeWorkspacePath to reject ${name}`,
    );
    assert.throws(
      () => sanitizeWorkspacePath(join(workspace, name, 'nested', 'file.txt'), workspace),
      /\.env/,
      `expected sanitizeWorkspacePath to reject ${name}/nested/file.txt`,
    );
  }

  for (const name of ['.env.example', '.env.EXAMPLE', '.env.sample', '.env.template', '.env.dist', '.env-template', '.environment']) {
    const candidate = join(workspace, name);
    assert.equal(sanitizeWorkspacePath(candidate, workspace), candidate);
  }

  const linkPath = join(workspace, 'env-alias');
  if (tryCreateSymlink(envFile, linkPath, 'file')) {
    assert.throws(() => sanitizeWorkspacePath(linkPath, workspace), /\.env/);
  }
});

test('sanitizeWorkspacePath rejects sibling prefix confusion and nested traversal', (t) => {
  const base = makeTempDir(t);
  const root = join(base, 'project');
  const sibling = join(base, 'project-evil');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(sibling, { recursive: true });

  assert.throws(() => sanitizeWorkspacePath(join(sibling, 'secret.txt'), root), /выходит/);
  assert.throws(() => sanitizeWorkspacePath(`${root}/src/../../project-evil/secret.txt`, root), /выходит/);
  assert.throws(() => sanitizeWorkspacePath(`${root}/src/../../../etc/passwd`, root), /выходит/);
});

test('isUncOrDevicePath flags UNC, device, and Win32 double-slash prefixes only', (t) => {
  const workspace = makeTempDir(t);
  const alwaysUncOrDevice = [
    '\\\\server\\share\\file',
    '\\\\?\\C:\\Windows\\System32',
    '\\\\?\\UNC\\server\\share\\file',
    '\\\\.\\pipe\\test',
    '//?/C:/work/file',
    '//./pipe/test',
    '\\??\\C:\\work\\file',
    '/??/C:/work/file',
  ];
  for (const candidate of alwaysUncOrDevice) {
    assert.equal(isUncOrDevicePath(candidate), true, `expected UNC/device match for ${candidate}`);
  }
  assert.equal(isUncOrDevicePath('//server/share/file'), process.platform === 'win32');
  assert.equal(isUncOrDevicePath(workspace), false);
});
