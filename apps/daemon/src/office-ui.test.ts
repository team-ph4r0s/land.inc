import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXECUTOR_IDS, type ConversationMeta, type Executor, type Task } from '@land/protocol';
import {
  conversations,
  exportConversationToMarkdown,
  isLive,
  messageHtml,
} from '../../office/src/conversations.ts';
import {
  DONATION_URL,
  PROVIDER_META,
  REPO_URL,
  base,
  detectOs,
  esc,
  formatBytes,
  formatCountdown,
  formatDuration,
  formatTokens,
  osShortcutHint,
  providerLabel,
  providerShort,
  randomId,
  safeHref,
  type ClientOs,
} from '../../office/src/utils.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const OFFICE_DIR = resolve(HERE, '../../office');
const OFFICE_SRC_DIR = join(OFFICE_DIR, 'src');
const OFFICE_INDEX_PATH = join(OFFICE_DIR, 'index.html');

const FORBIDDEN_EMOJI_RE =
  /[\u2733\u25A6\u2699\u263E\u2600\u2922\u{1F680}\u{1F4E6}\u{1F4CC}\u{1F4C1}\u{1F4E5}]|\p{Extended_Pictographic}/gu;

const PROMO_SHOWCASE_ASSETS = [
  'docs/screenshots/hero-banner.png',
  'docs/screenshots/characters-cast.png',
  'docs/screenshots/character-styles.png',
] as const;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const OS_KEYS: readonly ClientOs[] = ['windows', 'macos', 'linux'];

function makeTask(overrides: Partial<Task> & { id: string; createdAt: number }): Task {
  return {
    prompt: `Prompt for ${overrides.id}`,
    cwd: '/workspace/project',
    executor: 'codex',
    model: 'default-model',
    access: 'read',
    status: 'done',
    ...overrides,
  };
}

function withStubbedProperty<T extends object, K extends PropertyKey>(
  target: T,
  key: K,
  value: unknown,
  fn: () => void,
): void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    enumerable: original?.enumerable ?? true,
    writable: true,
  });
  try {
    fn();
  } finally {
    if (original) {
      Object.defineProperty(target, key, original);
    } else {
      delete (target as Record<PropertyKey, unknown>)[key];
    }
  }
}

function officeTextFiles(): Array<{ name: string; content: string }> {
  const tsFiles = readdirSync(OFFICE_SRC_DIR)
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => ({
      name: `apps/office/src/${name}`,
      content: readFileSync(join(OFFICE_SRC_DIR, name), 'utf8'),
    }));

  return [
    { name: 'apps/office/index.html', content: readFileSync(OFFICE_INDEX_PATH, 'utf8') },
    ...tsFiles,
  ];
}

// --- utils.ts ---

test('esc escapes HTML special characters and nullish values', () => {
  assert.equal(esc(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(esc('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  assert.equal(esc("it's & fine"), 'it&#39;s &amp; fine');
  assert.equal(esc('Обычный текст 123'), 'Обычный текст 123');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(42), '42');
});

test('base handles POSIX, Windows, mixed separators, trailing slashes and empty string', () => {
  assert.equal(base(''), '');
  assert.equal(base('/'), '/');
  assert.equal(base('/a/b/c.ts'), 'c.ts');
  assert.equal(base('/a/b/folder/'), 'folder');
  assert.equal(base('C:\\Users\\demo\\project\\index.ts'), 'index.ts');
  assert.equal(base('C:\\Users\\demo\\project\\'), 'project');
  assert.equal(base('C:\\Users/demo\\mixed/file.txt'), 'file.txt');
  assert.equal(base('single.txt'), 'single.txt');
});

test('safeHref permits http, https, mailto and rejects unsafe or malformed URLs', () => {
  assert.equal(safeHref('https://example.com/path?a=1'), 'https://example.com/path?a=1');
  assert.equal(safeHref('  http://localhost:3000/test  '), 'http://localhost:3000/test');
  assert.equal(safeHref('mailto:support@example.com'), 'mailto:support@example.com');

  const rejected = [
    '',
    '   ',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'https://example.com/\u0000evil',
    'https://example.com/\nevil',
    'https://example.com/\revil',
    'https://example.com/\tevil',
    'https://example.com/\u007fevil',
    'mailto:',
    'relative/path',
    '//example.com/protocol-relative',
  ];
  for (const input of rejected) {
    assert.equal(safeHref(input), null, `expected safeHref(${JSON.stringify(input)}) to be null`);
  }
  assert.equal(safeHref(null as unknown as string), null);
});

test('randomId generates unique prefixed IDs with crypto.randomUUID and fallbacks', () => {
  const defaultId = randomId();
  assert.match(defaultId, /^id-.+/);

  const blankPrefixId = randomId('   ');
  assert.match(blankPrefixId, /^id-.+/);

  const ids = new Set(Array.from({ length: 50 }, () => randomId('task')));
  assert.equal(ids.size, 50);
  for (const id of ids) {
    assert.ok(id.startsWith('task-'));
  }

  // Fallback 1: crypto.randomUUID unavailable, getRandomValues still available.
  const currentCrypto = globalThis.crypto;
  const fallbackCrypto = {
    getRandomValues: (arr: Uint8Array) => currentCrypto.getRandomValues(arr),
    randomUUID: undefined,
  };
  withStubbedProperty(globalThis, 'crypto', fallbackCrypto, () => {
    const first = randomId('fb');
    const second = randomId('fb');
    assert.match(first, /^fb-[a-z0-9-]+$/);
    assert.match(second, /^fb-[a-z0-9-]+$/);
    assert.notEqual(first, second);
  });

  // Fallback 2: globalThis.crypto unavailable entirely.
  withStubbedProperty(globalThis, 'crypto', undefined, () => {
    const first = randomId('nocrypto');
    const second = randomId('nocrypto');
    assert.match(first, /^nocrypto-[a-z0-9-]+$/);
    assert.match(second, /^nocrypto-[a-z0-9-]+$/);
    assert.notEqual(first, second);
  });

  // Verify original crypto.randomUUID was restored cleanly.
  assert.equal(typeof globalThis.crypto.randomUUID, 'function');
});

test('detectOs identifies windows, macos and linux from userAgent and platform', () => {
  assert.equal(detectOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32'), 'windows');
  assert.equal(detectOs('', 'win64'), 'windows');
  assert.equal(detectOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', 'MacIntel'), 'macos');
  assert.equal(detectOs('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)', ''), 'macos');
  assert.equal(detectOs('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)', ''), 'macos');
  assert.equal(detectOs('', 'Darwin/23.0'), 'macos');
  assert.equal(detectOs('Darwin/23.0', ''), 'macos');
  assert.equal(detectOs('darwin', ''), 'macos');
  assert.notEqual(detectOs('', 'Darwin/23.0'), 'windows');
  assert.notEqual(detectOs('darwin', ''), 'windows');
  assert.equal(detectOs('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64'), 'linux');
  assert.equal(detectOs('Mozilla/5.0 (Android 14; Mobile)', ''), 'linux');
  assert.equal(detectOs('', ''), 'linux');
});

test('PROVIDER_META covers all 6 EXECUTOR_IDS with labels and install hints for all 3 OSes', () => {
  const expected: Executor[] = ['claude', 'codex', 'antigravity', 'gemini', 'ollama', 'devin'];
  assert.deepEqual([...EXECUTOR_IDS], expected);
  assert.deepEqual(Object.keys(PROVIDER_META).sort(), [...expected].sort());

  for (const id of EXECUTOR_IDS) {
    const meta = PROVIDER_META[id];
    assert.ok(meta, `missing metadata for ${id}`);
    assert.ok(meta.label.trim().length > 0, `empty label for ${id}`);
    assert.ok(meta.short.trim().length > 0, `empty short label for ${id}`);
    assert.equal(providerLabel(id), meta.label);
    assert.equal(providerShort(id), meta.short);

    for (const os of OS_KEYS) {
      const hint = meta.installHint[os];
      assert.equal(typeof hint, 'string', `missing ${os} install hint for ${id}`);
      assert.ok(hint.trim().length > 10, `too short ${os} install hint for ${id}`);
    }
  }

  assert.equal(providerLabel('unknown-exec' as Executor), 'unknown-exec');
  assert.equal(providerShort('unknown-exec' as Executor), 'unknown-exec');
});

test('canonical project URLs match repository constants', () => {
  assert.equal(DONATION_URL, 'https://app.lava.top/pharosteam');
  assert.equal(REPO_URL, 'https://github.com/team-ph4r0s/land.inc');
});

test('formatBytes formats zero, negative, non-finite and binary units in Russian', () => {
  assert.equal(formatBytes(0), '0 Б');
  assert.equal(formatBytes(-50), '0 Б');
  assert.equal(formatBytes(Number.NaN), '0 Б');
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), '0 Б');
  assert.equal(formatBytes(512), '512 Б');
  assert.equal(formatBytes(1024), '1 КБ');
  assert.equal(formatBytes(1536), '1.5 КБ');
  assert.equal(formatBytes(10 * 1024), '10 КБ');
  assert.equal(formatBytes(1024 ** 2), '1 МБ');
  assert.equal(formatBytes(2.5 * 1024 ** 3), '2.5 ГБ');
  assert.equal(formatBytes(3 * 1024 ** 4), '3 ТБ');
});

test('formatTokens, formatDuration and formatCountdown format limits cleanly', () => {
  assert.equal(formatTokens(undefined), '0');
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(850), '850');
  assert.equal(formatTokens(1_250), '1.3k');
  assert.equal(formatTokens(12_400), '12k');
  assert.equal(formatTokens(1_500_000), '1.5M');

  assert.equal(formatDuration(undefined), '');
  assert.equal(formatDuration(400), '<1 с');
  assert.equal(formatDuration(14_000), '14 с');
  assert.equal(formatDuration(125_000), '2 мин 5 с');
  assert.equal(formatDuration(3_720_000), '1 ч 2 мин');

  const now = 1_000_000;
  assert.equal(formatCountdown(now - 1000, now), '0 с');
  assert.equal(formatCountdown(now + 45_000, now), '45 с');
  assert.equal(formatCountdown(now + 125_000, now), '2 мин 5 с');
});

test('osShortcutHint adapts modifier label to macOS and non-macOS platforms', () => {
  assert.equal(osShortcutHint('   '), '');

  withStubbedProperty(
    globalThis,
    'navigator',
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', platform: 'MacIntel' },
    () => {
      assert.equal(osShortcutHint('K'), 'Cmd+K');
      assert.equal(osShortcutHint('mod+Enter'), 'Cmd+Enter');
      assert.equal(osShortcutHint('Shift+MOD+P'), 'Shift+Cmd+P');
    },
  );

  withStubbedProperty(
    globalThis,
    'navigator',
    { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' },
    () => {
      assert.equal(osShortcutHint('K'), 'Ctrl+K');
      assert.equal(osShortcutHint('mod+Enter'), 'Ctrl+Enter');
      assert.equal(osShortcutHint('Shift+MOD+P'), 'Shift+Ctrl+P');
    },
  );
});

// --- conversations.ts ---

test('messageHtml neutralizes XSS payloads and attribute breakouts', () => {
  const payloads = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<iframe src="https://evil.example"></iframe>',
    '<svg onload=alert(1)>',
    '"><script>alert(1)</script>',
    '![x](javascript:alert(1))',
    '[click](https://example.com/" onclick="alert(1))',
  ];

  for (const payload of payloads) {
    const html = messageHtml(payload);
    assert.ok(!/<script\b/i.test(html), `unescaped <script> for ${payload}`);
    assert.ok(!/<img\b/i.test(html), `unescaped <img> for ${payload}`);
    assert.ok(!/<iframe\b/i.test(html), `unescaped <iframe> for ${payload}`);
    assert.ok(!/<svg\b/i.test(html), `unescaped <svg> for ${payload}`);
    const tags = html.match(/<[^>]*>/g) ?? [];
    for (const tag of tags) {
      assert.ok(!/\bon[a-z]+\s*=/i.test(tag), `event handler attribute leaked in ${tag} for ${payload}`);
      assert.ok(
        !/\bhref\s*=\s*["']\s*(?:javascript|data|vbscript):/i.test(tag),
        `unsafe href leaked in ${tag} for ${payload}`,
      );
    }
  }

  assert.ok(messageHtml('<script>alert(1)</script>').includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(messageHtml('![x](javascript:alert(1))').includes('![x](javascript:alert(1))'));
});

test('messageHtml enforces safe link policies for http, https, mailto and unsafe schemes', () => {
  const httpsHtml = messageHtml('[Документация](https://example.com/docs?a=1&b=2)');
  assert.ok(
    httpsHtml.includes(
      '<a href="https://example.com/docs?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Документация</a>',
    ),
  );

  const mailHtml = messageHtml('[Почта](mailto:team@example.com)');
  assert.ok(mailHtml.includes('<a href="mailto:team@example.com">Почта</a>'));
  assert.ok(!mailHtml.includes('target="_blank"'));

  const angleMailHtml = messageHtml('<mailto:dev@example.com>');
  assert.ok(angleMailHtml.includes('<a href="mailto:dev@example.com">mailto:dev@example.com</a>'));
  assert.ok(!angleMailHtml.includes('target="_blank"'));

  const bareHtml = messageHtml('Смотрите https://example.com/guide.');
  assert.ok(
    bareHtml.includes(
      '<a href="https://example.com/guide" target="_blank" rel="noopener noreferrer">https://example.com/guide</a>.',
    ),
  );

  const unsafeInputs = [
    '[bad](javascript:alert(1))',
    '[bad](data:text/html,<script>alert(1)</script>)',
    '[bad](vbscript:msgbox(1))',
  ];
  for (const input of unsafeInputs) {
    const html = messageHtml(input);
    assert.ok(!html.includes('<a '), `unexpected anchor rendered for ${input}`);
  }
});

test('messageHtml renders fenced code blocks safely with copy buttons and sanitized languages', () => {
  const tsBlock = messageHtml('```ts\nconst a = 1 < 2;\n```');
  assert.ok(tsBlock.includes('<span class="code-lang">ts</span>'));
  assert.ok(tsBlock.includes('data-copy-code'));
  assert.ok(tsBlock.includes('<code class="lang-ts">const a = 1 &lt; 2;</code>'));

  const defaultLang = messageHtml('```\nplain\n```');
  assert.ok(defaultLang.includes('<span class="code-lang">text</span>'));
  assert.ok(defaultLang.includes('<code class="lang-text">plain</code>'));
  assert.ok(defaultLang.includes('data-copy-code'));

  const unclosed = messageHtml('~~~python\nprint("hi")\n<img src=x onerror=1>');
  assert.ok(unclosed.includes('<code class="lang-python">'));
  assert.ok(unclosed.includes('&lt;img src=x onerror=1&gt;'));
  assert.ok(!unclosed.includes('<img'));

  const evilLang = messageHtml('```js"><script>alert(1)</script>\ncode\n```');
  assert.ok(evilLang.includes('<code class="lang-text">code</code>'));
  assert.ok(!/<script\b/i.test(evilLang));
  assert.ok(evilLang.includes('&lt;script&gt;'));
});

test('messageHtml supports GFM tables, lists, blockquotes, inline code and headings', () => {
  const md = [
    '# Заголовок',
    '### Подзаголовок',
    '',
    'Абзац с `<b>кодом</b>`, **жирным**, *курсивом* и ~~зачёркнутым~~.',
    '',
    '> Цитата с `code`.',
    '',
    '| Имя | Значение | Выравнивание |',
    '| :--- | :---: | ---: |',
    '| alpha | `1|2` | ok |',
    '',
    '- первый',
    '- второй',
    '',
    '3. третий',
    '4. четвёртый',
    '',
    '---',
  ].join('\n');

  const html = messageHtml(md);
  assert.ok(html.includes('<h3 class="md-h md-h1">Заголовок</h3>'));
  assert.ok(html.includes('<h5 class="md-h md-h3">Подзаголовок</h5>'));
  assert.ok(html.includes('<code>&lt;b&gt;кодом&lt;/b&gt;</code>'));
  assert.ok(html.includes('<strong>жирным</strong>'));
  assert.ok(html.includes('<em>курсивом</em>'));
  assert.ok(html.includes('<del>зачёркнутым</del>'));
  assert.ok(html.includes('<blockquote class="md-quote"><p>Цитата с <code>code</code>.</p></blockquote>'));
  assert.ok(html.includes('<table class="md-table">'));
  assert.ok(html.includes('<th class="md-align-left">Имя</th>'));
  assert.ok(html.includes('<th class="md-align-center">Значение</th>'));
  assert.ok(html.includes('<th class="md-align-right">Выравнивание</th>'));
  assert.ok(html.includes('<code>1|2</code>'));
  assert.ok(html.includes('<ul class="md-list"><li>первый</li><li>второй</li></ul>'));
  assert.ok(html.includes('<ol class="md-list" start="3"><li>третий</li><li>четвёртый</li></ol>'));
  assert.ok(html.includes('<hr class="md-hr">'));
  assert.equal(messageHtml(''), '');
  assert.equal(messageHtml('   \n  '), '');
});

test('conversations groups continuation chains, applies pinning and custom titles', () => {
  const tasks: Task[] = [
    makeTask({ id: 't2', createdAt: 200, continues: 't1' }),
    makeTask({ id: 'solo', createdAt: 500 }),
    makeTask({ id: 't1', createdAt: 100 }),
    makeTask({ id: 't3', createdAt: 300, continues: 't2' }),
    makeTask({ id: 'orphan-b', createdAt: 410, continues: 'expired-root' }),
    makeTask({ id: 'orphan-a', createdAt: 400, continues: 'expired-root' }),
  ];

  const meta: ConversationMeta[] = [
    { id: 't1', title: 'Основной диалог', pinned: true },
    { id: 'solo', title: 'Черновик', pinned: false },
  ];

  const threads = conversations(tasks, meta);
  assert.deepEqual(
    threads.map((th) => ({
      id: th.id,
      title: th.title,
      pinned: th.pinned,
      turnIds: th.turns.map((t) => t.id),
    })),
    [
      { id: 't1', title: 'Основной диалог', pinned: true, turnIds: ['t1', 't2', 't3'] },
      { id: 'solo', title: 'Черновик', pinned: false, turnIds: ['solo'] },
      { id: 'expired-root', title: undefined, pinned: false, turnIds: ['orphan-a', 'orphan-b'] },
    ],
  );
});

test('isLive reflects only active task statuses', () => {
  assert.equal(isLive(makeTask({ id: 'a', createdAt: 1, status: 'starting' })), true);
  assert.equal(isLive(makeTask({ id: 'b', createdAt: 1, status: 'running' })), true);
  assert.equal(isLive(makeTask({ id: 'c', createdAt: 1, status: 'cancelling' })), true);
  assert.equal(isLive(makeTask({ id: 'd', createdAt: 1, status: 'done' })), false);
  assert.equal(isLive(makeTask({ id: 'e', createdAt: 1, status: 'failed' })), false);
  assert.equal(isLive(makeTask({ id: 'f', createdAt: 1, status: 'cancelled' })), false);
});

test('exportConversationToMarkdown covers all 6 providers and notes truncated results', () => {
  const turns: Task[] = EXECUTOR_IDS.map((executor, idx) =>
    makeTask({
      id: `turn-${idx + 1}`,
      createdAt: 1_700_000_000_000 + idx * 60_000,
      executor,
      model: `model-${executor}`,
      effort: idx === 0 ? 'high' : undefined,
      prompt: `Задача для ${executor}`,
      result: idx === 0 ? 'Укороченный ответ' : `Ответ от ${executor}`,
      resultTruncated: idx === 0,
      resultSize: idx === 0 ? 12000 : undefined,
    }),
  );

  turns.push(
    makeTask({
      id: 'turn-preview',
      createdAt: 1_700_000_600_000,
      executor: 'codex',
      prompt: 'Превью',
      resultPreview: 'Фрагмент ответа',
      resultSize: 9000,
    }),
    makeTask({
      id: 'turn-live',
      createdAt: 1_700_000_700_000,
      executor: 'claude',
      prompt: 'В работе',
      status: 'running',
    }),
    makeTask({
      id: 'turn-cancelled',
      createdAt: 1_700_000_800_000,
      executor: 'ollama',
      prompt: 'Отмена',
      status: 'cancelled',
    }),
    makeTask({
      id: 'turn-empty',
      createdAt: 1_700_000_900_000,
      executor: 'gemini',
      prompt: 'Пустой ответ',
      status: 'failed',
    }),
  );

  const md = exportConversationToMarkdown({
    id: 'conv`with`ticks',
    title: 'Проверка экспорта',
    pinned: false,
    turns,
  });

  assert.ok(md.includes('# Разговор: Проверка экспорта'));
  assert.ok(md.includes('``conv`with`ticks``'));
  assert.ok(md.includes(`- **Количество ходов:** ${turns.length}`));

  for (const executor of EXECUTOR_IDS) {
    assert.ok(md.includes(providerLabel(executor)), `missing label for ${executor}`);
  }

  assert.ok(md.includes('ответ был сокращён при сохранении (полный размер: 12000 символов)'));
  assert.ok(md.includes('сохранён только предварительный фрагмент ответа, полный текст не загружен (полный размер: 9000 символов)'));
  assert.ok(md.includes('Задача в процессе выполнения.'));
  assert.ok(md.includes('Задача отменена до получения ответа.'));
  assert.ok(md.includes('Ответ отсутствует.'));
});

// --- static UI and repository hygiene checks ---

test('office index.html includes darkreader-lock meta tag', () => {
  const html = readFileSync(OFFICE_INDEX_PATH, 'utf8');
  assert.match(html, /<meta\s+name=["']darkreader-lock["']\s*\/?>/i);
});

test('office html and ts sources contain zero emojis or dingbats', () => {
  const hits: string[] = [];
  for (const file of officeTextFiles()) {
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const matches = lines[i].match(FORBIDDEN_EMOJI_RE);
      if (matches) {
        hits.push(`${file.name}:${i + 1} (${matches.map((ch) => `U+${ch.codePointAt(0)?.toString(16).toUpperCase()}`).join(', ')})`);
      }
    }
  }

  assert.deepEqual(hits, []);
});

test('office html and ts sources contain zero deprecated headings or leaked pathOverride keys', () => {
  const bannedPhrases = [
    'ГОРОДСКОЙ КАМПУС',
    'ПЕРЕГОВОРКА 1.5',
    'МЕСТО ДЛЯ ХОРОШЕЙ РАБОТЫ',
    '100% (Идеально)',
    'В РЕАЛЬНОМ ВРЕМЕНИ',
    'ChatDev Anchor',
  ];

  // Detect pathOverride only if leaked into user-facing UI text or attributes,
  // while permitting valid TS property names like settings.providers[ex]?.pathOverride.
  const leakedPathOverridePatterns = [
    />[^<\n]*pathOverride[^<\n]*</i,
    /\b(?:placeholder|title|aria-label|alt)\s*=\s*["'][^"']*pathOverride[^"']*["']/i,
    /['"`][^'"`\n]*[А-Яа-яЁё][^'"`\n]*pathOverride[^'"`\n]*['"`]/,
    /['"`][^'"`\n]*pathOverride[^'"`\n]*[А-Яа-яЁё][^'"`\n]*['"`]/,
  ];

  const hits: string[] = [];
  for (const file of officeTextFiles()) {
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const phrase of bannedPhrases) {
        if (line.includes(phrase)) {
          hits.push(`${file.name}:${i + 1} contains banned phrase "${phrase}"`);
        }
      }
      for (const pattern of leakedPathOverridePatterns) {
        if (pattern.test(line)) {
          hits.push(`${file.name}:${i + 1} leaks pathOverride in UI string`);
        }
      }
    }
  }

  assert.deepEqual(hits, []);
});

test('repository licensing, attribution, version and hygiene invariants hold', () => {
  const licensePath = join(REPO_ROOT, 'LICENSE');
  assert.equal(existsSync(licensePath), true, 'LICENSE must exist in repo root');
  const license = readFileSync(licensePath, 'utf8');
  for (const required of [
    'GNU GENERAL PUBLIC LICENSE',
    'Version 3',
    'GPL-3.0-or-later',
    'Section 7(b)',
    'https://github.com/team-ph4r0s/land.inc',
    'https://app.lava.top/pharosteam',
  ]) {
    assert.ok(license.includes(required), `LICENSE missing required text: ${required}`);
  }

  const noticePath = join(REPO_ROOT, 'NOTICE');
  assert.equal(existsSync(noticePath), true, 'NOTICE must exist in repo root');
  const notice = readFileSync(noticePath, 'utf8');
  for (const required of [
    'ghostoftheeleven',
    'Johnny-Wickky',
    'team-ph4r0s',
    'https://app.lava.top/pharosteam',
  ]) {
    assert.ok(notice.includes(required), `NOTICE missing required text: ${required}`);
  }

  const readmePath = join(REPO_ROOT, 'README.md');
  assert.equal(existsSync(readmePath), true, 'README.md must exist in repo root');
  const readme = readFileSync(readmePath, 'utf8');
  for (const required of [
    'Copyright (c) 2025-2026 Pharos Team (team-ph4r0s)',
    'https://github.com/team-ph4r0s/land.inc',
    'ghostoftheeleven',
    'Johnny-Wickky',
    'https://app.lava.top/pharosteam',
    'GPL-3.0-or-later',
    'Section 7(b)',
  ]) {
    assert.ok(readme.includes(required), `README.md missing required text: ${required}`);
  }
  assert.doesNotMatch(readme, /img\.shields\.io\/badge\/[^\s)]*MIT/i, 'README.md must not contain an MIT badge');
  assert.doesNotMatch(readme, /\blicense[-\s:]*MIT\b/i, 'README.md must not declare MIT license');
  const readmeEmojiHits: string[] = [];
  const readmeLines = readme.split(/\r?\n/);
  for (let i = 0; i < readmeLines.length; i += 1) {
    const matches = readmeLines[i].match(FORBIDDEN_EMOJI_RE);
    if (matches) {
      readmeEmojiHits.push(
        `README.md:${i + 1} (${matches.map((ch) => `U+${ch.codePointAt(0)?.toString(16).toUpperCase()}`).join(', ')})`,
      );
    }
  }
  assert.deepEqual(readmeEmojiHits, [], `README.md must contain zero emojis or dingbats: ${readmeEmojiHits.join('; ')}`);

  const versionPath = join(REPO_ROOT, 'VERSION');
  assert.equal(existsSync(versionPath), true, 'VERSION must exist in repo root');
  assert.equal(readFileSync(versionPath, 'utf8').trim(), '2.0.0');

  const pkgPath = join(REPO_ROOT, 'package.json');
  assert.equal(existsSync(pkgPath), true, 'package.json must exist in repo root');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
  assert.equal(pkg.version, '2.0.0');
});

test('donation URL is defined in utils.ts and referenced in board.ts, settings.ts and updates.ts', () => {
  const utilsSrc = readFileSync(join(OFFICE_SRC_DIR, 'utils.ts'), 'utf8');
  assert.ok(utilsSrc.includes("https://app.lava.top/pharosteam"));

  for (const filename of ['board.ts', 'settings.ts', 'updates.ts']) {
    const src = readFileSync(join(OFFICE_SRC_DIR, filename), 'utf8');
    assert.ok(
      src.includes('DONATION_URL') || src.includes('https://app.lava.top/pharosteam'),
      `expected ${filename} to reference DONATION_URL`,
    );
  }
});

test('promo showcase assets exist on disk and are non-empty PNGs', () => {
  for (const relPath of PROMO_SHOWCASE_ASSETS) {
    const fullPath = join(REPO_ROOT, relPath);
    assert.equal(existsSync(fullPath), true, `missing promo showcase asset: ${relPath}`);
    const content = readFileSync(fullPath);
    assert.ok(content.length > PNG_SIGNATURE.length, `promo showcase asset is empty: ${relPath}`);
    assert.equal(
      content.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE),
      true,
      `promo showcase asset is not a valid PNG: ${relPath}`,
    );
  }
});

test('every docs/screenshots/*.png referenced in README.md exists on disk', () => {
  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  const referenced = new Set<string>();
  const extractors = [
    // Markdown image references: ![alt](./docs/screenshots/name.png "title")
    /!\[[^\]]*\]\(\s*(?:\.\/)?(docs\/screenshots\/[^)\s?#]+\.png)(?:[?#][^)\s]*)?(?:\s+["'][^"']*["'])?\s*\)/gi,
    // HTML image references: <img src="./docs/screenshots/name.png?v=1">
    /<img\b[^>]*\bsrc\s*=\s*["'](?:\.\/)?(docs\/screenshots\/[^"'?#]+\.png)(?:[?#][^"']*)?["']/gi,
    // Any other plain/inline references to docs/screenshots/*.png
    /\b(docs\/screenshots\/[A-Za-z0-9._-]+\.png)\b/gi,
  ];
  for (const pattern of extractors) {
    for (const match of readme.matchAll(pattern)) {
      if (match[1]) {
        referenced.add(match[1]);
      }
    }
  }
  const uniquePaths = [...referenced].sort();

  assert.ok(uniquePaths.length > 0, 'expected README.md to reference at least one screenshot');

  const missing = uniquePaths.filter((relPath) => !existsSync(join(REPO_ROOT, relPath)));
  assert.deepEqual(missing, [], `missing screenshot files referenced in README.md: ${missing.join(', ')}`);
});

test('apps/office/src/*.ts contain zero inline HTML style attributes', () => {
  const inlineStyleWidthRe = /\bstyle\s*=\s*(?:\\?["'])\s*width\s*:/i;
  const inlineStyleAttrRe = /(?<!\b(?:const|let|var)\s+)\bstyle\s*=\s*(?:\\?["'])/i;
  const tsFiles = readdirSync(OFFICE_SRC_DIR)
    .filter((name) => name.endsWith('.ts'))
    .sort();

  assert.ok(tsFiles.length > 0, 'expected at least one .ts file in apps/office/src');

  const hits: string[] = [];
  for (const name of tsFiles) {
    const lines = readFileSync(join(OFFICE_SRC_DIR, name), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (inlineStyleWidthRe.test(line)) {
        hits.push(`apps/office/src/${name}:${i + 1} contains inline style="width:..."`);
      } else if (inlineStyleAttrRe.test(line)) {
        hits.push(`apps/office/src/${name}:${i + 1} contains inline HTML style="..." attribute`);
      }
    }
  }

  assert.deepEqual(hits, []);
});

test('apps/office/src/meeting.ts keeps the pipeline builder empty by default', () => {
  const meetingSrc = readFileSync(join(OFFICE_SRC_DIR, 'meeting.ts'), 'utf8');
  assert.match(meetingSrc, /\bprivate\s+steps(?:\s*:\s*[^=]+)?\s*=\s*\[\s*\]/);
  assert.match(meetingSrc, /\bprivate\s+quickPlanner(?:\s*:\s*[^=]+)?\s*=\s*''/);
  assert.match(meetingSrc, /\bprivate\s+quickImplementer(?:\s*:\s*[^=]+)?\s*=\s*''/);
  assert.match(meetingSrc, /\bprivate\s+quickReviewer(?:\s*:\s*[^=]+)?\s*=\s*''/);
});
