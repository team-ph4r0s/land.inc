import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const MAX_VERSION_LENGTH = 64;
const VERSION_RE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(?:\.(0|[1-9]\d{0,3}))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/;

function parseVersion(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VERSION_LENGTH) return null;
  const match = VERSION_RE.exec(value);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  for (const part of prerelease) {
    if (/^\d+$/.test(part) && !NUMERIC_ID_RE.test(part)) return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    prerelease,
  };
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const left = a[i];
    const right = b[i];
    if (left === right) continue;
    const leftNum = NUMERIC_ID_RE.test(left);
    const rightNum = NUMERIC_ID_RE.test(right);
    if (leftNum && rightNum) return Number(left) < Number(right) ? -1 : 1;
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return left < right ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

function compareVersions(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

function toSemverString(parsed) {
  const suffix = parsed.prerelease.length > 0 ? `-${parsed.prerelease.join('.')}` : '';
  return `${parsed.major}.${parsed.minor}.${parsed.patch}${suffix}`;
}

function resolveVersionArg() {
  const envVersion = process.env.RELEASE_VERSION;
  if (envVersion !== undefined) {
    return envVersion.trim();
  }
  if (process.argv.length > 3) {
    throw new Error('Укажите ровно одну версию: node scripts/release-version.mjs <версия>');
  }
  return (process.argv[2] ?? '').trim();
}

function writeAtomic(filePath, content) {
  const tmpPath = join(dirname(filePath), `.${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

function readJsonObject(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Файл ${filePath} должен содержать JSON-объект`);
  }
  return { raw, parsed };
}

function buildUpdatedJson(parsed, npmVersion) {
  const hasRootPackage =
    parsed.packages &&
    typeof parsed.packages === 'object' &&
    !Array.isArray(parsed.packages) &&
    parsed.packages[''] &&
    typeof parsed.packages[''] === 'object';
  const next = hasRootPackage
    ? {
        ...parsed,
        version: npmVersion,
        packages: {
          ...parsed.packages,
          '': { ...parsed.packages[''], version: npmVersion },
        },
      }
    : { ...parsed, version: npmVersion };
  return `${JSON.stringify(next, null, 2)}\n`;
}

function main() {
  const nextRaw = resolveVersionArg();
  const nextParsed = parseVersion(nextRaw);
  if (!nextParsed) {
    throw new Error('Версия должна иметь формат x.y, x.y.z или x.y.z-prerelease, например 1.5, 2.0.0 или 2.0.0-rc.1');
  }

  const root = process.cwd();
  const versionPath = resolve(root, 'VERSION');
  const packagePath = resolve(root, 'package.json');
  const lockPath = resolve(root, 'package-lock.json');

  for (const filePath of [versionPath, packagePath, lockPath]) {
    if (!existsSync(filePath)) {
      throw new Error(`Не найден обязательный файл: ${filePath}`);
    }
  }

  const prevVersionRaw = readFileSync(versionPath, 'utf8');
  const prevParsed = parseVersion(prevVersionRaw.trim());
  if (!prevParsed) {
    throw new Error(`Текущее значение в VERSION имеет некорректный формат: ${prevVersionRaw.trim()}`);
  }
  if (compareVersions(nextParsed, prevParsed) < 0) {
    throw new Error(`Нельзя выпустить более старую версию (${nextRaw} < ${prevVersionRaw.trim()})`);
  }

  const pkg = readJsonObject(packagePath);
  const lock = readJsonObject(lockPath);
  const npmVersion = toSemverString(nextParsed);

  const planned = [
    { path: versionPath, original: prevVersionRaw, updated: `${nextRaw}\n` },
    { path: packagePath, original: pkg.raw, updated: buildUpdatedJson(pkg.parsed, npmVersion) },
    { path: lockPath, original: lock.raw, updated: buildUpdatedJson(lock.parsed, npmVersion) },
  ];

  const applied = [];
  try {
    for (const entry of planned) {
      writeAtomic(entry.path, entry.updated);
      applied.push(entry);
    }
  } catch (error) {
    for (let i = applied.length - 1; i >= 0; i--) {
      try {
        writeAtomic(applied[i].path, applied[i].original);
      } catch {
        /* rollback best-effort; rethrow original error */
      }
    }
    throw error;
  }
}

main();
