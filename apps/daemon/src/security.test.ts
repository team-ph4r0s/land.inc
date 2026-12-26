import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, type ClientOptions } from 'ws';

const origin = 'http://localhost:5173';
const daemonEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const INITIAL_MESSAGE_TYPES = ['models:updated', 'agents', 'settings', 'conversations.meta'] as const;
const EXPECTED_DIAGNOSTICS_KEYS = ['host', 'node', 'origin', 'platform', 'port', 'sameOrigin', 'uptimeSec'] as const;
const MAX_HOOK_BODY_BYTES = 256 * 1024;
const DEMO_WORKSPACE_ROOT = join(tmpdir(), 'land-demo-workspaces');
const REDACTED_MARKER = '[СЕКРЕТ СКРЫТ]';

interface RawHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface DaemonHandle {
  port: number;
  base: string;
  wsBase: string;
  landHome: string;
}

async function reservePort(): Promise<number> {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  reservation.close();
  await once(reservation, 'close');
  return port;
}

interface DaemonOptions {
  fake?: boolean;
  extraEnv?: Record<string, string>;
}

async function startIsolatedDaemon(t: TestContext, options: DaemonOptions = {}): Promise<DaemonHandle> {
  const port = await reservePort();
  const landHome = await mkdtemp(join(tmpdir(), 'land-security-'));
  const args = options.fake === false
    ? [daemonEntry, '--no-real']
    : [daemonEntry, '--fake-agents', '--no-real'];
  const daemon = spawn(process.execPath, args, {
    env: {
      ...process.env,
      LAND_HOME: landHome,
      LAND_PORT: String(port),
      LAND_ALLOWED_ORIGINS: origin,
      ...options.extraEnv,
    },
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  daemon.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });

  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, 'exit').catch(() => undefined);
      daemon.kill();
      await Promise.race([exited, delay(5_000)]);
    }
    await rm(landHome, { recursive: true, force: true });
  });

  const base = 'http://127.0.0.1:' + port;
  const wsBase = 'ws://127.0.0.1:' + port;
  for (let attempts = 0; ; attempts++) {
    try {
      const health = await fetch(base + '/health');
      assert.equal(health.status, 200);
      break;
    } catch (failure) {
      if (attempts === 100 || daemon.exitCode !== null) {
        assert.fail(stderr || 'daemon startup timed out: ' + String((failure as Error).cause ?? failure));
      }
    }
    await delay(40);
  }

  return { port, base, wsBase, landHome };
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const bodyBuf = options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8');
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.byteLength);
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error(`rawHttpRequest timed out: ${options.method ?? 'GET'} ${options.path}`));
    }, options.timeoutMs ?? 5_000);
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: options.port,
      method: options.method ?? 'GET',
      path: options.path,
      headers,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => finish(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body })));
      res.on('close', () => finish(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body })));
      res.on('error', (err) => finish(() => reject(err)));
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      // Allow a brief tick for a 413 response to finish arriving if the server reset the upload stream.
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') {
        setTimeout(() => finish(() => reject(err)), 50).unref();
        return;
      }
      finish(() => reject(err));
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function sendAndWait<T extends Record<string, unknown>>(
  ws: WebSocket,
  payload: Record<string, unknown>,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for WebSocket reply to ${JSON.stringify(payload)}`));
    }, timeoutMs);
    const onMessage = (data: unknown) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      if (predicate(msg)) {
        cleanup();
        resolve(msg as T);
      }
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`WebSocket closed (code ${code}) waiting for reply`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('close', onClose);
    };
    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.send(JSON.stringify(payload));
  });
}

async function expectWsRejection(
  url: string,
  expectedStatus: number,
  protocols?: string | string[],
  options?: ClientOptions,
): Promise<void> {
  const ws = protocols ? new WebSocket(url, protocols, options) : new WebSocket(url, options);
  try {
    const [rejection] = await once(ws, 'error');
    assert.ok(String(rejection).endsWith(String(expectedStatus)), `expected WS ${expectedStatus}, got: ${String(rejection)}`);
  } finally {
    ws.terminate();
  }
}

function waitForInitialMessages(ws: WebSocket): Promise<Map<string, unknown>> {
  const received = new Map<string, unknown>();
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = (code: number) => {
      cleanup();
      reject(new Error(`WebSocket closed before initialization (code ${code})`));
    };
    const onMessage = (data: unknown) => {
      const message = JSON.parse(String(data)) as { type: string };
      received.set(message.type, message);
      if (INITIAL_MESSAGE_TYPES.every((type) => received.has(type))) {
        cleanup();
        resolve(received);
      }
    };
    const cleanup = () => {
      ws.off('error', onError);
      ws.off('close', onClose);
      ws.off('message', onMessage);
    };
    ws.on('error', onError);
    ws.on('close', onClose);
    ws.on('message', onMessage);
  });
}

function headerValue(headers: Headers | IncomingHttpHeaders, name: string): string {
  if (headers instanceof Headers) return headers.get(name) ?? '';
  const raw = headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw.join(', ');
  return raw ?? '';
}

function assertApiCsp(headers: Headers | IncomingHttpHeaders, label: string): void {
  const csp = headerValue(headers, 'content-security-policy');
  assert.ok(csp.includes("default-src 'none'"), `${label}: expected default-src 'none' in CSP, got "${csp}"`);
  assert.ok(csp.includes("frame-ancestors 'none'"), `${label}: expected frame-ancestors 'none' in CSP, got "${csp}"`);
  assert.ok(!csp.includes('*'), `${label}: API CSP must not contain wildcard, got "${csp}"`);
  assert.ok(!csp.includes("'unsafe-inline'"), `${label}: API CSP must not allow unsafe-inline, got "${csp}"`);
  assert.ok(!csp.includes("'unsafe-eval'"), `${label}: API CSP must not allow unsafe-eval, got "${csp}"`);
  assert.equal(headerValue(headers, 'x-content-type-options'), 'nosniff', `${label}: expected nosniff`);
  assert.equal(headerValue(headers, 'x-frame-options'), 'DENY', `${label}: expected X-Frame-Options DENY`);
}

function parseCspDirectives(csp: string): Map<string, string> {
  const directives = new Map<string, string>();
  for (const part of csp.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx === -1) {
      directives.set(trimmed.toLowerCase(), '');
    } else {
      directives.set(trimmed.slice(0, spaceIdx).toLowerCase(), trimmed.slice(spaceIdx + 1).trim());
    }
  }
  return directives;
}

function assertAppCsp(headers: Headers | IncomingHttpHeaders, label: string, port?: number): void {
  const csp = headerValue(headers, 'content-security-policy');
  const directives = parseCspDirectives(csp);
  assert.equal(directives.get('default-src'), "'self'", `${label}: expected default-src 'self' in APP_CSP, got "${csp}"`);
  assert.equal(directives.get('script-src'), "'self'", `${label}: expected script-src 'self' in APP_CSP, got "${csp}"`);
  assert.equal(directives.get('object-src'), "'none'", `${label}: expected object-src 'none' in APP_CSP, got "${csp}"`);
  assert.equal(directives.get('form-action'), "'self'", `${label}: expected form-action 'self' in APP_CSP, got "${csp}"`);
  assert.equal(directives.get('frame-ancestors'), "'none'", `${label}: expected frame-ancestors 'none' in APP_CSP, got "${csp}"`);
  assert.equal(directives.get('base-uri'), "'self'", `${label}: expected base-uri 'self' in APP_CSP, got "${csp}"`);
  assert.ok(!csp.includes("'unsafe-eval'"), `${label}: APP_CSP must not allow unsafe-eval, got "${csp}"`);
  assert.ok(!csp.includes('ws://[::1]:*'), `${label}: APP_CSP must not allow ws://[::1]:*, got "${csp}"`);
  const connectSrc = directives.get('connect-src') ?? '';
  assert.ok(!connectSrc.includes('*'), `${label}: APP_CSP connect-src must not contain wildcard, got "${connectSrc}"`);
  if (port !== undefined) {
    assert.equal(
      connectSrc,
      `'self' ws://127.0.0.1:${port} ws://localhost:${port}`,
      `${label}: APP_CSP connect-src must be strictly port-scoped, got "${connectSrc}"`,
    );
  }
  assert.ok(!/(?:default-src|script-src|object-src|form-action|base-uri|connect-src)[^;]*\*/i.test(csp), `${label}: APP_CSP must not use wildcards in sensitive directives, got "${csp}"`);
  assert.equal(headerValue(headers, 'x-content-type-options'), 'nosniff', `${label}: expected nosniff`);
  assert.equal(headerValue(headers, 'x-frame-options'), 'DENY', `${label}: expected X-Frame-Options DENY`);
}

test('daemon rejects unauthenticated HTTP and WebSocket and revokes connections on rotation', { timeout: 20_000 }, async (t) => {
  const { base, wsBase } = await startIsolatedDaemon(t);
  const get = (path: string, source?: string) => fetch(base + path, { headers: source ? { Origin: source } : {} });

  assert.equal((await get('/', origin)).status, 401);
  assert.equal((await get('/?token=invalid', origin)).status, 401);
  assert.equal((await get('/token')).status, 403);
  assert.equal((await get('/token', origin)).status, 403);
  assert.equal((await get('/token', 'https://example.org')).status, 403);
  assert.equal((await fetch(base + '/hook', { method: 'POST', body: '{}' })).status, 204);

  const response = await fetch(base + '/token', { headers: { Origin: origin, 'X-Land-Client': '1' } });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  const { token } = await response.json() as { token: string };
  assert.equal((await get('/?token=' + token)).status, 200);

  await expectWsRejection(wsBase, 401, undefined, { origin });
  await expectWsRejection(wsBase + '/?token=' + token, 403, undefined, { origin: 'https://example.org' });

  const ws = new WebSocket(wsBase + '/?token=' + token, { origin });
  t.after(() => ws.terminate());
  const received = await waitForInitialMessages(ws);
  const closed = once(ws, 'close');
  const acked = new Promise<{ ok: boolean }>((resolve) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { type: string; ok?: boolean };
      if (msg.type === 'ack') resolve({ ok: Boolean(msg.ok) });
    });
  });
  ws.send(JSON.stringify({ type: 'token.rotate', requestId: 'rotate' }));
  const [ackResult, [code]] = await Promise.all([acked, closed]);
  assert.equal(code, 4001);
  assert.equal(ackResult.ok, true);
  assert.ok(received.has('settings'));

  assert.equal((await get('/?token=' + token)).status, 401);
  await expectWsRejection(wsBase + '/?token=' + token, 401, undefined, { origin });
  const updated = await (await fetch(base + '/token', { headers: { Origin: origin, 'X-Land-Client': '1' } })).json() as { token: string };
  assert.notEqual(updated.token, token);
  assert.equal((await get('/?token=' + updated.token)).status, 200);
});

test('daemon enforces Host, Origin, token, diagnostics, CSP, and WebSocket subprotocol security', { timeout: 30_000 }, async (t) => {
  const { port, base, wsBase } = await startIsolatedDaemon(t);

  const loopbackOrigin = `http://127.0.0.1:${port}`;
  const tokenRes = await fetch(base + '/api/token', {
    method: 'POST',
    headers: { Origin: loopbackOrigin, 'X-Land-Client': '1' },
  });
  assert.equal(tokenRes.status, 200);
  const { token } = await tokenRes.json() as { token: string };
  assert.ok(typeof token === 'string' && token.length >= 16);

  await t.test('rejects invalid Host headers including DNS rebinding attempts', async () => {
    const evilHosts = [
      'evil.local',
      `evil.local:${port}`,
      '127.0.0.1.evil.com',
      `127.0.0.1:${port}.evil.com`,
      `localhost:${port}.attacker.invalid`,
      '127.0.0.1:9999',
    ];
    for (const host of evilHosts) {
      const healthRes = await rawHttpRequest({ port, path: '/health', headers: { Host: host } });
      assert.equal(healthRes.status, 403, `expected 403 for Host ${host} on /health`);
      assertApiCsp(healthRes.headers, `Host ${host} /health`);

      const tokenAttempt = await rawHttpRequest({
        port,
        method: 'POST',
        path: '/api/token',
        headers: { Host: host, Origin: loopbackOrigin, 'X-Land-Client': '1' },
      });
      assert.equal(tokenAttempt.status, 403, `expected 403 for Host ${host} on POST /api/token`);

      const diagAttempt = await rawHttpRequest({
        port,
        path: '/api/diagnostics',
        headers: { Host: host, Authorization: `Bearer ${token}` },
      });
      assert.equal(diagAttempt.status, 403, `expected 403 for Host ${host} on /api/diagnostics`);

      await expectWsRejection(
        wsBase + '/ws',
        403,
        ['land.v1', `land-token.${token}`],
        { origin: loopbackOrigin, headers: { Host: host } },
      );
    }

    const validLocalhost = await rawHttpRequest({ port, path: '/health', headers: { Host: `localhost:${port}` } });
    assert.equal(validLocalhost.status, 200);
  });

  await t.test('POST /api/token enforces X-Land-Client, allowed Origin, and Sec-Fetch-Site', async () => {
    const missingClientHeader = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { Origin: loopbackOrigin },
    });
    assert.equal(missingClientHeader.status, 403);
    assertApiCsp(missingClientHeader.headers, 'POST /api/token missing X-Land-Client');

    const wrongClientHeader = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { Origin: loopbackOrigin, 'X-Land-Client': '0' },
    });
    assert.equal(wrongClientHeader.status, 403);

    const evilOrigin = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'X-Land-Client': '1' },
    });
    assert.equal(evilOrigin.status, 403);

    const crossSiteFetch = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { Origin: loopbackOrigin, 'X-Land-Client': '1', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteFetch.status, 403);

    const missingOriginAndSite = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { 'X-Land-Client': '1' },
    });
    assert.equal(missingOriginAndSite.status, 403);

    const sameOriginNoOriginHeader = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { 'X-Land-Client': '1', 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(sameOriginNoOriginHeader.status, 200);
    assert.equal(sameOriginNoOriginHeader.headers.get('cache-control'), 'no-store');
    assertApiCsp(sameOriginNoOriginHeader.headers, 'POST /api/token same-origin');
    const sameOriginPayload = await sameOriginNoOriginHeader.json() as { token: string };
    assert.equal(sameOriginPayload.token, token);

    const allowedDevOrigin = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { Origin: origin, 'X-Land-Client': '1' },
    });
    assert.equal(allowedDevOrigin.status, 200);
    assert.equal(allowedDevOrigin.headers.get('cache-control'), 'no-store');
    assert.equal(allowedDevOrigin.headers.get('access-control-allow-origin'), origin);
    const devPayload = await allowedDevOrigin.json() as { token: string };
    assert.equal(devPayload.token, token);
  });

  await t.test('GET /api/diagnostics requires Bearer auth and leaks no secrets', async () => {
    const unauth = await fetch(base + '/api/diagnostics');
    assert.equal(unauth.status, 401);
    assertApiCsp(unauth.headers, 'GET /api/diagnostics 401');

    const wrongToken = await fetch(base + '/api/diagnostics', {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(wrongToken.status, 401);

    const authed = await fetch(base + '/api/diagnostics', {
      headers: { Authorization: `Bearer ${token}`, Origin: loopbackOrigin },
    });
    assert.equal(authed.status, 200);
    assert.equal(authed.headers.get('cache-control'), 'no-store');
    assert.ok((authed.headers.get('content-type') ?? '').includes('application/json'));
    assertApiCsp(authed.headers, 'GET /api/diagnostics 200');

    const rawBody = await authed.text();
    assert.ok(!rawBody.includes(token), 'diagnostics response must never echo session token');
    const payload = JSON.parse(rawBody) as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload).sort(), [...EXPECTED_DIAGNOSTICS_KEYS]);
    for (const key of Object.keys(payload)) {
      assert.ok(!/token|secret|password|key|cookie|auth/i.test(key), `unexpected sensitive key: ${key}`);
    }
    assert.equal(payload.port, port);
    assert.equal(payload.host, `127.0.0.1:${port}`);
    assert.equal(payload.origin, loopbackOrigin);
    assert.equal(typeof payload.platform, 'string');
    assert.equal(typeof payload.node, 'string');
    assert.equal(typeof payload.sameOrigin, 'boolean');
    assert.equal(typeof payload.uptimeSec, 'number');
  });

  await t.test('enforces strict API_CSP on API routes and APP_CSP on static frontend when built', async () => {
    const health = await fetch(base + '/api/health');
    assert.equal(health.status, 200);
    assertApiCsp(health.headers, 'GET /api/health');

    const authedRoot = await fetch(base + '/', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(authedRoot.status, 200);
    assert.ok((authedRoot.headers.get('content-type') ?? '').includes('application/json'));
    assertApiCsp(authedRoot.headers, 'GET / (Bearer API)');

    const queryRoot = await fetch(base + '/?token=' + token);
    assert.equal(queryRoot.status, 200);
    assert.ok((queryRoot.headers.get('content-type') ?? '').includes('application/json'));
    assertApiCsp(queryRoot.headers, 'GET /?token= (API)');

    const rootNoAuth = await fetch(base + '/');
    const contentType = rootNoAuth.headers.get('content-type') ?? '';
    if (rootNoAuth.status === 200 && contentType.includes('text/html')) {
      assertAppCsp(rootNoAuth.headers, 'GET / (static APP_CSP)', port);
    } else {
      assert.equal(rootNoAuth.status, 401);
      assertApiCsp(rootNoAuth.headers, 'GET / (401 without dist)');
    }
  });

  await t.test('GET /token enforces X-Land-Client, allowed Origin, and Sec-Fetch-Site edge cases', async () => {
    assert.equal((await fetch(base + '/token', {
      headers: { Origin: origin, 'X-Land-Client': '0' },
    })).status, 403);
    assert.equal((await fetch(base + '/token', {
      headers: { Origin: origin, 'X-Land-Client': '1', 'Sec-Fetch-Site': 'cross-site' },
    })).status, 403);
    assert.equal((await fetch(base + '/token', {
      headers: { 'X-Land-Client': '1' },
    })).status, 403);
    assert.equal((await fetch(base + '/token', {
      headers: { Origin: 'https://evil.example', 'X-Land-Client': '1' },
    })).status, 403);
    const sameOriginRes = await fetch(base + '/token', {
      headers: { 'X-Land-Client': '1', 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(sameOriginRes.status, 200);
    assert.equal(sameOriginRes.headers.get('cache-control'), 'no-store');
  });

  await t.test('authenticates WebSocket via Sec-WebSocket-Protocol and rejects invalid tokens', async (st) => {
    await expectWsRejection(wsBase + '/ws', 401, ['land.v1'], { origin: loopbackOrigin });
    await expectWsRejection(wsBase + '/ws', 401, ['land.v1', 'land-token.invalid'], { origin: loopbackOrigin });
    await expectWsRejection(wsBase + '/ws', 401, ['land.v1', 'land-token.'], { origin: loopbackOrigin });
    await expectWsRejection(wsBase + '/ws', 403, ['land.v1', `land-token.${token}`], { origin: 'https://evil.example' });
    await expectWsRejection(wsBase + '/api/health', 404, ['land.v1', `land-token.${token}`], { origin: loopbackOrigin });

    const ws = new WebSocket(wsBase + '/ws', ['land.v1', `land-token.${token}`], { origin: loopbackOrigin });
    st.after(() => ws.terminate());
    const received = await waitForInitialMessages(ws);
    assert.equal(ws.protocol, 'land.v1');
    for (const type of INITIAL_MESSAGE_TYPES) {
      assert.ok(received.has(type), `expected initial message "${type}"`);
    }
  });
});

test('LAND_ALLOWED_ORIGINS rejects wildcards, malformed entries, and paths while allowing exact origins', { timeout: 20_000 }, async (t) => {
  const validExtraOrigin = 'https://ok.example:8443';
  const { base } = await startIsolatedDaemon(t, {
    extraEnv: {
      LAND_ALLOWED_ORIGINS: [
        '*',
        'https://*.example.com',
        'ftp://example.com',
        'http://user:pass@localhost:9999',
        'http://path-rejected.example/app',
        'http://trailing-slash.example/',
        'not-a-url',
        'javascript:alert(1)',
        'http://default-port.example:80',
        validExtraOrigin,
      ].join(', '),
    },
  });

  await t.test('rejects bare wildcard, subdomains, invalid schemes, creds, paths, and malformed origins', async () => {
    const rejectedOrigins = [
      'https://random.example',
      'https://sub.example.com',
      'ftp://example.com',
      'http://localhost:9999',
      'http://user:pass@localhost:9999',
      'http://path-rejected.example',
      'http://trailing-slash.example',
      'http://default-port.example',
      'http://default-port.example:80',
      'null',
    ];

    for (const candidate of rejectedOrigins) {
      const res = await fetch(base + '/api/token', {
        method: 'POST',
        headers: { Origin: candidate, 'X-Land-Client': '1' },
      });
      assert.equal(res.status, 403, `expected 403 for rejected origin ${candidate}`);
    }

    const allowedRes = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { Origin: validExtraOrigin, 'X-Land-Client': '1' },
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), validExtraOrigin);
  });

  await t.test('rejects literal wildcard-subdomain origin https://*.example.com', async () => {
    const res = await fetch(base + '/api/token', {
      method: 'POST',
      headers: { Origin: 'https://*.example.com', 'X-Land-Client': '1' },
    });
    assert.equal(res.status, 403, 'expected 403 for literal wildcard-subdomain origin https://*.example.com');
  });
});

test('WebSocket enforces artifact.save protections, quotas.reset executor validation, and team.approve validation', { timeout: 25_000 }, async (t) => {
  const { base, wsBase, port } = await startIsolatedDaemon(t, { extraEnv: { FAKE_DELAY_MS: '50' } });
  const loopbackOrigin = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(base + '/api/token', {
    method: 'POST',
    headers: { Origin: loopbackOrigin, 'X-Land-Client': '1' },
  })).json() as { token: string };

  const ws = new WebSocket(wsBase + '/ws', ['land.v1', `land-token.${token}`], { origin: loopbackOrigin });
  t.after(() => ws.terminate());
  await waitForInitialMessages(ws);

  const unique = `${Date.now()}-${process.pid}`;
  const demoProjectDir = join(DEMO_WORKSPACE_ROOT, 'atlas-web');
  const safeArtifactName = `qa-artifact-${unique}.md`;
  const safeArtifactPath = join(demoProjectDir, safeArtifactName);
  t.after(async () => {
    await rm(safeArtifactPath, { force: true });
  });

  await t.test('artifact.save blocks .git/*, .env*, traversal, UNC/device paths, and invalid options', async () => {
    const taskReply = await sendAndWait<{ type: string; task?: { id: string }; message?: string }>(
      ws,
      {
        type: 'task.create',
        requestId: 'qa-create-task',
        task: {
          executor: 'claude',
          prompt: 'qa artifact security check',
          cwd: '/workspace/atlas-web',
          access: 'read',
          model: 'claude-sonnet-4-6',
        },
      },
      (msg) => msg.type === 'task' || (msg.type === 'task.rejected' && msg.requestId === 'qa-create-task'),
    );
    assert.equal(taskReply.type, 'task', `expected task created, got ${JSON.stringify(taskReply)}`);
    const taskId = taskReply.task!.id;

    const blockedPaths = [
      `.git/qa-config-${unique}`,
      `.GIT/qa-head-${unique}`,
      `sub/.git/hooks/qa-pre-commit-${unique}`,
      `.env`,
      `.env.qa-${unique}`,
      `.ENV.production`,
      `nested/.env`,
      `../qa-escape-${unique}.md`,
      `../../qa-outside-${unique}.md`,
      '\\\\server\\share\\artifact.md',
      '\\\\?\\C:\\Windows\\artifact.md',
      '.',
      'a'.repeat(401),
    ];

    for (let i = 0; i < blockedPaths.length; i++) {
      const target = blockedPaths[i];
      const reqId = `qa-art-bad-${i}`;
      const ack = await sendAndWait<{ type: string; ok: boolean; message?: string }>(
        ws,
        { type: 'artifact.save', requestId: reqId, taskId, path: target, format: 'md' },
        (msg) => msg.type === 'ack' && msg.requestId === reqId,
      );
      assert.equal(ack.ok, false, `expected artifact.save to reject path "${target}"`);
    }

    assert.equal(existsSync(join(demoProjectDir, '.git', `qa-config-${unique}`)), false);
    assert.equal(existsSync(join(demoProjectDir, `.env.qa-${unique}`)), false);
    assert.equal(existsSync(join(DEMO_WORKSPACE_ROOT, `qa-escape-${unique}.md`)), false);

    const badFormat = await sendAndWait<{ type: string; ok: boolean }>(
      ws,
      { type: 'artifact.save', requestId: 'qa-art-fmt', taskId, path: safeArtifactName, format: 'sh' },
      (msg) => msg.type === 'ack' && msg.requestId === 'qa-art-fmt',
    );
    assert.equal(badFormat.ok, false);

    const saved = await sendAndWait<{ type: string; path?: string; ok?: boolean }>(
      ws,
      { type: 'artifact.save', requestId: 'qa-art-ok', taskId, path: safeArtifactName, format: 'md' },
      (msg) => msg.type === 'ack' && msg.requestId === 'qa-art-ok',
    );
    assert.equal(saved.ok, true);
    assert.equal(existsSync(safeArtifactPath), true);
  });

  await t.test('quotas.reset rejects invalid executors and accepts valid or omitted executor', async () => {
    const invalidExecutors: unknown[] = ['nonexistent', '', 123, '__proto__', null, 'CLAUDE'];
    for (let i = 0; i < invalidExecutors.length; i++) {
      const reqId = `qa-quota-bad-${i}`;
      const ack = await sendAndWait<{ type: string; ok: boolean; message?: string }>(
        ws,
        { type: 'quotas.reset', requestId: reqId, executor: invalidExecutors[i] },
        (msg) => msg.type === 'ack' && msg.requestId === reqId,
      );
      assert.equal(ack.ok, false, `expected quotas.reset to reject executor ${JSON.stringify(invalidExecutors[i])}`);
      assert.equal(ack.message, 'Некорректный провайдер');
    }

    const validSingle = await sendAndWait<{ type: string; ok: boolean }>(
      ws,
      { type: 'quotas.reset', requestId: 'qa-quota-claude', executor: 'claude' },
      (msg) => msg.type === 'ack' && msg.requestId === 'qa-quota-claude',
    );
    assert.equal(validSingle.ok, true);

    const validAll = await sendAndWait<{ type: string; ok: boolean }>(
      ws,
      { type: 'quotas.reset', requestId: 'qa-quota-all' },
      (msg) => msg.type === 'ack' && msg.requestId === 'qa-quota-all',
    );
    assert.equal(validAll.ok, true);
  });

  await t.test('team.approve validates run id, note type, and run existence', async () => {
    const invalidIds: unknown[] = ['', '   ', 42, null, undefined];
    for (let i = 0; i < invalidIds.length; i++) {
      const reqId = `qa-approve-id-${i}`;
      const ack = await sendAndWait<{ type: string; ok: boolean; message?: string }>(
        ws,
        { type: 'team.approve', requestId: reqId, id: invalidIds[i] },
        (msg) => msg.type === 'ack' && msg.requestId === reqId,
      );
      assert.equal(ack.ok, false);
      assert.equal(ack.message, 'Некорректный идентификатор запуска');
    }

    const badNote = await sendAndWait<{ type: string; ok: boolean; message?: string }>(
      ws,
      { type: 'team.approve', requestId: 'qa-approve-note', id: 'run-1', note: 123 },
      (msg) => msg.type === 'ack' && msg.requestId === 'qa-approve-note',
    );
    assert.equal(badNote.ok, false);
    assert.equal(badNote.message, 'Некорректное примечание');

    const missingRun = await sendAndWait<{ type: string; ok: boolean; message?: string }>(
      ws,
      { type: 'team.approve', requestId: 'qa-approve-missing', id: 'missing-run-id', note: 'ok' },
      (msg) => msg.type === 'ack' && msg.requestId === 'qa-approve-missing',
    );
    assert.equal(missingRun.ok, false);
    assert.equal(missingRun.message, 'Запуск не найден');
  });
});

test('updates.busy guard blocks mutating task and team commands while updating', { timeout: 20_000 }, async (t) => {
  const { base, wsBase, port } = await startIsolatedDaemon(t, { extraEnv: { LAND_UPDATE_BOOTING: '1' } });
  const loopbackOrigin = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(base + '/api/token', {
    method: 'POST',
    headers: { Origin: loopbackOrigin, 'X-Land-Client': '1' },
  })).json() as { token: string };

  const ws = new WebSocket(wsBase + '/ws', ['land.v1', `land-token.${token}`], { origin: loopbackOrigin });
  t.after(() => ws.terminate());
  const updatesMsg = await new Promise<{ state?: { phase?: string } }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for updates state')), 5_000);
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { type: string; state?: { phase?: string } };
      if (msg.type === 'updates') {
        clearTimeout(timer);
        resolve(msg);
      }
    });
  });
  assert.equal(updatesMsg.state?.phase, 'switching');

  const expectedMsg = 'Офис обновляется. Дождитесь завершения';
  const ackBlocked = [
    { type: 'team.approve', requestId: 'busy-approve', id: 'any-run' },
    { type: 'team.resume', requestId: 'busy-resume', id: 'any-run' },
  ];
  for (const payload of ackBlocked) {
    const reply = await sendAndWait<{ type: string; ok: boolean; message?: string }>(
      ws,
      payload,
      (msg) => msg.type === 'ack' && msg.requestId === payload.requestId,
    );
    assert.equal(reply.ok, false);
    assert.equal(reply.message, expectedMsg);
  }

  const taskBlocked = [
    { type: 'task.create', requestId: 'busy-task', task: { prompt: 'x', cwd: '/workspace', executor: 'claude', access: 'read' } },
    { type: 'task.reply', requestId: 'busy-reply', taskId: 't1', prompt: 'x' },
    { type: 'team.create', requestId: 'busy-team', task: { prompt: 'x', cwd: '/workspace', executor: 'claude', access: 'read' } },
    { type: 'team.start', requestId: 'busy-start', run: { prompt: 'x', cwd: '/workspace', steps: [] } },
  ];
  for (const payload of taskBlocked) {
    const reply = await sendAndWait<{ type: string; message?: string }>(
      ws,
      payload,
      (msg) => msg.type === 'task.rejected' && msg.requestId === payload.requestId,
    );
    assert.equal(reply.message, expectedMsg);
  }
});

test('non-fake daemon enforces folders.list path guards and POST /hook UTF-8 byte cap and secret redaction', { timeout: 45_000 }, async (t) => {
  const { base, wsBase, port } = await startIsolatedDaemon(t, { fake: false });
  const loopbackOrigin = `http://127.0.0.1:${port}`;
  const { token } = await (await fetch(base + '/api/token', {
    method: 'POST',
    headers: { Origin: loopbackOrigin, 'X-Land-Client': '1' },
  })).json() as { token: string };

  await t.test('folders.list rejects forbidden, UNC, device, relative, null-byte, overlong, and .env paths', async (st) => {
    const tempWorkspace = await mkdtemp(join(tmpdir(), 'land-folders-'));
    const allowedSubdir = join(tempWorkspace, 'src');
    await mkdir(allowedSubdir, { recursive: true });
    await writeFile(join(tempWorkspace, '.env'), 'PLACEHOLDER=1\n');
    st.after(async () => {
      await rm(tempWorkspace, { recursive: true, force: true });
    });

    const ws = new WebSocket(wsBase + '/ws', ['land.v1', `land-token.${token}`], { origin: loopbackOrigin });
    st.after(() => ws.terminate());
    await waitForInitialMessages(ws);

    const forbiddenParent = process.platform === 'win32' ? 'C:\\Windows' : '/etc';
    const overlongPath = process.platform === 'win32'
      ? `C:\\${'a'.repeat(4097)}`
      : `/${'a'.repeat(4097)}`;
    const blocked = [
      '\\\\server\\share\\folder',
      '\\\\?\\C:\\Windows',
      '\\\\.\\pipe\\test',
      'relative/folder',
      `${tempWorkspace}\0evil`,
      overlongPath,
      join(homedir(), '.ssh'),
      forbiddenParent,
      join(tempWorkspace, '.env'),
    ];

    for (let i = 0; i < blocked.length; i++) {
      const reqId = `qa-folder-bad-${i}`;
      const reply = await sendAndWait<{ type: string; error?: string; folders?: string[] }>(
        ws,
        { type: 'folders.list', requestId: reqId, path: blocked[i] },
        (msg) => msg.type === 'folders' && msg.requestId === reqId,
      );
      assert.equal(typeof reply.error, 'string', `expected folders.list error for "${blocked[i]}"`);
      assert.equal(reply.folders, undefined);
    }

    const allowedReply = await sendAndWait<{ type: string; error?: string; folders?: string[]; path?: string }>(
      ws,
      { type: 'folders.list', requestId: 'qa-folder-ok', path: tempWorkspace },
      (msg) => msg.type === 'folders' && msg.requestId === 'qa-folder-ok',
    );
    assert.equal(allowedReply.error, undefined);
    assert.ok(Array.isArray(allowedReply.folders));
    assert.ok(allowedReply.folders.includes(allowedSubdir));

    if (process.platform === 'win32') {
      const driveReply = await sendAndWait<{ type: string; error?: string; folders?: string[] }>(
        ws,
        { type: 'folders.list', requestId: 'qa-folder-winroot', path: 'C:\\' },
        (msg) => msg.type === 'folders' && msg.requestId === 'qa-folder-winroot',
      );
      assert.equal(driveReply.error, undefined);
      assert.ok(Array.isArray(driveReply.folders));
      assert.equal(
        driveReply.folders.some((entry) => entry.toLowerCase() === 'c:\\windows'),
        false,
        'Windows drive root listing must filter out C:\\Windows',
      );
    }

    const badReqId = await sendAndWait<{ type: string; message?: string }>(
      ws,
      { type: 'folders.list', requestId: '', path: tempWorkspace },
      (msg) => msg.type === 'error',
    );
    assert.equal(badReqId.message, 'Некорректный идентификатор запроса');
  });

  await t.test('POST /hook enforces UTF-8 multi-byte cap over 256 KiB', async () => {
    // 150,000 Cyrillic chars is under 256 KiB in UTF-16 code units but 300,000 bytes in UTF-8.
    const multiByteChar = '\u044f';
    const multiBytePayload = JSON.stringify({ note: multiByteChar.repeat(150_000) });
    assert.ok(multiBytePayload.length < MAX_HOOK_BODY_BYTES);
    assert.ok(Buffer.byteLength(multiBytePayload, 'utf8') > MAX_HOOK_BODY_BYTES);
    const multiByteRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/hook',
      headers: { 'Content-Type': 'application/json' },
      body: multiBytePayload,
    });
    assert.equal(multiByteRes.status, 413);
  });

  await t.test('POST /hook accepts exact 256 KiB payload and rejects 1 byte over with 413', async () => {
    const exactPayload = ' '.repeat(MAX_HOOK_BODY_BYTES);
    assert.equal(Buffer.byteLength(exactPayload, 'utf8'), MAX_HOOK_BODY_BYTES);
    const exactRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/hook',
      headers: { 'Content-Type': 'application/json' },
      body: exactPayload,
    });
    assert.equal(exactRes.status, 204);

    const oneOverRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/hook',
      headers: { 'Content-Type': 'application/json' },
      body: ' '.repeat(MAX_HOOK_BODY_BYTES + 1),
    });
    assert.equal(oneOverRes.status, 413);
  });

  await t.test('POST /hook redacts secrets in cwd and message', async () => {
    // Construct synthetic secret-shaped values at runtime so static scanners do not flag fixtures.
    const fakeKey = 'sk-proj-' + 'Q'.repeat(24);
    const fakeBearerValue = 'Z'.repeat(24);
    const hookPayload = JSON.stringify({
      session_id: 'qa-hook-redact-1',
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
      cwd: `/tmp/${fakeKey}`,
      message: `Approve request with Bearer ${fakeBearerValue}`,
    });
    const redactRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/hook',
      headers: { 'Content-Type': 'application/json' },
      body: hookPayload,
    });
    assert.equal(redactRes.status, 204);

    const snapRes = await fetch(base + '/?token=' + token);
    assert.equal(snapRes.status, 200);
    const rawSnapshot = await snapRes.text();
    assert.equal(rawSnapshot.includes(fakeKey), false, 'snapshot must not leak API key from hook cwd');
    assert.equal(rawSnapshot.includes(fakeBearerValue), false, 'snapshot must not leak bearer token from hook message');
    assert.ok(rawSnapshot.includes('qa-hook-redact-1'), 'expected hook session to be recorded');
    assert.ok(rawSnapshot.includes(REDACTED_MARKER), 'expected redacted marker in snapshot');
  });
});
