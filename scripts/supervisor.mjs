import { fork, spawn, execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, existsSync, realpathSync, appendFileSync, rmSync } from 'node:fs';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareRelease, version, APP_ROOT, validVersion } from '../apps/daemon/src/updates.ts';

const DEFAULT_DAEMON_PORT = 4317;
const DEFAULT_OFFICE_PORT = 5173;
const DEFAULT_BOOT_TIMEOUT_MS = 45_000;
const HEALTH_POLL_MS = 250;
const FETCH_TIMEOUT_MS = 1_000;
const STOP_TIMEOUT_MS = 5_000;
const SIGKILL_GRACE_MS = 500;

const DATA_FILES = Object.freeze([
  'tasks.json', 'tasks.json.tmp', 'tasks.json.bak',
  'teams.json', 'teams.json.tmp', 'teams.json.bak',
  'team-runs.json', 'team-runs.json.tmp', 'team-runs.json.bak',
  'agents.json', 'agents.json.tmp', 'agents.json.bak',
  'settings.json', 'settings.json.tmp', 'settings.json.bak',
  'presets.json', 'presets.json.tmp', 'presets.json.bak',
  'conversations.json', 'conversations.json.tmp', 'conversations.json.bak',
  'dns-backups.json', 'dns-backups.json.tmp', 'dns-backups.json.bak',
  'usage.json', 'usage.json.tmp', 'usage.json.bak',
]);

function parsePort(rawValue, fallback, label) {
  const raw = rawValue === undefined || rawValue === '' ? String(fallback) : String(rawValue).trim();
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Некорректный порт для ${label}: ${raw}`);
  }
  return port;
}

async function probePortFree(port, host, label, envName, optional = false) {
  await new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once('error', (error) => {
      if (optional && (error?.code === 'EADDRNOTAVAIL' || error?.code === 'EAFNOSUPPORT')) {
        resolvePort();
      } else if (error?.code === 'EADDRINUSE') {
        rejectPort(new Error(`Порт ${port} (${label}) уже занят. Закройте другой процесс или укажите свободный порт в ${envName}.`));
      } else {
        rejectPort(new Error(`Не удалось проверить порт ${port} (${label}): ${error?.message ?? error}`));
      }
    });
    server.listen(port, host, () => {
      server.close((closeError) => {
        if (closeError) rejectPort(new Error(`Не удалось освободить проверочный сокет порта ${port}: ${closeError.message}`));
        else resolvePort();
      });
    });
  });
}

async function assertPortFree(port, label, envName) {
  await probePortFree(port, '127.0.0.1', label, envName, false);
  await probePortFree(port, '::1', label, envName, true);
}

function sendPosixSignal(child, signal, log) {
  try {
    process.kill(-child.pid, signal);
  } catch (groupError) {
    if (groupError?.code === 'ESRCH' && (child.exitCode !== null || child.signalCode !== null)) return;
    try {
      child.kill(signal);
    } catch (killError) {
      if (killError?.code !== 'ESRCH') {
        log(`Не удалось отправить ${signal} процессу ${child.pid}: ${killError.message}`);
      }
    }
  }
}

function killWindowsTree(child, onDone, log) {
  execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
    if (!error) return;
    // Exit code 128 indicates the target process has already exited.
    if (error.code !== 128 && child.exitCode === null && child.signalCode === null) {
      log(`Ошибка остановки процесса ${child.pid}: ${error.message}`);
      try { child.kill(); } catch { }
    }
    onDone();
  });
}

function stopChild(child, log) {
  return new Promise((done) => {
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) {
      done();
      return;
    }
    let settled = false;
    let timer;
    let killTimer;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      child.off('exit', finish);
      done();
    };
    timer = setTimeout(() => {
      if (process.platform === 'win32') {
        try { child.kill(); } catch { }
        finish();
      } else {
        sendPosixSignal(child, 'SIGKILL', log);
        killTimer = setTimeout(finish, SIGKILL_GRACE_MS);
        killTimer.unref?.();
      }
    }, STOP_TIMEOUT_MS);
    timer.unref?.();
    child.once('exit', finish);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
      return;
    }
    if (process.platform === 'win32') {
      killWindowsTree(child, finish, log);
    } else {
      sendPosixSignal(child, 'SIGTERM', log);
    }
  });
}

function openBrowser(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)) return;
  try {
    let browser;
    if (process.platform === 'win32') {
      browser = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      browser = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      browser = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    browser.on('error', () => {});
    browser.unref();
  } catch { }
}

function createBackup(sourceDir, backupDir) {
  mkdirSync(backupDir, { recursive: true });
  const missing = [];
  for (const name of DATA_FILES) {
    const source = join(sourceDir, name);
    if (existsSync(source)) copyFileSync(source, join(backupDir, name));
    else missing.push(name);
  }
  writeFileSync(join(backupDir, 'missing.json'), JSON.stringify(missing));
}

function restoreBackup(backupDir, targetDir) {
  if (!backupDir || !existsSync(backupDir)) return;
  mkdirSync(targetDir, { recursive: true });
  let missing = new Set();
  const missingPath = join(backupDir, 'missing.json');
  if (existsSync(missingPath)) {
    try {
      const parsed = JSON.parse(readFileSync(missingPath, 'utf8'));
      if (Array.isArray(parsed)) missing = new Set(parsed);
    } catch { }
  }
  for (const name of DATA_FILES) {
    const savedFile = join(backupDir, name);
    const destination = join(targetDir, name);
    if (existsSync(savedFile)) copyFileSync(savedFile, destination);
    else if (missing.has(name)) rmSync(destination, { force: true });
  }
}

export function installedRoot(base, fallback, key = 'active') {
  try {
    const saved = JSON.parse(readFileSync(join(base, 'active.json'), 'utf8'));
    const root = realpathSync(saved[key]);
    const rel = relative(realpathSync(join(base, 'versions')), root);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || resolve(root) === resolve(fallback) || !validVersion(version(root))) return fallback;
    return root;
  } catch { return fallback; }
}

export async function startOffice(options = {}) {
  const launchRoot = options.root ?? APP_ROOT;
  const dataRoot = options.dataRoot ?? (process.env.LAND_HOME?.trim() || join(homedir(), '.land'));
  const base = join(launchRoot, '.land-updates');
  const shouldOpen = Boolean(options.open || process.argv.includes('--open'));
  const prodRequested = process.argv.includes('--prod') && !process.argv.includes('--dev-vite') && !options.forceVite;
  let root = installedRoot(base, launchRoot);
  let children = [];
  let daemon;
  let transition = true;
  let closing = false;
  let updating = false;
  mkdirSync(base, { recursive: true });
  console.log(`[land] launcher PID ${process.pid}, версия ${version(root)}`);
  const saveActive = (active, previous) => {
    const statePath = join(base, 'active.json');
    writeFileSync(statePath + '.tmp', JSON.stringify({ active, previous, version: version(active) }));
    renameSync(statePath + '.tmp', statePath);
  };
  const log = (message) => {
    console.log(`[update] ${message}`);
    try {
      appendFileSync(join(base, 'update.log'), `${new Date().toISOString()} ${message}\n`);
    } catch { }
  };
  const sendStatus = (patch) => {
    if (daemon?.connected) daemon.send({ type: 'office.update.status', patch });
  };
  const status = (phase, message) => {
    log(message);
    sendStatus({ phase, message });
  };
  const stopChildren = async () => {
    const procs = children;
    children = [];
    await Promise.all(procs.map((child) => stopChild(child, log)));
  };
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    transition = true;
    await stopChildren();
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  const boot = async (target, booting = true) => {
    const useBuiltDist = prodRequested && existsSync(join(target, 'apps/office/dist/index.html'));
    if (prodRequested && !useBuiltDist) {
      log('Сборка apps/office/dist не найдена, запускаем Vite для разработки.');
    }
    const daemonPort = parsePort(process.env.LAND_PORT, DEFAULT_DAEMON_PORT, 'демона');
    const officePort = parsePort(process.env.LAND_OFFICE_PORT, DEFAULT_OFFICE_PORT, 'интерфейса');
    if (!useBuiltDist && daemonPort === officePort) {
      throw new Error('Порты демона и интерфейса совпадают. Укажите разные значения LAND_PORT и LAND_OFFICE_PORT.');
    }
    await assertPortFree(daemonPort, 'демона', 'LAND_PORT');
    if (!useBuiltDist) {
      await assertPortFree(officePort, 'интерфейса', 'LAND_OFFICE_PORT');
    }
    const env = {
      ...process.env,
      LAND_LAUNCH_ROOT: launchRoot,
      LAND_PORT: String(daemonPort),
      LAND_OFFICE_PORT: String(officePort),
      ...(booting ? { LAND_UPDATE_BOOTING: '1' } : {}),
    };
    const args = process.argv.includes('--demo') ? ['--demo'] : [];
    if (process.argv.includes('--fake-agents')) args.push('--fake-agents', '--no-real');
    daemon = fork(join(target, 'apps/daemon/src/main.ts'), args, {
      cwd: target,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env,
      detached: process.platform !== 'win32',
      execArgv: ['--disable-warning=ExperimentalWarning'],
    });
    const nextChildren = [daemon];
    if (!useBuiltDist) {
      const vite = spawn(
        process.execPath,
        [join(target, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(officePort), '--strictPort'],
        { cwd: join(target, 'apps/office'), stdio: 'inherit', env, detached: process.platform !== 'win32' },
      );
      nextChildren.push(vite);
    }
    children = nextChildren;
    for (const child of children) {
      child.on('exit', () => { if (!transition && !closing) void shutdown(1); });
      child.on('error', (error) => log(error.message));
    }
    daemon.on('message', (message) => {
      if (message?.type === 'office.update' && !updating && !closing && !transition) void install(message.release);
    });
    const expectedVersion = version(target);
    const readyUrl = `http://127.0.0.1:${useBuiltDist ? daemonPort : officePort}`;
    const timeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (children.some((child) => child.exitCode !== null || child.signalCode !== null)) {
        throw new Error('Новая версия завершилась при запуске');
      }
      try {
        const response = await fetch(`http://127.0.0.1:${daemonPort}/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        const health = await response.json();
        const page = await fetch(`${readyUrl}/`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (response.ok && page.ok && health.version === expectedVersion && health.pid === daemon.pid) return readyUrl;
      } catch { }
      await delay(HEALTH_POLL_MS);
    }
    throw new Error(`Офис не подтвердил готовность за ${Math.round(timeoutMs / 1000)} с`);
  };

  const install = async (release) => {
    updating = true;
    const previous = root;
    let backup;
    let switching = false;
    try {
      const target = await (options.prepare ?? prepareRelease)(root, base, release, process.env.npm_execpath, (message) => status('preparing', message));
      backup = join(base, 'backups', `${Date.now()}`);
      createBackup(dataRoot, backup);
      status('switching', 'Посылка готова. Перезапускаем офис…');
      transition = true;
      switching = true;
      await stopChildren();
      await boot(target, true);
      saveActive(target, previous);
      root = target;
      sendStatus({ phase: 'done', message: `Добро пожаловать в офис ${release.version}!`, available: undefined });
      transition = false;
      log(`Запущена версия ${release.version}`);
    } catch (error) {
      const message = String(error.stderr || error.message || error).slice(-4000);
      if (switching) {
        await stopChildren();
        restoreBackup(backup, dataRoot);
        try { await boot(previous); root = previous; saveActive(previous, launchRoot); }
        catch (failure) { log(`Не удалось запустить прежнюю версию: ${failure.message}. Запустите npm run dev из исходного каталога.`); await shutdown(1); return; }
      }
      status('failed', `Обновление не установлено. Прежняя версия сохранена. ${message}`);
      transition = false;
    } finally { updating = false; }
  };

  try {
    const readyUrl = await boot(root);
    transition = false;
    sendStatus({ phase: 'idle', message: 'Офис готов. Проверить, не приехала ли новая версия?' });
    if (shouldOpen) openBrowser(readyUrl);
  }
  catch (error) {
    await stopChildren();
    if (root !== launchRoot) {
      root = installedRoot(base, launchRoot, 'previous');
      try {
        const readyUrl = await boot(root);
        saveActive(root, launchRoot);
        status('failed', 'Сохранённая версия не запустилась. Открыта прежняя версия офиса.');
        transition = false;
        if (shouldOpen) openBrowser(readyUrl);
      }
      catch (failure) { log(failure.message); await shutdown(1); }
    } else { log(error.message); await shutdown(1); }
  }
}
