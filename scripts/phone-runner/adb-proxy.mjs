// Copyright (c) 2025-2026 Pharos Team (team-ph4r0s): ghostoftheeleven, Johnny-Wickky
// SPDX-License-Identifier: GPL-3.0-or-later
// Original repository: https://github.com/team-ph4r0s/land.inc
// Support: https://app.lava.top/pharosteam
// Subject to GPLv3 Section 7(b) Additional Terms (see LICENSE and NOTICE).

import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { createConnection, isIP } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIND_HOST = '127.0.0.1';
const DEFAULT_PORT = 31280;
const ALLOWED_PORT = 443;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 3_000;
const MAX_HOSTNAME_LENGTH = 253;
const MAX_ACTIVE_TUNNELS = 64;

const HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const EXACT_ALLOWED_HOSTS = new Set([
  'github.com',
  'registry.npmjs.org',
  'nodejs.org',
  'cdn.playwright.dev',
  'ports.ubuntu.com',
]);

const WILDCARD_ALLOWED_SUFFIXES = [
  'github.com',
  'githubusercontent.com',
  'githubassets.com',
  'actions.githubusercontent.com',
  'blob.core.windows.net',
  'npmjs.org',
];

function parseArgs(argv) {
  let port = DEFAULT_PORT;
  let allowFakeIp = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') {
      const value = argv[i + 1];
      if (!value) {
        throw new Error('Missing value for --port');
      }
      port = parsePort(value);
      i += 1;
    } else if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length));
    } else if (arg === '--allow-fake-ip') {
      allowFakeIp = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { port, allowFakeIp };
}

function parsePort(raw) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid port: ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`Port out of range (1..65535): ${raw}`);
  }
  return value;
}

function normalizeHostname(rawHost) {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.startsWith('[') || trimmed.endsWith(']')) {
    return null;
  }
  const withoutTrailingDot = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  if (
    !withoutTrailingDot ||
    withoutTrailingDot.length > MAX_HOSTNAME_LENGTH ||
    (!withoutTrailingDot.includes('.') && withoutTrailingDot !== 'localhost')
  ) {
    return null;
  }
  if (!HOSTNAME_PATTERN.test(withoutTrailingDot)) {
    return null;
  }
  return withoutTrailingDot;
}

function parseConnectTarget(target) {
  if (typeof target !== 'string' || !target.length || target.length > MAX_HOSTNAME_LENGTH + 16) {
    return null;
  }
  if (target.startsWith('[')) {
    return null;
  }
  const colonIndex = target.lastIndexOf(':');
  if (colonIndex <= 0 || target.indexOf(':') !== colonIndex) {
    return null;
  }
  const rawHost = target.slice(0, colonIndex);
  const rawPort = target.slice(colonIndex + 1);
  if (!/^\d+$/.test(rawPort)) {
    return null;
  }
  const port = Number(rawPort);
  const host = normalizeHostname(rawHost);
  if (!host) {
    return null;
  }
  return { host, port };
}

function isAllowedHostname(hostname) {
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return false;
  }
  if (isIP(hostname) !== 0) {
    return false;
  }
  if (EXACT_ALLOWED_HOSTS.has(hostname)) {
    return true;
  }
  return WILDCARD_ALLOWED_SUFFIXES.some((suffix) => hostname.endsWith(`.${suffix}`));
}

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    octets.push(n);
  }
  return octets;
}

function isBlockedIpv4(ip, { allowFakeIp = false } = {}) {
  const octets = parseIpv4Octets(ip);
  if (!octets) {
    return true;
  }
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (!allowFakeIp && a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking / TUN fake-IP
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast (224.0.0.0/4) & reserved/broadcast (240.0.0.0/4)
  return false;
}

function expandIpv6(ip) {
  if (ip.includes('%')) {
    return null;
  }
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (working.includes('.')) {
    if (lastColon === -1) {
      return null;
    }
    const ipv4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) {
    return null;
  }
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return null;
  }
  const full = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (full.length !== 8) {
    return null;
  }
  const groups = [];
  for (const group of full) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return null;
    }
    groups.push(Number.parseInt(group, 16));
  }
  return groups;
}

function isBlockedIpv6(ip, options = {}) {
  const groups = expandIpv6(ip);
  if (!groups) {
    return true;
  }
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (allZeroPrefix6 && g6 === 0 && g7 === 0) return true; // ::/128 unspecified
  if (allZeroPrefix6 && g6 === 0 && g7 === 1) return true; // ::1/128 loopback
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const embedded = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
    return isBlockedIpv4(embedded, options); // ::ffff:0:0/96 IPv4-mapped
  }
  if (allZeroPrefix6) return true; // ::/96 deprecated IPv4-compatible
  if (g0 === 0x0064 && g1 === 0xff9b) return true; // NAT64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard
  if (g0 === 0x2001 && g1 === 0x0000) return true; // Teredo
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x2002) return true; // 6to4
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA private
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isBlockedIp(ip, options = {}) {
  const version = isIP(ip);
  if (version === 4) {
    return isBlockedIpv4(ip, options);
  }
  if (version === 6) {
    return isBlockedIpv6(ip, options);
  }
  return true;
}

function sendHttpError(socket, statusCode, reason, detail = '') {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  const body = detail ? `${statusCode} ${reason}: ${detail}\n` : `${statusCode} ${reason}\n`;
  socket.end(
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n' +
      '\r\n' +
      body,
  );
}

function createProxyServer({ allowFakeIp = false } = {}) {
  const activeSockets = new Set();

  const trackSocket = (socket) => {
    activeSockets.add(socket);
    socket.once('close', () => {
      activeSockets.delete(socket);
    });
  };

  const server = createServer((_req, res) => {
    const body = '403 Forbidden: only HTTPS CONNECT tunneling is allowed.\n';
    res.writeHead(403, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      Connection: 'close',
    });
    res.end(body);
  });

  server.maxConnections = MAX_ACTIVE_TUNNELS * 2;

  server.on('clientError', (_err, socket) => {
    if (!socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    if (activeSockets.size >= MAX_ACTIVE_TUNNELS * 2) {
      sendHttpError(clientSocket, 503, 'Service Unavailable', 'max active tunnels reached.');
      return;
    }
    trackSocket(clientSocket);
    let upstreamSocket = null;
    let connectTimer = null;
    let settled = false;

    const cleanup = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (upstreamSocket && !upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    };

    clientSocket.on('error', cleanup);
    clientSocket.once('timeout', cleanup);
    clientSocket.setTimeout(IDLE_TIMEOUT_MS);
    clientSocket.on('close', () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (upstreamSocket && !upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
    });

    const parsed = parseConnectTarget(req.url);
    if (!parsed) {
      sendHttpError(clientSocket, 400, 'Bad Request', 'invalid CONNECT target.');
      return;
    }
    if (parsed.port !== ALLOWED_PORT) {
      sendHttpError(clientSocket, 403, 'Forbidden', `only port ${ALLOWED_PORT} is allowed.`);
      return;
    }
    if (!isAllowedHostname(parsed.host)) {
      sendHttpError(clientSocket, 403, 'Forbidden', 'host is not in allowlist.');
      return;
    }

    let records;
    try {
      records = await lookup(parsed.host, { all: true, verbatim: true });
    } catch {
      sendHttpError(clientSocket, 502, 'Bad Gateway');
      return;
    }

    if (clientSocket.destroyed) {
      return;
    }

    if (!Array.isArray(records) || records.length === 0) {
      sendHttpError(clientSocket, 502, 'Bad Gateway');
      return;
    }

    if (records.some((entry) => isBlockedIp(entry.address, { allowFakeIp }))) {
      sendHttpError(clientSocket, 403, 'Forbidden');
      return;
    }

    const target = records.find((entry) => entry.family === 4) ?? records[0];

    upstreamSocket = createConnection({
      host: target.address,
      port: ALLOWED_PORT,
      family: target.family,
    });
    trackSocket(upstreamSocket);

    connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sendHttpError(clientSocket, 504, 'Gateway Timeout');
        if (upstreamSocket && !upstreamSocket.destroyed) {
          upstreamSocket.destroy();
        }
      }
    }, CONNECT_TIMEOUT_MS);

    const onUpstreamError = () => {
      if (!settled) {
        settled = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        sendHttpError(clientSocket, 502, 'Bad Gateway');
      } else {
        cleanup();
      }
    };
    upstreamSocket.once('error', onUpstreamError);

    upstreamSocket.once('connect', () => {
      if (settled || clientSocket.destroyed) {
        cleanup();
        return;
      }
      settled = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }

      upstreamSocket.removeListener('error', onUpstreamError);
      clientSocket.setTimeout(IDLE_TIMEOUT_MS);
      upstreamSocket.once('timeout', cleanup);
      upstreamSocket.setTimeout(IDLE_TIMEOUT_MS);
      upstreamSocket.on('error', cleanup);
      upstreamSocket.on('close', () => {
        if (!clientSocket.destroyed) {
          clientSocket.destroy();
        }
      });

      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
  });

  const destroyAllSockets = () => {
    for (const socket of activeSockets) {
      socket.destroy();
    }
    activeSockets.clear();
  };

  return { server, destroyAllSockets };
}

function main() {
  let config;
  try {
    config = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const { server, destroyAllSockets } = createProxyServer({ allowFakeIp: config.allowFakeIp });
  let shuttingDown = false;

  const shutdown = (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stdout.write(`adb-proxy received ${signal}, shutting down.\n`);
    const forceTimer = setTimeout(() => {
      destroyAllSockets();
      process.exit(0);
    }, SHUTDOWN_TIMEOUT_MS);
    forceTimer.unref();

    destroyAllSockets();
    server.closeAllConnections?.();
    server.close(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.on('error', (err) => {
    process.stderr.write(`adb-proxy error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });

  server.listen(config.port, BIND_HOST, () => {
    const modeNote = config.allowFakeIp ? ' (allow-fake-ip enabled)' : '';
    process.stdout.write(`adb-proxy listening on ${BIND_HOST}:${config.port}${modeNote}\n`);
  });
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();

if (isEntrypoint) {
  main();
}

export {
  ALLOWED_PORT,
  createProxyServer,
  isAllowedHostname,
  isBlockedIp,
  isBlockedIpv4,
  isBlockedIpv6,
  parseArgs,
  parseConnectTarget,
};
