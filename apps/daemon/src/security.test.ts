import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, type ClientOptions } from 'ws';

const origin = 'http://localhost:5173';
const daemonEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const INITIAL_MESSAGE_TYPES = ['models:updated', 'agents', 'settings', 'conversations.meta'] as const;
const EXPECTED_DIAGNOSTICS_KEYS = ['host', 'node', 'origin', 'platform', 'port', 'sameOrigin', 'uptimeSec'] as const;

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

async function startIsolatedDaemon(t: TestContext): Promise<DaemonHandle> {
  const port = await reservePort();
  const landHome = await mkdtemp(join(tmpdir(), 'land-security-'));
  const daemon = spawn(process.execPath, [daemonEntry, '--fake-agents', '--no-real'], {
    env: {
      ...process.env,
      LAND_HOME: landHome,
      LAND_PORT: String(port),
      LAND_ALLOWED_ORIGINS: origin,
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
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: options.port,
      method: options.method ?? 'GET',
      path: options.path,
      headers: options.headers ?? {},
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.end();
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

function assertAppCsp(headers: Headers | IncomingHttpHeaders, label: string): void {
  const csp = headerValue(headers, 'content-security-policy');
  assert.ok(csp.includes("default-src 'self'"), `${label}: expected default-src 'self' in APP_CSP, got "${csp}"`);
  assert.ok(csp.includes("script-src 'self'"), `${label}: expected script-src 'self' in APP_CSP, got "${csp}"`);
  assert.ok(csp.includes("frame-ancestors 'none'"), `${label}: expected frame-ancestors 'none' in APP_CSP, got "${csp}"`);
  assert.ok(csp.includes("base-uri 'self'"), `${label}: expected base-uri 'self' in APP_CSP, got "${csp}"`);
  assert.ok(!csp.includes("'unsafe-eval'"), `${label}: APP_CSP must not allow unsafe-eval, got "${csp}"`);
  assert.ok(!/(?:default-src|script-src|object-src|base-uri)[^;]*\*/i.test(csp), `${label}: APP_CSP must not use wildcards in sensitive directives, got "${csp}"`);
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
      assertAppCsp(rootNoAuth.headers, 'GET / (static APP_CSP)');
    } else {
      assert.equal(rootNoAuth.status, 401);
      assertApiCsp(rootNoAuth.headers, 'GET / (401 without dist)');
    }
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
