import type { Activity, AgentState } from '@land/protocol';
import type { Store } from './store.ts';

interface DemoMember {
  readonly id: string;
  readonly title: string;
  readonly project: string;
  readonly model: string;
  readonly effort?: string;
  readonly source: AgentState['source'];
}

const CAST: readonly DemoMember[] = [
  { id: 'demo:1', title: 'Рефакторинг авторизации', project: 'api-server', model: 'claude-opus-4-7', effort: 'high', source: 'demo' },
  { id: 'demo:2', title: 'Лендинг для релиза', project: 'website', model: 'claude-sonnet-4-6', source: 'demo' },
  { id: 'demo:3', title: 'Починить нестабильные тесты', project: 'api-server', model: 'gpt-5.3-codex', effort: 'medium', source: 'demo' },
  { id: 'demo:4', title: 'Миграция базы данных', project: 'billing', model: 'gpt-5.4', effort: 'xhigh', source: 'demo' },
  { id: 'demo:5', title: 'Разбор требований', project: 'website', model: 'claude-haiku-4-5', source: 'demo' },
  { id: 'demo:6', title: 'Тексты для онбординга', project: 'website', model: 'claude-sonnet-4-6', source: 'demo' },
  { id: 'demo:7', title: 'Ночной прогон проверок', project: 'billing', model: 'o4-mini', effort: 'low', source: 'demo' },
  { id: 'demo:8', title: 'Поиск по логам', project: 'api-server', model: 'qwen2.5-coder:7b', source: 'ollama' },
  { id: 'demo:9', title: 'Прототип интерфейса', project: 'website', model: 'gemini-2.5-pro', source: 'antigravity' },
  { id: 'demo:10', title: 'Сводка по проекту', project: 'billing', model: 'gemini-2.5-pro', source: 'gemini' },
];

const STEPS: readonly [Activity, string][] = [
  ['think', 'Размышляет'],
  ['read', 'Читает auth.ts'],
  ['read', 'Ищет «useSession»'],
  ['write', 'Правит login.tsx'],
  ['bash', 'npm test'],
  ['web', 'Ищет документацию «oauth pkce»'],
  ['plan', 'Обновляет план'],
  ['talk', 'Ставит задачу: проверить типы'],
  ['wait', 'Ждёт разрешения: Bash'],
  ['idle', 'Ждёт следующую задачу'],
];

/** Fake agents that wander through every activity, for working on the office without real sessions. */
export function startDemo(store: Store): void {
  for (const c of CAST) store.update(c.id, { ...c, cwd: `~/dev/${c.project}`, activity: 'think', detail: 'Размышляет' });
  let n = 0;
  setInterval(() => {
    const c = CAST[Math.floor(Math.random() * CAST.length)];
    const [activity, detail] = STEPS[Math.floor(Math.random() * STEPS.length)];
    const now = Date.now();
    if (activity === 'idle') store.turnEnd(c.id, now);
    else if (activity === 'wait') store.waiting(c.id, detail, now);
    else store.tool(c.id, 'Demo', activity, detail, now);
    if (activity === 'bash' && Math.random() < 0.5) {
      // A test run that ends green or red after a few seconds.
      store.tool(c.id, 'Bash', 'bash', 'npm test', now, true);
      setTimeout(() => store.toolDone(c.id, Date.now(), Math.random() < 0.7), 4_000).unref();
    }
    if (activity === 'talk') {
      const sub = `${c.id}:sub${++n}`;
      const reviewer = Math.random() < 0.5;
      store.update(sub, {
        source: 'demo',
        parentId: c.id,
        title: reviewer ? 'Auto Review' : 'Сабагент: проверка типов',
        model: reviewer ? 'codex-auto-review' : c.model,
        role: reviewer ? 'reviewer' : 'worker',
        project: c.project,
        cwd: '',
      });
      store.tool(sub, 'Demo', 'read', 'Читает tsconfig.json', now);
      setTimeout(() => store.tool(sub, 'Demo', 'bash', 'tsc --noEmit', Date.now()), 6_000).unref();
      setTimeout(() => store.remove(sub), 14_000).unref();
    }
  }, 2_500).unref();
}
