import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { JsonlTail } from './tail.ts';

const CHUNK_SIZE = 64 * 1024;
const REPLACEMENT_CHAR = '\uFFFD';

function createTempDir(t: TestContext, prefix = 'land-tail-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('handles missing file gracefully until created and waits for newline on partial lines', (t) => {
  const dir = createTempDir(t);
  const file = join(dir, 'transcript.jsonl');
  const tail = new JsonlTail(file);

  assert.deepEqual(tail.read(), []);
  assert.deepEqual(tail.read(), []);

  writeFileSync(file, '{"seq":1}\n{"seq":2}\n{"seq":3,"text":"par', 'utf8');
  assert.deepEqual(tail.read(), [{ seq: 1 }, { seq: 2 }]);
  assert.deepEqual(tail.read(), []);

  appendFileSync(file, 'tial"}\n', 'utf8');
  assert.deepEqual(tail.read(), [{ seq: 3, text: 'partial' }]);
  assert.deepEqual(tail.read(), []);
});

test('reads lines across chunks larger than 64 KB without dropping or duplicating records', (t) => {
  const dir = createTempDir(t);
  const file = join(dir, 'large.jsonl');
  const tail = new JsonlTail(file);

  const expected: Array<{ seq: number; body: string }> = [
    { seq: 0, body: 'a'.repeat(18_000) },
    { seq: 1, body: 'b'.repeat(25_000) },
    { seq: 2, body: 'c'.repeat(72_000) },
    { seq: 3, body: 'd'.repeat(24_000) },
    { seq: 4, body: 'e'.repeat(16_000) },
  ];

  const payload = expected.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
  assert.ok(Buffer.byteLength(payload, 'utf8') > CHUNK_SIZE * 2, 'payload must exceed two 64 KB chunks');

  writeFileSync(file, payload, 'utf8');
  const firstRead = tail.read();
  assert.deepEqual(firstRead, expected);
  assert.deepEqual(tail.read(), []);

  const appended = { seq: 5, body: 'f'.repeat(CHUNK_SIZE + 123) };
  const serializedAppended = JSON.stringify(appended) + '\n';
  const splitAt = Math.floor(serializedAppended.length / 2);
  appendFileSync(file, serializedAppended.slice(0, splitAt), 'utf8');
  assert.deepEqual(tail.read(), []);

  appendFileSync(file, serializedAppended.slice(splitAt), 'utf8');
  assert.deepEqual(tail.read(), [appended]);
  assert.deepEqual(tail.read(), []);
});

test('preserves multi-byte UTF-8 Cyrillic and CJK characters split across the 64 KB boundary', (t) => {
  const dir = createTempDir(t);

  const cases: Array<{ name: string; char: string; bytesBeforeBoundary: number }> = [
    { name: 'cyrillic-2byte-split-1-1', char: 'Ж', bytesBeforeBoundary: 1 },
    { name: 'cjk-3byte-split-1-2', char: '中', bytesBeforeBoundary: 1 },
    { name: 'cjk-3byte-split-2-1', char: '中', bytesBeforeBoundary: 2 },
  ];

  for (const tc of cases) {
    const file = join(dir, `${tc.name}.jsonl`);
    const prefix = '{"text":"';
    const prefixBytes = Buffer.byteLength(prefix, 'utf8');
    const padLength = CHUNK_SIZE - tc.bytesBeforeBoundary - prefixBytes;
    const expectedText = 'x'.repeat(padLength) + tc.char + 'конец-文';
    const line = JSON.stringify({ text: expectedText }) + '\n';
    const buf = Buffer.from(line, 'utf8');

    const charBytes = Buffer.from(tc.char, 'utf8');
    const charOffset = prefixBytes + padLength;
    assert.deepEqual(buf.subarray(charOffset, charOffset + charBytes.length), charBytes);
    assert.ok(charOffset < CHUNK_SIZE, 'character must start before the 64 KB boundary');
    assert.ok(charOffset + charBytes.length > CHUNK_SIZE, 'character must end after the 64 KB boundary');

    writeFileSync(file, buf);
    const tail = new JsonlTail(file);
    const records = tail.read();
    assert.equal(records.length, 1, `${tc.name}: expected 1 parsed record`);
    const parsed = records[0] as { text: string };
    assert.equal(parsed.text, expectedText, `${tc.name}: text must match verbatim`);
    assert.equal(parsed.text.includes(REPLACEMENT_CHAR), false, `${tc.name}: must not contain U+FFFD`);
  }
});

test('strips leading UTF-8 BOM cleanly on initial read and after reset', (t) => {
  const dir = createTempDir(t);
  const file = join(dir, 'bom.jsonl');
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);

  writeFileSync(file, Buffer.concat([bom, Buffer.from('{"n":1}\n{"n":2}\n', 'utf8')]));
  const tail = new JsonlTail(file);

  assert.deepEqual(tail.read(), [{ n: 1 }, { n: 2 }]);

  appendFileSync(file, '{"n":3}\n', 'utf8');
  assert.deepEqual(tail.read(), [{ n: 3 }]);

  truncateSync(file, 0);
  writeFileSync(file, Buffer.concat([bom, Buffer.from('{"n":10}\n', 'utf8')]));
  assert.deepEqual(tail.read(), [{ n: 10 }]);
});

test('detects truncation and file rotation cleanly and skips malformed lines', (t) => {
  const dir = createTempDir(t);
  const file = join(dir, 'rotate.jsonl');
  const tail = new JsonlTail(file);

  writeFileSync(
    file,
    '{"gen":1,"pad":"0123456789abcdef"}\nnot-json\n\n{"gen":1,"ok":true}\n',
    'utf8',
  );
  assert.deepEqual(tail.read(), [
    { gen: 1, pad: '0123456789abcdef' },
    { gen: 1, ok: true },
  ]);

  truncateSync(file, 0);
  writeFileSync(file, '{"gen":2}\n', 'utf8');
  assert.deepEqual(tail.read(), [{ gen: 2 }]);

  const replacement = join(dir, 'rotate.new.jsonl');
  writeFileSync(replacement, '{"gen":3,"note":"rotated-file-with-longer-content"}\n', 'utf8');
  renameSync(replacement, file);
  assert.deepEqual(tail.read(), [{ gen: 3, note: 'rotated-file-with-longer-content' }]);
  assert.deepEqual(tail.read(), []);
});
