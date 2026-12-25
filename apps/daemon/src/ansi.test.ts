import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cliFailure, cliFailureFromError, stripAnsi } from './ansi.ts';

test('stripAnsi removes CSI, OSC, and VT control sequences and normalizes newlines', () => {
  const raw = '\x1b]0;Window Title\x07\x1b[31mОшибка\x1b[0m\r\n'
    + '\x1b]8;;https://example.com\x1b\\ссылка\x1b]8;;\x1b\\\r'
    + '\x1b[2KГотово';
  assert.equal(stripAnsi(raw), 'Ошибка\nссылкаГотово');
});

test('stripAnsi preserves plain UTF-8 text verbatim', () => {
  assert.equal(stripAnsi('Привет, мир!\nСтрока 2'), 'Привет, мир!\nСтрока 2');
  assert.equal(stripAnsi(''), '');
});

test('cliFailure detects auth and signed-out errors with signedOut true', () => {
  const cases = [
    'Not logged in. Please run /login',
    '\x1b[31mError: Unauthorized (status: 401)\x1b[0m',
    'HTTP 403 Forbidden',
    'invalid_api_key provided',
    'Authentication failed: session has expired',
    'Login required to continue',
    'Пользователь не авторизован',
    'Пожалуйста, войдите в аккаунт',
    'Request failed with code 401',
  ];

  for (const sample of cases) {
    const result = cliFailure('claude', sample);
    assert.ok(result, `expected auth failure for: ${sample}`);
    assert.equal(result.ok, false);
    assert.equal(result.signedOut, true, `expected signedOut=true for: ${sample}`);
    assert.equal(result.text, 'CLI не авторизован: сессия авторизации истекла. Выполните claude login');
  }

  const fallback = cliFailure('   ', 'unauthorized');
  assert.equal(fallback?.signedOut, true);
  assert.equal(fallback?.text, 'CLI не авторизован: сессия авторизации истекла. Выполните cli login');
});

test('cliFailure classifies rate-limit errors without marking signedOut', () => {
  const cases = [
    'rate limit exceeded',
    'HTTP 429 Too Many Requests',
    'RESOURCE_EXHAUSTED: try again later',
    'quota exceeded for project',
    'insufficient_quota',
    'Your credit balance is too low',
    'Usage limit reached',
    'billing account inactive',
    'status: 429 retry attempt 401',
  ];

  for (const sample of cases) {
    const result = cliFailure('codex', sample);
    assert.ok(result, `expected rate-limit failure for: ${sample}`);
    assert.equal(result.ok, false);
    assert.notEqual(result.signedOut, true, `rate-limit must not set signedOut for: ${sample}`);
    assert.equal(result.text, 'Исчерпан лимит запросов');
  }
});

test('cliFailure classifies model-not-found errors without marking signedOut', () => {
  const cases = [
    'model_not_found: gpt-unknown',
    'Error: unknown model specified',
    'invalid model identifier',
    'unsupported model for this endpoint',
    'The model foo-bar does not exist',
    'Selected model is not available on your tier',
    'You do not have access to the model requested',
  ];

  for (const sample of cases) {
    const result = cliFailure('gemini', sample);
    assert.ok(result, `expected model-not-found failure for: ${sample}`);
    assert.equal(result.ok, false);
    assert.notEqual(result.signedOut, true, `model error must not set signedOut for: ${sample}`);
    assert.equal(result.text, 'Модель не найдена или недоступна для вашего аккаунта');
  }
});

test('cliFailure classifies context-length errors without marking signedOut', () => {
  const cases = [
    'context length exceeded',
    'maximum context length is 128000 tokens',
    'prompt is too long',
    'input is too long for this model',
    'too many tokens in request',
    'token limit exceeded',
    'exceeds the maximum number of tokens',
  ];

  for (const sample of cases) {
    const result = cliFailure('agy', sample);
    assert.ok(result, `expected context-length failure for: ${sample}`);
    assert.equal(result.ok, false);
    assert.notEqual(result.signedOut, true, `context error must not set signedOut for: ${sample}`);
    assert.equal(result.text, 'Превышено окно контекста модели');
  }
});

test('cliFailureFromError inspects error and stderr and returns undefined for empty or unclassified messages', () => {
  assert.equal(cliFailureFromError('claude', undefined, ''), undefined);
  assert.equal(cliFailureFromError('claude', '   ', undefined), undefined);
  assert.equal(cliFailureFromError('claude', 'ordinary output', 'minor warning'), undefined);

  const auth = cliFailureFromError('claude auth', undefined, '\x1b[33mPlease run /login\x1b[0m');
  assert.equal(auth?.ok, false);
  assert.equal(auth?.signedOut, true);
  assert.equal(auth?.text, 'CLI не авторизован: сессия авторизации истекла. Выполните claude auth login');

  const rate = cliFailureFromError('codex', '429 Too Many Requests', undefined);
  assert.equal(rate?.ok, false);
  assert.notEqual(rate?.signedOut, true);
  assert.equal(rate?.text, 'Исчерпан лимит запросов');

  const model = cliFailureFromError('gemini', 'unknown model', undefined);
  assert.equal(model?.text, 'Модель не найдена или недоступна для вашего аккаунта');

  const context = cliFailureFromError('agy', undefined, 'context window overflow');
  assert.equal(context?.text, 'Превышено окно контекста модели');
});

test('cliFailureFromError does not misclassify ENOENT spawn errors as signedOut', () => {
  // ENOENT / spawn failures are mapped to Russian launch errors in tasks.ts launchError(), not ansi.ts.
  const spawnResult = cliFailureFromError('claude', 'spawn claude ENOENT', undefined);
  assert.equal(spawnResult, undefined);

  const fileMissingResult = cliFailure('claude', 'ENOENT: no such file or directory');
  assert.equal(fileMissingResult, undefined);
});
