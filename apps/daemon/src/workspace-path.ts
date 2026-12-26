import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

const ALLOWED_ENV_TEMPLATE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const HOME_FORBIDDEN_SEGMENTS: ReadonlyArray<ReadonlyArray<string>> = [
  ['.ssh'],
  ['.aws'],
  ['.gnupg'],
  ['.kube'],
  ['.docker'],
  ['.npmrc'],
  ['Library', 'Keychains'],
  ['.land'],
];

const WINDOWS_STATIC_FORBIDDEN = [
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
] as const;

const WINDOWS_ENV_FORBIDDEN = [
  'SystemRoot',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
] as const;

// Exact-only entries keep macOS temp paths (/var/folders, /private/var/folders, /private/tmp) usable.
const POSIX_EXACT_FORBIDDEN = ['/', '/var', '/private/var'] as const;

const POSIX_PREFIX_FORBIDDEN = [
  '/etc',
  '/private/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/var/log',
  '/var/db',
  '/var/root',
  '/private/var/db',
  '/private/var/root',
  '/private/var/log',
  '/System',
  '/Library',
  '/dev',
  '/sys',
  '/proc',
  '/boot',
  '/root',
] as const;

interface ForbiddenRules {
  readonly exact: ReadonlySet<string>;
  readonly prefixes: readonly string[];
}

/**
 * Checks whether an absolute path targets a drive root, UNC/device path,
 * OS system folder, or user credentials directory on the current platform.
 */
export function isForbiddenPath(targetPath: string): boolean {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0')) return true;
  if (isUncOrDevicePath(targetPath)) return true;
  if (!isAbsolute(targetPath)) return true;
  const resolved = resolve(targetPath);
  if (isUncOrDevicePath(resolved) || isDriveRoot(resolved)) return true;
  if (hasForbiddenEnvSegment(resolved)) return true;
  const rules = getForbiddenRules();
  if (matchesForbiddenRules(resolved, rules)) return true;
  try {
    const canonical = canonicalizePath(resolved);
    if (isUncOrDevicePath(canonical) || isDriveRoot(canonical)) return true;
    if (hasForbiddenEnvSegment(canonical)) return true;
    return matchesForbiddenRules(canonical, rules);
  } catch {
    return true;
  }
}

/**
 * Validates that a workspace or artifact path is absolute, stays inside allowedRoot
 * after resolving symlinks on its nearest existing ancestor, and avoids drive roots,
 * UNC/device prefixes, system folders, and credentials directories.
 */
export function sanitizeWorkspacePath(targetPath: string, allowedRoot: string): string {
  if (typeof targetPath !== 'string' || typeof allowedRoot !== 'string' || !targetPath || !allowedRoot) {
    throw new Error('Путь должен быть абсолютным');
  }
  if (targetPath.includes('\0') || allowedRoot.includes('\0')) {
    throw new Error('Путь содержит недопустимые символы');
  }
  if (isUncOrDevicePath(targetPath) || isUncOrDevicePath(allowedRoot)) {
    throw new Error('Сетевые и системные пути устройств запрещены');
  }
  if (!isAbsolute(targetPath) || !isAbsolute(allowedRoot)) {
    throw new Error('Путь должен быть абсолютным');
  }

  const resolvedTarget = resolve(targetPath);
  const resolvedRoot = resolve(allowedRoot);
  if (isUncOrDevicePath(resolvedTarget) || isUncOrDevicePath(resolvedRoot)) {
    throw new Error('Сетевые и системные пути устройств запрещены');
  }
  if (isDriveRoot(resolvedTarget)) {
    throw new Error('Корень диска запрещён');
  }
  if (hasForbiddenEnvSegment(resolvedTarget)) {
    throw new Error('Доступ к файлам .env запрещён');
  }

  const canonRoot = canonicalizePath(resolvedRoot);
  const canonTarget = canonicalizePath(resolvedTarget);
  if (isUncOrDevicePath(canonTarget) || isUncOrDevicePath(canonRoot)) {
    throw new Error('Сетевые и системные пути устройств запрещены');
  }
  if (isDriveRoot(canonTarget)) {
    throw new Error('Корень диска запрещён');
  }
  if (hasForbiddenEnvSegment(resolvedTarget) || hasForbiddenEnvSegment(canonTarget)) {
    throw new Error('Доступ к файлам .env запрещён');
  }

  const relCanon = relative(foldPath(canonRoot), foldPath(canonTarget));
  if (relCanon === '..' || relCanon.startsWith(`..${sep}`) || isAbsolute(relCanon)) {
    throw new Error('Путь выходит за пределы рабочего каталога');
  }
  if (matchesForbiddenRules(canonTarget, getForbiddenRules())) {
    throw new Error('Системный каталог запрещён');
  }

  // Preserve OS-level prefixes above root (macOS /var, Windows 8.3 tmpdir) when no symlink inside root redirects.
  const relResolved = relative(foldPath(resolvedRoot), foldPath(resolvedTarget));
  return relResolved === relCanon ? resolvedTarget : canonTarget;
}

export function isUncOrDevicePath(value: string): boolean {
  if (/^\\\\/.test(value) || /^\/\/[?.]\//.test(value) || /^[\\/]\?\?[\\/]/.test(value)) return true;
  return process.platform === 'win32' && /^[\\/]{2}/.test(value);
}

function isEnvSecretSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (lower === '.env') return true;
  if (!lower.startsWith('.env.')) return false;
  return !ALLOWED_ENV_TEMPLATE_NAMES.has(lower);
}

function hasForbiddenEnvSegment(resolvedPath: string): boolean {
  const { root } = parse(resolvedPath);
  const tail = resolvedPath.slice(root.length);
  if (!tail) return false;
  return tail.split(sep).some((segment) => segment.length > 0 && isEnvSecretSegment(segment));
}

function isDriveRoot(resolvedPath: string): boolean {
  return parse(resolvedPath).root === resolvedPath;
}

function foldPath(value: string): string {
  return CASE_INSENSITIVE_FS ? value.toLowerCase() : value;
}

function stripTrailingSep(value: string): string {
  const { root } = parse(value);
  if (value === root) return value;
  let result = value;
  while (result.length > root.length && result.endsWith(sep)) {
    result = result.slice(0, -1);
  }
  return result;
}

function canonicalizePath(resolvedPath: string): string {
  const trailing: string[] = [];
  let current = resolvedPath;

  while (true) {
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      const code = getErrorCode(err);
      if (code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) return rebuildPath(current, trailing);
        trailing.push(basename(current));
        current = parent;
        continue;
      }
      if (code === 'ENOTDIR') {
        throw new Error('Некорректный путь: родительский элемент не является каталогом');
      }
      throw new Error('Не удалось проверить рабочий путь');
    }

    const real = resolveReal(current, stat.isSymbolicLink());
    return rebuildPath(real, trailing);
  }
}

function resolveReal(existingPath: string, isLink: boolean): string {
  try {
    return realpathSync.native(existingPath);
  } catch (err) {
    const code = getErrorCode(err);
    if (isLink || code === 'ELOOP' || code === 'ENOENT') {
      throw new Error('Символическая ссылка ведёт в недоступный или несуществующий путь');
    }
    throw new Error('Не удалось проверить рабочий путь');
  }
}

function rebuildPath(base: string, trailing: readonly string[]): string {
  return trailing.length > 0 ? join(base, ...[...trailing].reverse()) : base;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const { code } = err as { code?: unknown };
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function getForbiddenRules(): ForbiddenRules {
  const exact = new Set<string>();
  const prefixSet = new Set<string>();

  if (process.platform === 'win32') {
    for (const entry of WINDOWS_STATIC_FORBIDDEN) addNormalized(prefixSet, entry);
    for (const key of WINDOWS_ENV_FORBIDDEN) {
      const value = process.env[key];
      if (value && isAbsolute(value) && !isUncOrDevicePath(value)) {
        addNormalized(prefixSet, value);
      }
    }
  } else {
    for (const entry of POSIX_EXACT_FORBIDDEN) addNormalized(exact, entry);
    for (const entry of POSIX_PREFIX_FORBIDDEN) addNormalized(prefixSet, entry);
  }

  const homeRoots = getHomeRoots();
  for (const homeRoot of homeRoots) {
    for (const segments of HOME_FORBIDDEN_SEGMENTS) {
      addNormalized(prefixSet, join(homeRoot, ...segments));
    }
  }

  return { exact, prefixes: [...prefixSet] };
}

function getHomeRoots(): string[] {
  const resolvedHome = resolve(homedir());
  try {
    const canonHome = canonicalizePath(resolvedHome);
    return foldPath(canonHome) === foldPath(resolvedHome) ? [resolvedHome] : [resolvedHome, canonHome];
  } catch {
    return [resolvedHome];
  }
}

function addNormalized(target: Set<string>, rawPath: string): void {
  const normalized = foldPath(stripTrailingSep(resolve(rawPath)));
  target.add(normalized);
}

function matchesForbiddenRules(resolvedPath: string, rules: ForbiddenRules): boolean {
  const folded = foldPath(stripTrailingSep(resolvedPath));
  if (rules.exact.has(folded)) return true;
  return rules.prefixes.some((entry) => folded === entry || folded.startsWith(`${entry}${sep}`));
}
