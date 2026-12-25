import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export type Validator<T> = (value: unknown) => value is T;

const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const SYNC_RETRY_DELAYS_MS = [2, 5, 8] as const;
const SYNC_MAX_BLOCK_MS = 15;
const ASYNC_RETRY_DELAYS_MS = [25, 50, 100] as const;
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WRITE_OPTIONS = { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true } as const;

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stripBom(raw: string): string {
  return raw.replace(/^\uFEFF/, '');
}

function parseValidJson<T>(raw: string, valid: Validator<T>): string | undefined {
  const clean = stripBom(raw);
  return valid(JSON.parse(clean)) ? clean : undefined;
}

export function jsonFile(path: string): unknown {
  try { return JSON.parse(stripBom(readFileSync(path, 'utf8'))); }
  catch { return undefined; }
}

function tempPath(path: string): string {
  return `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function isRetryableFsError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && RETRYABLE_FS_CODES.has(code);
}

function serializeValidated<T>(data: T, valid: Validator<T>): string {
  const text = JSON.stringify(data, null, 2);
  if (text === undefined || !valid(JSON.parse(text))) throw new Error('Некорректные данные JSON');
  return text;
}

function readValidPrimarySync<T>(path: string, valid: Validator<T>): string | undefined {
  try { return parseValidJson(readFileSync(path, 'utf8'), valid); }
  catch { return undefined; }
}

async function readValidPrimaryAsync<T>(path: string, valid: Validator<T>): Promise<string | undefined> {
  try { return parseValidJson(await readFile(path, 'utf8'), valid); }
  catch { return undefined; }
}

function renameWithRetrySync(from: string, to: string): void {
  const startedAt = performance.now();
  for (let attempt = 0; ; attempt++) {
    try { renameSync(from, to); return; }
    catch (error) {
      const planned = SYNC_RETRY_DELAYS_MS[attempt];
      const remaining = SYNC_MAX_BLOCK_MS - (performance.now() - startedAt);
      const waitMs = planned === undefined ? 0 : Math.min(planned, Math.floor(remaining));
      if (waitMs <= 0 || !isRetryableFsError(error)) throw error;
      Atomics.wait(WAIT_CELL, 0, 0, waitMs);
    }
  }
}

async function renameWithRetryAsync(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      const waitMs = ASYNC_RETRY_DELAYS_MS[attempt];
      if (waitMs === undefined || !isRetryableFsError(error)) throw error;
      await delay(waitMs);
    }
  }
}

function atomic(path: string, text: string): void {
  const tmp = tempPath(path);
  let created = false;
  let renamed = false;
  try {
    writeFileSync(tmp, text, WRITE_OPTIONS);
    created = true;
    renameWithRetrySync(tmp, path);
    renamed = true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') created = true;
    throw error;
  } finally {
    if (created && !renamed) {
      try { rmSync(tmp, { force: true }); } catch { /* Best-effort cleanup; preserve original error. */ }
    }
  }
}

async function atomicAsync(path: string, text: string): Promise<void> {
  const tmp = tempPath(path);
  let created = false;
  let renamed = false;
  try {
    await writeFile(tmp, text, WRITE_OPTIONS);
    created = true;
    await renameWithRetryAsync(tmp, path);
    renamed = true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') created = true;
    throw error;
  } finally {
    if (created && !renamed) {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }
}

/** Synchronous transactions serialize callers in the daemon, including read/modify/write. */
export function readJson<T>(path: string, valid: Validator<T>): T | undefined {
  const legacyTmp = `${path}.tmp`;
  for (const file of [path, `${path}.bak`, legacyTmp]) {
    const data = jsonFile(file);
    if (!valid(data)) continue;
    if (file !== path) {
      try {
        atomic(path, JSON.stringify(data, null, 2));
        if (file === legacyTmp) rmSync(file, { force: true });
      } catch { /* Still return the valid recovery copy. */ }
    }
    return data;
  }
  return undefined;
}

export function writeJson<T>(path: string, data: T, valid: Validator<T>): void {
  const text = serializeValidated(data, valid);
  mkdirSync(dirname(path), { recursive: true });
  const previous = readValidPrimarySync(path, valid);
  if (previous !== undefined) atomic(`${path}.bak`, previous);
  atomic(path, text);
  // Older versions used a fixed .tmp as a recovery copy.
  try { rmSync(`${path}.tmp`, { force: true }); } catch { /* Already committed. */ }
}

export async function writeJsonAsync<T>(path: string, data: T, valid: Validator<T>): Promise<void> {
  const text = serializeValidated(data, valid);
  await mkdir(dirname(path), { recursive: true });
  const previous = await readValidPrimaryAsync(path, valid);
  if (previous !== undefined) await atomicAsync(`${path}.bak`, previous);
  await atomicAsync(path, text);
  // Older versions used a fixed .tmp as a recovery copy.
  await rm(`${path}.tmp`, { force: true }).catch(() => undefined);
}
