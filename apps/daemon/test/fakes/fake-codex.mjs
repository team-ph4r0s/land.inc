// A stand-in for `codex exec --json` in tests: no model, no network, no cost.
// It reads the prompt from stdin (the `-` argument) and prints Codex-style JSONL events:
// thread.started, an intermediate and a final agent message, turn.completed.
//
// Behaviour is chosen by markers in the prompt:
//   [fail]         exit 1 with an error on stderr
//   [turn-failed]  report turn.failed and exit 1
//   [sleep]        stay alive (until killed), for cancel tests
//   [child]        start a sleeping grandchild first, like a CLI starting a shell
// `codex login status` prints "Logged in" and exits 0 unless FAKE_CODEX_SIGNED_OUT=1.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const VERSION = '2.0.0';
const HELP_TEXT = [
  'Usage: codex [options] [command]',
  '',
  'Options:',
  '  --json                 Emit JSONL events',
  '  --sandbox <mode>       Sandbox mode (read-only, workspace-write)',
  '  -C <dir>               Working directory',
  '  -m <model>             Model identifier',
  '  -c <key=value>         Config override',
  '  -v, --version          Print version and exit',
  '  -h, --help             Display help and exit',
  '',
  'Commands:',
  '  exec                   Run a task non-interactively',
  '  login status           Show authentication status',
].join('\n');

const args = process.argv.slice(2);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (args.includes('--version') || (args.length === 1 && args[0] === '-v')) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

if (args.includes('--help') || (args.length === 1 && args[0] === '-h')) {
  process.stdout.write(`${HELP_TEXT}\n`);
  process.exit(0);
}

if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.FAKE_CODEX_SIGNED_OUT === '1') {
    process.stdout.write('Not logged in\n');
    process.exit(1);
  }
  process.stdout.write('Logged in\n');
  process.exit(0);
}

const configs = args.flatMap((a, i) => (args[i - 1] === '-c' ? [a] : []));
const resumed = args[1] === 'resume' ? args[2] : undefined;
const sandbox = flag('--sandbox') ?? configs.find((c) => c.startsWith('sandbox_mode='))?.match(/"(.+)"/)?.[1];

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (prompt += d));
// FAKE_DELAY_MS makes the answer take a while, so a UI can show the run in progress.
process.stdin.on('end', () => setTimeout(answer, Number(process.env.FAKE_DELAY_MS ?? 0)));

function sanitizeCd(raw) {
  if (typeof raw !== 'string') return raw;
  const normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  const match = normalized.match(/(?:^|\/)land-demo-workspaces(?:\/(.*))?$/i);
  if (!match) return raw;
  return match[1] ? `/workspace/${match[1]}` : '/workspace';
}

function answer() {
  emit({ type: 'thread.started', thread_id: resumed ?? randomUUID() });
  if (prompt.includes('[child]')) spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  if (prompt.includes('[sleep]')) return setTimeout(() => {}, 60_000);
  if (prompt.includes('[fail]')) {
    console.error('fake codex: boom');
    process.exit(1);
  }
  if (prompt.includes('[turn-failed]')) {
    emit({ type: 'turn.failed', error: { message: 'fake codex: model refused' } });
    process.exit(1);
  }
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Смотрю проект…' } });
  const text = `fake codex answer
ARGS ${JSON.stringify({ exec: args[0], resume: resumed, json: args.includes('--json'), sandbox, cd: sanitizeCd(flag('-C')), model: flag('-m'), configs, stdin: args.at(-1) === '-' })}
PROMPT_CHARS ${prompt.length}

## Коллеге
Сообщение от codex (${sandbox})`;
  emit({ type: 'item.completed', item: { type: 'agent_message', text } });
  // The last line has no newline on purpose: the parser must still read it.
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: {} }));
}
