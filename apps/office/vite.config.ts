import { defineConfig } from 'vite';

const DEFAULT_DAEMON_PORT = 4317;
const DEFAULT_OFFICE_PORT = 5173;
const MIN_PORT = 1;
const MAX_PORT = 65535;

function parsePort(raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= MIN_PORT && parsed <= MAX_PORT
    ? parsed
    : fallback;
}

const daemonPort = parsePort(process.env.LAND_PORT, DEFAULT_DAEMON_PORT);
const officePort = parsePort(process.env.LAND_OFFICE_PORT, DEFAULT_OFFICE_PORT);

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: officePort,
    strictPort: true,
    proxy: {
      '/api': { target: `http://127.0.0.1:${daemonPort}`, changeOrigin: true },
      '/ws': { target: `ws://127.0.0.1:${daemonPort}`, ws: true, changeOrigin: true },
      '/health': { target: `http://127.0.0.1:${daemonPort}`, changeOrigin: true },
    },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 950,
    rollupOptions: {
      output: {
        manualChunks: {
          pixi: ['pixi.js', 'pixi.js/unsafe-eval'],
        },
      },
    },
  },
});
