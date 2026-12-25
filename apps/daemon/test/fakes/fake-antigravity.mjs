// A stand-in for `agy` (Antigravity CLI) in tests: no model, no network, no cost.

const VERSION = '2.0.0';
const DEFAULT_CONVERSATION_ID = '87654321-1234-4234-8234-123456789abc';
const MODELS_OUTPUT = 'gemini-2.5-pro\tGemini 2.5 Pro\ngemini-2.5-flash\tGemini 2.5 Flash\n';
const HELP_TEXT = [
  'Usage: agy [options] [command]',
  '',
  'Options:',
  '  --input-format <format>      Input format (stream-json)',
  '  --output-format <format>     Output format (stream-json)',
  '  --conversation <id>          Resume an existing conversation',
  '  --model <model>              Model identifier',
  '  --mode <mode>                Execution mode (plan, accept-edits)',
  '  -v, --version                Print version and exit',
  '  -h, --help                   Display help and exit',
  '',
  'Commands:',
  '  models                       List available models',
].join('\n');

const args = process.argv.slice(2);

if (args.includes('--version') || (args.length === 1 && args[0] === '-v')) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

if (args.includes('--help') || (args.length === 1 && args[0] === '-h')) {
  process.stdout.write(`${HELP_TEXT}\n`);
  process.exit(0);
}

if (args[0] === 'models') {
  process.stdout.write(MODELS_OUTPUT);
  process.exit(0);
}

let input = '';
for await (const chunk of process.stdin) input += chunk;

const delayMs = Number(process.env.FAKE_DELAY_MS ?? 0);
if (delayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

const prompt = JSON.parse(input.trim()).message.content;
const id = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : DEFAULT_CONVERSATION_ID;
process.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: id })}\n`);
const result = {
  conversation_id: id,
  status: 'SUCCESS',
  response: `${JSON.stringify({ args, prompt })}\n## Коллеге\nПроверено`,
};
process.stdout.write(JSON.stringify({ event: 'result', result }));
