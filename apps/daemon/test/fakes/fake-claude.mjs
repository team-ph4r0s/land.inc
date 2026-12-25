// A stand-in for `claude` in tests: no model, no network, no cost.
// It reads the prompt from stdin like `claude -p` and answers with what it was given,
// so tests can check the real command line the board built.
//
// Behaviour is chosen by markers in the prompt:
//   [fail]        exit 1 with an error on stderr
//   [signed-out]  print Claude's sign-in error and exit 1
//   [sleep]       stay alive (until killed), for cancel tests
//   [child]       start a sleeping grandchild first, like a CLI starting a shell
// `claude auth status` prints {"loggedIn":true} and exits 0, or {"loggedIn":false}
// and exits 1 when FAKE_CLAUDE_SIGNED_OUT=1 or FAKE_SIGNED_OUT=1.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const VERSION = '2.0.0';
const SIGNED_OUT_MESSAGE = 'Not logged in · Please run /login';
const HELP_TEXT = [
  'Usage: claude [options] [command]',
  '',
  'Options:',
  '  -p, --print                  Print response and exit',
  '  --output-format <format>     Output format (text, stream-json)',
  '  --model <model>              Model identifier',
  '  --permission-mode <mode>     Permission mode (plan, acceptEdits)',
  '  --effort <level>             Reasoning effort level',
  '  --session-id <uuid>          Session identifier',
  '  --resume <uuid>              Resume an existing session',
  '  -v, --version                Print version and exit',
  '  -h, --help                   Display help and exit',
  '',
  'Commands:',
  '  auth status                  Show authentication status',
].join('\n');

const args = process.argv.slice(2);
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const flag = (name) => {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  const prefix = `${name}=`;
  const eq = args.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
};

if (args.includes('--version') || (args.length === 1 && args[0] === '-v')) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

if (args.includes('--help') || (args.length === 1 && args[0] === '-h')) {
  process.stdout.write(`${HELP_TEXT}\n`);
  process.exit(0);
}

const envSignedOut = process.env.FAKE_CLAUDE_SIGNED_OUT === '1' || process.env.FAKE_SIGNED_OUT === '1';
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(`${JSON.stringify({ loggedIn: !envSignedOut })}\n`);
  process.exit(envSignedOut ? 1 : 0);
}

const isStreamJson = flag('--output-format') === 'stream-json';

let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  prompt += chunk;
});
// FAKE_DELAY_MS makes the answer take a while, so a UI can show the run in progress.
process.stdin.on('end', () => setTimeout(answer, Number(process.env.FAKE_DELAY_MS ?? 0)));

function answer() {
  if (prompt.includes('[child]')) spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  if (prompt.includes('[sleep]')) return setTimeout(() => {}, 60_000);
  if (process.env.FAKE_CLAUDE_SIGNED_OUT === '1' || prompt.includes('[signed-out]')) {
    if (isStreamJson) {
      emit({ type: 'result', subtype: 'error', is_error: true, result: SIGNED_OUT_MESSAGE });
      process.stderr.write(`${SIGNED_OUT_MESSAGE}\n`);
    } else {
      console.log(SIGNED_OUT_MESSAGE);
    }
    process.exit(1);
  }
  if (prompt.includes('[fail]')) {
    console.error('fake claude: boom');
    process.exit(1);
  }
  const mode = flag('--permission-mode');
  const fullText = `fake claude answer
ARGS ${JSON.stringify({ model: flag('--model'), mode, effort: flag('--effort'), session: flag('--session-id'), resume: flag('--resume'), print: args.includes('-p') })}
PROMPT_CHARS ${prompt.length}

## Коллеге
Сообщение от claude (${mode})`;

  if (!isStreamJson) {
    console.log(fullText);
    return;
  }

  const sessionId = flag('--resume') ?? flag('--session-id') ?? randomUUID();
  const splitAt = Math.max(1, Math.floor(fullText.length / 2));
  const chunks = fullText.length > 1 ? [fullText.slice(0, splitAt), fullText.slice(splitAt)] : [fullText];
  emit({ type: 'system', subtype: 'init', session_id: sessionId });
  for (const text of chunks) {
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  }
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: fullText }] } });
  emit({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: fullText });
}
