import { execFile, spawnSync, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');

const TASKKILL_TIMEOUT_MS = 5_000;
const POSIX_KILL_GRACE_MS = 2_500;
const DEFAULT_HANG_TIMEOUT_MS = 120_000;
const MIN_HANG_TIMEOUT_MS = 1_000;
const EXIT_CODE_SIGINT = 130;
const EXIT_CODE_SIGTERM = 143;
const WIN_TASKKILL_NOT_FOUND = 128;

const NOT_FOUND_RE = /not found|no running instance|не найден|нет запущенных экземпляров/i;
const ACCESS_DENIED_RE = /access is denied|access denied|отказано в доступе/i;
const ERROR_LINE_RE = /^(?:error|ошибка)\s*:/i;
const SUCCESS_LINE_RE = /^(?:success|успех|успешно)\s*:/i;

function isValidPid(pid: number | undefined): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0;
}

function isEsrch(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ESRCH';
}

function describePosixKillError(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
  if (code === 'EPERM' || code === 'EACCES') return 'недостаточно прав для завершения процесса';
  return error instanceof Error ? error.message : 'ошибка завершения процесса';
}

function isGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !isEsrch(error);
  }
}

function signalGroupOrPid(pid: number, signal: NodeJS.Signals): { alive: boolean; error?: string } {
  try {
    process.kill(-pid, signal);
    return { alive: true };
  } catch (groupError) {
    if (!isEsrch(groupError)) return { alive: true, error: describePosixKillError(groupError) };
    try {
      process.kill(pid, signal);
      return { alive: true };
    } catch (pidError) {
      if (isEsrch(pidError)) return { alive: false };
      return { alive: true, error: describePosixKillError(pidError) };
    }
  }
}

function decodeTaskkillOutput(chunk: string | Uint8Array | null | undefined): string {
  if (!chunk) return '';
  if (typeof chunk === 'string') return chunk;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(chunk);
  } catch {
    try {
      return new TextDecoder('ibm866').decode(chunk);
    } catch {
      return new TextDecoder('utf-8').decode(chunk);
    }
  }
}

function getNumericCode(error: unknown, status?: number | null): number | undefined {
  if (typeof status === 'number') return status;
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number') return code;
  const errStatus = (error as { status?: unknown }).status;
  return typeof errStatus === 'number' ? errStatus : undefined;
}

function getStringCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function extractErrorBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (ERROR_LINE_RE.test(line)) {
      if (current) blocks.push(current.join(' '));
      current = [line];
    } else if (SUCCESS_LINE_RE.test(line)) {
      if (current) blocks.push(current.join(' '));
      current = undefined;
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current.join(' '));
  return blocks;
}

function isOnlyNotFoundOutput(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  const errorBlocks = extractErrorBlocks(text);
  if (errorBlocks.length > 0) return errorBlocks.every((block) => NOT_FOUND_RE.test(block));
  return lines.every((line) => NOT_FOUND_RE.test(line));
}

function interpretWinTaskkillResult(
  error: unknown,
  status: number | null | undefined,
  signal: NodeJS.Signals | null | undefined,
  stdout: string | Uint8Array | null | undefined,
  stderr: string | Uint8Array | null | undefined,
): string | undefined {
  const exitCode = getNumericCode(error, status);

  const strCode = getStringCode(error);
  const killed = typeof error === 'object' && error !== null && (error as { killed?: boolean }).killed === true;
  if (killed || strCode === 'ETIMEDOUT') return 'превышено время ожидания завершения процесса';
  if (strCode === 'ENOENT') return 'утилита taskkill.exe недоступна';
  if (strCode === 'EACCES' || strCode === 'EPERM') return 'недостаточно прав для завершения процесса';

  const combined = [decodeTaskkillOutput(stderr), decodeTaskkillOutput(stdout)].filter(Boolean).join('\n');
  if (ACCESS_DENIED_RE.test(combined)) return 'недостаточно прав для завершения процесса';
  if (exitCode === WIN_TASKKILL_NOT_FOUND) return undefined;
  if (isOnlyNotFoundOutput(combined)) return undefined;

  if (exitCode === 1) return 'ошибка или недостаточно прав при завершении процесса (код 1)';
  if (exitCode !== undefined) return `не удалось завершить дерево процессов (код ${exitCode})`;
  if (signal) return 'команда завершения процесса прервана';
  if (!error && status === 0) return undefined;
  return 'ошибка завершения дерева процессов';
}

function killTreeWindows(pid: number, sync: boolean, done?: (error?: string) => void): void {
  const args = ['/pid', String(pid), '/T', '/F'];
  const options = { windowsHide: true, shell: false, timeout: TASKKILL_TIMEOUT_MS, encoding: 'buffer' as const };
  if (sync) {
    const result = spawnSync(taskkill, args, options);
    if (!done) return;
    if (!result.error && result.status === 0) return done();
    done(interpretWinTaskkillResult(result.error, result.status, result.signal, result.stdout, result.stderr));
    return;
  }
  execFile(taskkill, args, options, (error, stdout, stderr) => {
    if (!error) return done?.();
    done?.(interpretWinTaskkillResult(error, undefined, error.signal, stdout, stderr));
  });
}

function killTreePosix(child: ChildProcess, pid: number, sync: boolean, done?: (error?: string) => void): void {
  if (sync) {
    const result = signalGroupOrPid(pid, 'SIGKILL');
    done?.(result.error);
    return;
  }
  const term = signalGroupOrPid(pid, 'SIGTERM');
  if (!term.alive || term.error) {
    done?.(term.error);
    return;
  }
  if ((child.exitCode !== null || child.signalCode !== null) && !isGroupAlive(pid)) {
    done?.();
    return;
  }

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (error?: string): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    child.removeListener('exit', onExit);
    child.removeListener('close', onExit);
    done?.(error);
  };
  const onExit = (): void => {
    if (!isGroupAlive(pid)) finish();
  };

  child.once('exit', onExit);
  child.once('close', onExit);
  timer = setTimeout(() => {
    const kill = signalGroupOrPid(pid, 'SIGKILL');
    finish(kill.error);
  }, POSIX_KILL_GRACE_MS);
}

export function killTree(child: ChildProcess, sync = false, done?: (error?: string) => void): void {
  const pid = child.pid;
  if (!isValidPid(pid)) {
    done?.();
    return;
  }
  if (process.platform === 'win32') {
    killTreeWindows(pid, sync, done);
    return;
  }
  killTreePosix(child, pid, sync, done);
}

export class ProcessSupervisor {
  private readonly children = new Map<number, ChildProcess>();
  private bound = false;
  private shuttingDown = false;

  register(child: ChildProcess): void {
    const pid = child.pid;
    if (!isValidPid(pid)) return;
    if ((child as ChildProcess & { closed?: boolean }).closed === true) return;
    if (this.children.get(pid) === child) return;
    this.children.set(pid, child);
    child.once('close', () => {
      if (this.children.get(pid) === child) this.children.delete(pid);
    });
  }

  activePids(): number[] {
    return [...this.children.keys()];
  }

  activeCount(): number {
    return this.children.size;
  }

  shutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    try {
      const active = [...this.children.values()];
      this.children.clear();
      for (const child of active) {
        try {
          killTree(child, true);
        } catch {
          // Continue terminating remaining child processes during shutdown.
        }
      }
    } finally {
      this.shuttingDown = false;
    }
  }

  bind(): void {
    if (this.bound) return;
    this.bound = true;
    process.once('exit', () => this.shutdown());
    process.once('SIGINT', () => { this.shutdown(); process.exit(EXIT_CODE_SIGINT); });
    process.once('SIGTERM', () => { this.shutdown(); process.exit(EXIT_CODE_SIGTERM); });
  }
}

export interface HangRecord {
  taskId: string;
  pid?: number;
  agentId?: string;
  lastActivity: number;
  warnedAt?: number;
}

/** Detects silent CLI processes without killing them; callers choose soft retry or tree termination. */
export class HangDetector {
  private readonly timeoutMs: number;
  private readonly records = new Map<string, HangRecord>();

  constructor(timeoutMs?: number) {
    if (timeoutMs !== undefined) {
      this.timeoutMs = Number.isFinite(timeoutMs) ? Math.max(MIN_HANG_TIMEOUT_MS, timeoutMs) : DEFAULT_HANG_TIMEOUT_MS;
    } else {
      const raw = process.env.LAND_HANG_TIMEOUT_MS;
      const parsed = raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN;
      this.timeoutMs = Number.isFinite(parsed) && parsed >= MIN_HANG_TIMEOUT_MS ? parsed : DEFAULT_HANG_TIMEOUT_MS;
    }
  }

  start(taskId: string, proc?: ChildProcess): void {
    this.records.set(taskId, { taskId, pid: proc?.pid, lastActivity: Date.now() });
  }

  setAgent(taskId: string, agentId?: string): void {
    const record = this.records.get(taskId);
    if (!record) return;
    const normalized = agentId && agentId.trim() !== '' ? agentId : undefined;
    this.records.set(taskId, { ...record, agentId: normalized });
  }

  touch(taskId: string): void {
    const record = this.records.get(taskId);
    if (record) this.records.set(taskId, { ...record, lastActivity: Date.now(), warnedAt: undefined });
  }

  touchByAgent(agentId: string): void {
    if (!agentId || agentId.trim() === '') return;
    const now = Date.now();
    for (const [taskId, record] of this.records) {
      if (record.agentId === agentId) {
        this.records.set(taskId, { ...record, lastActivity: now, warnedAt: undefined });
      }
    }
  }

  stop(taskId: string): void {
    this.records.delete(taskId);
  }

  check(now = Date.now()): HangRecord[] {
    const stale: HangRecord[] = [];
    for (const record of this.records.values()) {
      if (now - record.lastActivity >= this.timeoutMs && record.warnedAt === undefined) {
        const warned: HangRecord = { ...record, warnedAt: now };
        this.records.set(record.taskId, warned);
        stale.push({ ...warned });
      }
    }
    return stale;
  }
}
