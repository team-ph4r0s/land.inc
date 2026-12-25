import type { Access, Executor } from '@land/protocol';

export type ProviderKind = 'cli' | 'http';
export type PlatformKey = 'win32' | 'darwin' | 'linux';

export interface PlatformText {
  readonly win32: string;
  readonly darwin: string;
  readonly linux: string;
}

export interface ProviderMeta {
  readonly id: Executor;
  readonly displayName: string;
  readonly binaryName: string;
  readonly kind: ProviderKind;
  readonly docsUrl: string;
  readonly installHint: PlatformText;
  readonly loginHint: PlatformText;
  readonly accessHints: Readonly<Record<Access, string>>;
}

export interface ProviderHint {
  readonly id: Executor;
  readonly displayName: string;
  readonly binaryName: string;
  readonly kind: ProviderKind;
  readonly docsUrl: string;
  readonly platform: PlatformKey;
  readonly install: string;
  readonly login: string;
  readonly accessHints: Readonly<Record<Access, string>>;
}

function freezeMeta(meta: ProviderMeta): ProviderMeta {
  return Object.freeze({
    ...meta,
    installHint: Object.freeze({ ...meta.installHint }),
    loginHint: Object.freeze({ ...meta.loginHint }),
    accessHints: Object.freeze({ ...meta.accessHints }),
  });
}

function normalizePlatform(platform: NodeJS.Platform = process.platform): PlatformKey {
  if (platform === 'win32' || platform === 'darwin') return platform;
  return 'linux';
}

export const PROVIDER_META: Readonly<Record<Executor, ProviderMeta>> = Object.freeze({
  claude: freezeMeta({
    id: 'claude',
    displayName: 'Claude',
    binaryName: 'claude',
    kind: 'cli',
    docsUrl: 'https://code.claude.com/docs/en/setup',
    installHint: {
      win32: 'irm https://claude.ai/install.ps1 | iex',
      darwin: 'curl -fsSL https://claude.ai/install.sh | bash',
      linux: 'curl -fsSL https://claude.ai/install.sh | bash',
    },
    loginHint: {
      win32: 'claude auth login',
      darwin: 'claude auth login',
      linux: 'claude auth login',
    },
    accessHints: {
      read: 'Режим plan: правки файлов и команды этим режимом не разрешаются. Отдельной песочницы файловой системы нет.',
      write: 'Режим acceptEdits: правки файлов принимаются без подтверждения. Отдельной песочницы файловой системы нет.',
    },
  }),
  codex: freezeMeta({
    id: 'codex',
    displayName: 'Codex',
    binaryName: 'codex',
    kind: 'cli',
    docsUrl: 'https://developers.openai.com/codex/cli',
    installHint: {
      win32: 'npm install -g @openai/codex',
      darwin: 'npm install -g @openai/codex',
      linux: 'npm install -g @openai/codex',
    },
    loginHint: {
      win32: 'codex login',
      darwin: 'codex login',
      linux: 'codex login',
    },
    accessHints: {
      read: 'Песочница read-only: читает проект и отвечает, ничего не изменяя.',
      write: 'Песочница workspace-write: изменяет файлы только внутри папки проекта.',
    },
  }),
  antigravity: freezeMeta({
    id: 'antigravity',
    displayName: 'Antigravity',
    binaryName: 'agy',
    kind: 'cli',
    docsUrl: 'https://antigravity.google/docs/getting-started?tab=cli',
    installHint: {
      win32: 'irm https://antigravity.google/cli/install.ps1 | iex',
      darwin: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      linux: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    },
    loginHint: {
      win32: 'agy',
      darwin: 'agy',
      linux: 'agy',
    },
    accessHints: {
      read: 'Режим plan: собственные настройки и разрешения Antigravity продолжают действовать.',
      write: 'Режим accept-edits: правки файлов могут выполняться без подтверждения.',
    },
  }),
  gemini: freezeMeta({
    id: 'gemini',
    displayName: 'Gemini',
    binaryName: 'gemini',
    kind: 'cli',
    docsUrl: 'https://github.com/google-gemini/gemini-cli',
    installHint: {
      win32: 'npm install -g @google/gemini-cli',
      darwin: 'npm install -g @google/gemini-cli',
      linux: 'npm install -g @google/gemini-cli',
    },
    loginHint: {
      win32: 'Запустите gemini и войдите через аккаунт Google или задайте переменную среды GEMINI_API_KEY',
      darwin: 'Запустите gemini и войдите через аккаунт Google или задайте переменную среды GEMINI_API_KEY',
      linux: 'Запустите gemini и войдите через аккаунт Google или задайте переменную среды GEMINI_API_KEY',
    },
    accessHints: {
      read: 'Режим только чтения: читает проект и отвечает без изменения файлов.',
      write: 'Режим записи: может изменять файлы в папке проекта в рамках разрешений CLI.',
    },
  }),
  ollama: freezeMeta({
    id: 'ollama',
    displayName: 'Ollama',
    binaryName: 'ollama',
    kind: 'http',
    docsUrl: 'https://ollama.com/download',
    installHint: {
      win32: 'winget install Ollama.Ollama',
      darwin: 'brew install ollama',
      linux: 'curl -fsSL https://ollama.com/install.sh | sh',
    },
    loginHint: {
      win32: 'Вход в аккаунт не требуется. Запустите службу Ollama (ollama serve) и скачайте модель, например ollama pull qwen2.5-coder.',
      darwin: 'Вход в аккаунт не требуется. Запустите службу Ollama (ollama serve) и скачайте модель, например ollama pull qwen2.5-coder.',
      linux: 'Вход в аккаунт не требуется. Запустите службу Ollama (ollama serve) и скачайте модель, например ollama pull qwen2.5-coder.',
    },
    accessHints: {
      read: 'Локальный HTTP-сервер без доступа к файлам: работает только с текстом задачи.',
      write: 'Локальный HTTP-сервер без инструментов записи на диск: изменения возвращаются только в виде текста ответа.',
    },
  }),
  devin: freezeMeta({
    id: 'devin',
    displayName: 'Devin CLI (SWE-2.1)',
    binaryName: 'devin',
    kind: 'cli',
    docsUrl: 'https://docs.devin.ai',
    installHint: {
      win32: 'irm https://static.devin.ai/cli/setup.ps1 | iex',
      darwin: 'brew install --cask devin-cli',
      linux: 'curl -fsSL https://cli.devin.ai/install.sh | bash',
    },
    loginHint: {
      win32: 'devin auth login (или задайте переменную среды DEVIN_API_KEY)',
      darwin: 'devin auth login (или задайте переменную среды DEVIN_API_KEY)',
      linux: 'devin auth login (или задайте переменную среды DEVIN_API_KEY)',
    },
    accessHints: {
      read: 'Режим normal: чтение проекта и анализ без автоматической записи файлов.',
      write: 'Режим accept-edits: правки файлов применяются внутри папки проекта в рамках правил Devin CLI.',
    },
  }),
});

function getMeta(id: Executor): ProviderMeta {
  if (!Object.hasOwn(PROVIDER_META, id)) {
    throw new Error(`Неизвестный провайдер: ${String(id)}`);
  }
  return PROVIDER_META[id];
}

export function installCommandForPlatform(id: Executor, platform: NodeJS.Platform = process.platform): string {
  return getMeta(id).installHint[normalizePlatform(platform)];
}

export function getProviderHint(id: Executor, platform: NodeJS.Platform = process.platform): ProviderHint {
  const meta = getMeta(id);
  const key = normalizePlatform(platform);
  return Object.freeze({
    id: meta.id,
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    kind: meta.kind,
    docsUrl: meta.docsUrl,
    platform: key,
    install: meta.installHint[key],
    login: meta.loginHint[key],
    accessHints: meta.accessHints,
  });
}
