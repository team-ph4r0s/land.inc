import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readJson, writeJson, writeJsonAsync } from './json-store.ts';

const valid = (value: unknown): value is number[] => Array.isArray(value) && value.every(Number.isInteger);

interface State {
  version: number;
  label: string;
}

function isState(value: unknown): value is State {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.version === 'number' && Number.isInteger(entry.version) && typeof entry.label === 'string';
}

function tempFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes('.tmp'));
}

test('concurrent read/modify/write transactions preserve all entries and recover from a schema-invalid primary', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-json-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, 'data.json');
  await Promise.all(Array.from({ length: 24 }, (_, n) => new Promise<void>((done, reject) => setImmediate(() => {
    try {
      writeJson(file, [...(readJson(file, valid) ?? []), n], valid);
      done();
    } catch (error) { reject(error); }
  }))));
  const all = readJson(file, valid);
  assert.deepEqual(all, Array.from({ length: 24 }, (_, n) => n));
  writeFileSync(file, '{"unexpected":true}');
  assert.deepEqual(readJson(file, valid), all?.slice(0, -1));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), all?.slice(0, -1));
  writeFileSync(file, '{"interrupted":');
  assert.deepEqual(readJson(file, valid), all?.slice(0, -1));
  assert.throws(() => writeJson(file, ['wrong'] as unknown as number[], valid), /Некорректные/);
});

test('writeJson writes atomically with no leftover temp files and 0600 permissions', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-json-atomic-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const dir = join(root, 'nested', 'store');
  const file = join(dir, 'state.json');

  writeJson(file, { version: 1, label: 'first' }, isState);
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, label: 'first' });
  assert.equal(existsSync(`${file}.bak`), false);
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }

  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 0, label: 'legacy' }), 'utf8');
  writeJson(file, { version: 2, label: 'second' }, isState);
  assert.deepEqual(tempFiles(dir), []);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 2, label: 'second' });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 1, label: 'first' });
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(`${file}.bak`).mode & 0o777, 0o600);
  }
});

test('writeJson creates .bak only over a valid existing primary file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-json-bak-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const freshCorrupt = join(root, 'fresh.json');
  writeFileSync(freshCorrupt, '{not-json', 'utf8');
  writeJson(freshCorrupt, { version: 1, label: 'clean' }, isState);
  assert.deepEqual(JSON.parse(readFileSync(freshCorrupt, 'utf8')), { version: 1, label: 'clean' });
  assert.equal(existsSync(`${freshCorrupt}.bak`), false);

  const file = join(root, 'state.json');
  writeJson(file, { version: 1, label: 'v1' }, isState);
  writeJson(file, { version: 2, label: 'v2' }, isState);
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 1, label: 'v1' });

  writeFileSync(file, '{"version": 99', 'utf8');
  writeJson(file, { version: 3, label: 'v3' }, isState);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 3, label: 'v3' });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 1, label: 'v1' });

  writeFileSync(file, JSON.stringify({ version: 'wrong-type', label: 42 }), 'utf8');
  writeJson(file, { version: 4, label: 'v4' }, isState);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 4, label: 'v4' });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 1, label: 'v1' });
  assert.deepEqual(tempFiles(root), []);
});

test('readJson recovery precedence is primary > .bak > legacy .tmp', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-json-read-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const file = join(root, 'state.json');
  const bak = `${file}.bak`;
  const legacyTmp = `${file}.tmp`;

  writeFileSync(file, JSON.stringify({ version: 3, label: 'primary' }), 'utf8');
  writeFileSync(bak, JSON.stringify({ version: 2, label: 'bak' }), 'utf8');
  writeFileSync(legacyTmp, JSON.stringify({ version: 1, label: 'legacy' }), 'utf8');
  assert.deepEqual(readJson(file, isState), { version: 3, label: 'primary' });

  writeFileSync(file, '\uFEFF{"version":3,"label":"bom-primary"}', 'utf8');
  assert.deepEqual(readJson(file, isState), { version: 3, label: 'bom-primary' });

  writeFileSync(file, '{corrupt', 'utf8');
  assert.deepEqual(readJson(file, isState), { version: 2, label: 'bak' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 2, label: 'bak' });
  assert.equal(existsSync(legacyTmp), true);

  writeFileSync(file, JSON.stringify({ version: 'bad', label: 'schema-invalid' }), 'utf8');
  assert.deepEqual(readJson(file, isState), { version: 2, label: 'bak' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 2, label: 'bak' });

  rmSync(bak, { force: true });
  writeFileSync(file, '{corrupt-again', 'utf8');
  assert.deepEqual(readJson(file, isState), { version: 1, label: 'legacy' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, label: 'legacy' });
  assert.equal(existsSync(legacyTmp), false);

  writeFileSync(file, 'broken', 'utf8');
  writeFileSync(bak, 'also-broken', 'utf8');
  writeFileSync(legacyTmp, JSON.stringify({ version: 5, label: 'legacy-after-bad-bak' }), 'utf8');
  assert.deepEqual(readJson(file, isState), { version: 5, label: 'legacy-after-bad-bak' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 5, label: 'legacy-after-bad-bak' });
  assert.equal(existsSync(legacyTmp), false);

  writeFileSync(file, 'broken', 'utf8');
  writeFileSync(bak, 'broken', 'utf8');
  writeFileSync(legacyTmp, 'broken', 'utf8');
  assert.equal(readJson(file, isState), undefined);
});

test('writeJson and writeJsonAsync reject invalid data without altering existing files', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-json-invalid-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const file = join(root, 'state.json');
  writeJson(file, { version: 1, label: 'v1' }, isState);
  writeJson(file, { version: 2, label: 'v2' }, isState);

  const invalid = { version: 1.5, label: 'bad' } as unknown as State;
  assert.throws(() => writeJson(file, invalid, isState));
  await assert.rejects(() => writeJsonAsync(file, invalid, isState));

  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 2, label: 'v2' });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 1, label: 'v1' });
  assert.deepEqual(tempFiles(root), []);
});

test('writeJsonAsync round-trips cleanly, protects .bak, and handles sequential and concurrent writes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'land-json-async-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const dir = join(root, 'async-store');
  const file = join(dir, 'state.json');

  await writeJsonAsync(file, { version: 1, label: 'v1' }, isState);
  await writeJsonAsync(file, { version: 2, label: 'v2' }, isState);
  assert.deepEqual(readJson(file, isState), { version: 2, label: 'v2' });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 1, label: 'v1' });
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(`${file}.bak`).mode & 0o777, 0o600);
  }

  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 0, label: 'legacy' }), 'utf8');
  writeFileSync(file, '{corrupt-primary', 'utf8');
  await writeJsonAsync(file, { version: 3, label: 'v3' }, isState);
  assert.deepEqual(readJson(file, isState), { version: 3, label: 'v3' });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 1, label: 'v1' });
  assert.deepEqual(tempFiles(dir), []);

  for (let version = 1; version <= 15; version += 1) {
    await writeJsonAsync(file, { version, label: `seq-${version}` }, isState);
  }
  assert.deepEqual(readJson(file, isState), { version: 15, label: 'seq-15' });
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, 'utf8')), { version: 14, label: 'seq-14' });
  assert.deepEqual(tempFiles(dir), []);

  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      writeJsonAsync(file, { version: 100 + index, label: `conc-${index}` }, isState),
    ),
  );
  const finalState = readJson(file, isState);
  assert.ok(finalState !== undefined);
  assert.ok(finalState.version >= 100 && finalState.version < 112);
  const backupState = JSON.parse(readFileSync(`${file}.bak`, 'utf8')) as unknown;
  assert.ok(isState(backupState));
  assert.deepEqual(tempFiles(dir), []);
});
