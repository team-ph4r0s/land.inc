// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST_INDEX = join(ROOT, 'apps', 'office', 'dist', 'index.html');
const DAEMON_ENTRY = join(ROOT, 'apps', 'daemon', 'src', 'main.ts');
const EXPECTED_PROVIDERS = ['claude', 'codex', 'antigravity', 'gemini', 'ollama', 'devin'];
const OVERALL_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 20_000;
const ACTION_TIMEOUT_MS = 10_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate TCP port')));
        return;
      }
      const port = addr.port;
      server.close(() => resolvePort(port));
    });
  });
}

function findPlaywrightBinary(baseDir) {
  if (!existsSync(baseDir)) return undefined;
  const targets = new Set(['chrome-headless-shell', 'chrome']);
  const stack = [{ dir: baseDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > 4) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && targets.has(entry.name)) {
        return full;
      }
      if (entry.isDirectory()) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return undefined;
}

function detectBrowserBinary() {
  const override = process.env.LAND_E2E_BROWSER?.trim();
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`LAND_E2E_BROWSER does not exist: ${override}`);
    }
    return override;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/local/bin/land-chromium',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
    const pw = findPlaywrightBinary('/opt/playwright');
    if (pw) candidates.push(pw);
  }

  const found = candidates.find((p) => p && existsSync(p));
  if (!found) {
    throw new Error('No headless Chromium/Chrome/Edge binary found. Set LAND_E2E_BROWSER to its path.');
  }
  return found;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore already exited
    }
  }
}

async function waitForHttpJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return await res.json();
      lastErr = new Error(`HTTP ${res.status} from ${url}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function waitForDaemon(baseUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for daemon at ${baseUrl}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

function isIgnorableWebGlMessage(text) {
  return /webgl|swiftshader|gpu process|offscreencanvas|failed to initialize.*context|pixi.*webgl/i.test(text);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.events = new Map();
  }

  async open() {
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket open timeout')), 10_000);
      this.ws.once('open', () => {
        clearTimeout(timer);
        res();
      });
      this.ws.once('error', (err) => {
        clearTimeout(timer);
        rej(err);
      });
    });

    this.ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        const list = this.events.get(msg.method);
        if (list) {
          for (const fn of list) fn(msg.params);
        }
      }
    });
  }

  on(method, fn) {
    const list = this.events.get(method) ?? [];
    list.push(fn);
    this.events.set(method, list);
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolveCmd, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        method,
        resolve: (val) => {
          clearTimeout(timer);
          resolveCmd(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval exception';
      throw new Error(`Page eval failed: ${detail}`);
    }
    return res.result?.value;
  }

  async waitFor(expression, label, timeoutMs = ACTION_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval(expression);
      if (ok) return ok;
      await sleep(150);
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function run() {
  if (!existsSync(DIST_INDEX)) {
    throw new Error(`Missing built frontend at ${DIST_INDEX}. Run "npm run build" first.`);
  }

  const browserBin = detectBrowserBinary();
  const isHeadlessShell = basename(browserBin).toLowerCase().includes('headless-shell');
  const daemonPort = await getFreePort();
  const cdpPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${daemonPort}`;
  const tempRoot = mkdtempSync(join(tmpdir(), 'land-e2e-'));
  const fakeHome = join(tempRoot, 'home');
  const landHome = join(tempRoot, 'land-home');
  const browserProfile = join(tempRoot, 'browser-profile');

  let daemon;
  let browser;
  let cdp;
  const daemonStderr = [];
  const browserStderr = [];
  const overallTimer = setTimeout(() => {
    console.error('[e2e] Overall timeout exceeded, terminating.');
    killProcessTree(browser);
    killProcessTree(daemon);
    process.exit(1);
  }, OVERALL_TIMEOUT_MS);
  overallTimer.unref();

  try {
    console.log(`[e2e] Browser: ${browserBin} (${isHeadlessShell ? 'headless-shell' : 'full'})`);
    console.log(`[e2e] Starting daemon on ${baseUrl} (--fake-agents)`);

    daemon = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', DAEMON_ENTRY, '--fake-agents'], {
      cwd: ROOT,
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        LAND_HOME: landHome,
        LAND_PORT: String(daemonPort),
        FAKE_DELAY_MS: '200',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    daemon.stderr.on('data', (chunk) => daemonStderr.push(String(chunk)));

    // 1. Verify HTTP security headers on root document.
    const rootRes = await waitForDaemon(baseUrl, READY_TIMEOUT_MS);
    assert.equal(rootRes.status, 200, 'Expected HTTP 200 from daemon root');
    const csp = rootRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"), `Missing strict CSP header: ${csp}`);
    assert.equal(rootRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rootRes.headers.get('x-frame-options'), 'DENY');
    await rootRes.text();
    console.log('[e2e] 1/9 HTTP security headers OK');

    // 2. Launch headless Chromium/Edge with remote debugging.
    const browserArgs = [
      ...(isHeadlessShell ? [] : ['--headless=new']),
      `--remote-debugging-port=${cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${browserProfile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-extensions',
      '--window-size=1440,900',
      ...(process.platform === 'linux' || process.env.LAND_E2E_NO_SANDBOX === '1'
        ? ['--no-sandbox', '--disable-setuid-sandbox']
        : []),
      'about:blank',
    ];

    browser = spawn(browserBin, browserArgs, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    browser.stderr.on('data', (chunk) => {
      if (browserStderr.length < 40) browserStderr.push(String(chunk));
    });

    const targets = await waitForHttpJson(`http://127.0.0.1:${cdpPort}/json/list`, READY_TIMEOUT_MS);
    const pageTarget = Array.isArray(targets)
      ? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      : undefined;
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'No CDP page target found');

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.open();

    const pageErrors = [];
    const consoleErrors = [];
    const badHttpResponses = [];
    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'Unknown exception';
      if (!isIgnorableWebGlMessage(desc)) pageErrors.push(desc);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params?.type !== 'error') return;
      const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (text && !isIgnorableWebGlMessage(text)) consoleErrors.push(text);
    });
    cdp.on('Network.responseReceived', (params) => {
      const url = params?.response?.url || '';
      const status = params?.response?.status || 0;
      if (url.startsWith(baseUrl) && status >= 400) {
        badHttpResponses.push(`${status} ${url}`);
      }
    });

    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });

    // 3. Wait for hydration and check initial desktop layout.
    await cdp.waitFor(
      `(() => {
        const v = document.getElementById('office-version')?.textContent?.trim() || '';
        const sb = document.getElementById('sidebar');
        const banner = document.getElementById('connection-banner');
        const connected = !banner || banner.hidden;
        return Boolean(v && v !== 'Версия' && sb && sb.children.length > 0 && connected);
      })()`,
      'initial app hydration and WebSocket connection',
      READY_TIMEOUT_MS,
    );
    const desktopOverflow = await cdp.eval(`document.documentElement.scrollWidth - window.innerWidth`);
    assert.ok(desktopOverflow <= 1, `Desktop horizontal overflow detected: ${desktopOverflow}px`);
    console.log('[e2e] 2/9 App hydrated & connected at 1440x900 (0px overflow)');

    // 4. Theme toggle.
    const beforeTheme = await cdp.eval(`document.documentElement.dataset.theme || ''`);
    await cdp.eval(`document.getElementById('theme-toggle')?.click(); true`);
    await cdp.waitFor(
      `document.documentElement.dataset.theme !== ${JSON.stringify(beforeTheme)}`,
      'theme toggle',
    );
    const afterTheme = await cdp.eval(`document.documentElement.dataset.theme || ''`);
    const themedOverflow = await cdp.eval(`document.documentElement.scrollWidth - window.innerWidth`);
    assert.ok(themedOverflow <= 1, `Overflow after theme toggle: ${themedOverflow}px`);
    console.log(`[e2e] 3/9 Theme toggle OK (${beforeTheme || 'default'} -> ${afterTheme})`);

    // 5. Limits popover with all 6 providers.
    await cdp.eval(`document.querySelector('.limits-menu-btn')?.click(); true`);
    await cdp.waitFor(
      `(() => {
        const p = document.querySelector('.limits-popover');
        if (!p || p.hidden || getComputedStyle(p).display === 'none') return false;
        const found = new Set([...p.querySelectorAll('[data-provider]')].map((el) => el.getAttribute('data-provider')));
        return ${JSON.stringify(EXPECTED_PROVIDERS)}.every((id) => found.has(id));
      })()`,
      'limits popover with 6 providers',
    );
    await cdp.eval(`document.querySelector('[data-limits-close]')?.click(); true`);
    await cdp.waitFor(
      `(() => {
        const p = document.querySelector('.limits-popover');
        return !p || p.hidden || getComputedStyle(p).display === 'none';
      })()`,
      'limits popover closed',
    );
    console.log('[e2e] 4/9 Limits popover OK (6/6 providers)');

    // 6. Settings drawer -> Providers & Scanner (all 6 providers rendered).
    await cdp.eval(`document.getElementById('settings-toggle')?.click(); true`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.settings-nav button[data-sec="providers"]'))`,
      'settings drawer opened',
    );
    await cdp.eval(`document.querySelector('.settings-nav button[data-sec="providers"]')?.click(); true`);
    await cdp.waitFor(
      `(() => {
        const found = new Set([...document.querySelectorAll('[data-provider-card]')].map((el) => el.getAttribute('data-provider-card')));
        return ${JSON.stringify(EXPECTED_PROVIDERS)}.every((id) => found.has(id));
      })()`,
      'settings providers tab with 6 provider cards',
    );
    console.log('[e2e] 5/9 Settings providers tab OK (6/6 providers)');

    // 7. Team tab: pipeline builder opens empty by default.
    await cdp.eval(`document.querySelector('[data-tab="team"]')?.click(); true`);
    await cdp.waitFor(
      `Boolean(document.querySelector('.team-panel, [data-act="add-step"], [data-preset]')) || (document.getElementById('sidebar')?.textContent || '').includes('Команда')`,
      'team tab opened',
    );
    const defaultSteps = await cdp.eval(`document.querySelectorAll('.step-card[data-step-idx]').length`);
    assert.equal(defaultSteps, 0, `Expected empty pipeline builder by default, found ${defaultSteps} step(s)`);
    console.log('[e2e] 6/9 Team pipeline empty-by-default OK (0 steps)');

    // 8. Tasks tab: composer controls & fake-agent workflow check.
    await cdp.eval(`document.querySelector('[data-tab="tasks"]')?.click(); true`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-new], textarea[name="prompt"]'))`, 'tasks tab opened');
    await cdp.eval(`(() => {
      const form = document.querySelector('form.task-form');
      if (form && getComputedStyle(form).display === 'none') {
        document.querySelector('[data-new]')?.click();
      }
      return true;
    })()`);
    await cdp.waitFor(
      `(() => {
        const prompt = document.querySelector('textarea[name="prompt"]');
        return Boolean(prompt && prompt.getBoundingClientRect().width > 0);
      })()`,
      'tasks composer visible',
    );
    const taskCheck = await cdp.eval(`(() => {
      const prompt = document.querySelector('textarea[name="prompt"]');
      const projSelect = document.querySelector('select[name="project"]');
      return Boolean(prompt && projSelect);
    })()`);
    assert.equal(taskCheck, true, 'Tasks composer missing expected inputs');
    console.log('[e2e] 7/9 Tasks tab composer OK');

    // 9. Mobile viewport 390x844 horizontal overflow check.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(300);
    const mobileOverflow = await cdp.eval(`document.documentElement.scrollWidth - window.innerWidth`);
    assert.ok(mobileOverflow <= 1, `Mobile horizontal overflow detected: ${mobileOverflow}px`);
    console.log(`[e2e] 8/9 Mobile 390x844 viewport OK (overflow=${mobileOverflow}px)`);

    // Assert zero runtime errors or failed same-origin requests.
    assert.deepEqual(pageErrors, [], `Uncaught page errors: ${pageErrors.join(' | ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(' | ')}`);
    assert.deepEqual(badHttpResponses, [], `Same-origin HTTP >= 400: ${badHttpResponses.join(' | ')}`);
    console.log('[e2e] 9/9 Zero page errors, console errors, and HTTP >= 400 responses OK');
  } catch (err) {
    if (daemonStderr.length > 0) {
      console.error('[e2e] Daemon stderr tail:\n' + daemonStderr.join('').slice(-1500));
    }
    if (browserStderr.length > 0) {
      console.error('[e2e] Browser stderr tail:\n' + browserStderr.join('').slice(-1500));
    }
    throw err;
  } finally {
    clearTimeout(overallTimer);
    cdp?.close();
    killProcessTree(browser);
    killProcessTree(daemon);
    await sleep(300);
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup lock on Windows
    }
  }
}

run().catch((err) => {
  console.error('[e2e] FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
