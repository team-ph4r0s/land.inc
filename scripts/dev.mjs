// Stable launcher: the installed checkout is never overwritten during an update.
import { installedRoot, startOffice as fallbackStartOffice } from './supervisor.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const active = installedRoot(join(root, '.land-updates'), root);

let startOffice = fallbackStartOffice;

if (resolve(active) !== resolve(root)) {
  const supervisorPath = join(active, 'scripts/supervisor.mjs');
  try {
    const loaded = await import(pathToFileURL(supervisorPath).href);
    if (typeof loaded?.startOffice !== 'function') {
      throw new Error('модуль не экспортирует функцию startOffice');
    }
    startOffice = loaded.startOffice;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[land] Не удалось загрузить обновлённый модуль запуска (${supervisorPath}): ${reason}. Запускаем встроенную версию.`);
  }
}

await startOffice({ root });
