import { openSync, readSync, closeSync, statSync, fstatSync, type Stats } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const CHUNK_SIZE = 64 * 1024;
const READ_BUFFER = Buffer.allocUnsafe(CHUNK_SIZE);
const UTF8_BOM = 0xfeff;

/**
 * Incrementally reads complete JSON lines appended to a file. Agents append to
 * their transcripts while they work, so every poll only reads the new bytes;
 * a trailing partial line is kept until its newline arrives.
 */
export class JsonlTail {
  private offset = 0;
  private rest = '';
  private decoder = new StringDecoder('utf8');
  private ino: number | undefined;
  private dev: number | undefined;
  private atStart = true;

  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  private reset(): void {
    this.offset = 0;
    this.rest = '';
    this.decoder = new StringDecoder('utf8');
    this.ino = undefined;
    this.dev = undefined;
    this.atStart = true;
  }

  private isRotated(stat: Stats): boolean {
    if (this.ino !== undefined && stat.ino !== this.ino) return true;
    if (this.dev !== undefined && stat.dev !== this.dev) return true;
    return stat.size < this.offset;
  }

  /** Returns parsed records appended since the previous call. */
  read(): unknown[] {
    let stat: Stats;
    try {
      stat = statSync(this.path);
    } catch {
      return [];
    }
    if (!stat.isFile()) return [];

    if (this.isRotated(stat)) {
      this.reset();
    }
    if (stat.size === this.offset) {
      this.ino = stat.ino;
      this.dev = stat.dev;
      return [];
    }

    let fd: number;
    try {
      fd = openSync(this.path, 'r');
    } catch {
      return [];
    }

    const chunks: string[] = [];
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) return [];
      if (this.isRotated(fdStat)) {
        this.reset();
      }
      this.ino = fdStat.ino;
      this.dev = fdStat.dev;

      while (true) {
        const n = readSync(fd, READ_BUFFER, 0, CHUNK_SIZE, this.offset);
        if (n <= 0) break;
        this.offset += n;
        chunks.push(this.decoder.write(READ_BUFFER.subarray(0, n)));
      }
    } catch {
      // Transient read errors leave already-consumed chunks intact so offset and decoder stay aligned.
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on an invalidated descriptor.
      }
    }

    if (chunks.length === 0) return [];

    const text = this.rest + chunks.join('');
    const lines = text.split('\n');
    this.rest = lines.pop() ?? '';
    const out: unknown[] = [];
    for (const rawLine of lines) {
      let line = rawLine;
      if (this.atStart) {
        if (line.charCodeAt(0) === UTF8_BOM) line = line.slice(1);
        this.atStart = false;
      }
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // Ignore a corrupt line rather than losing the whole file.
      }
    }
    return out;
  }
}
