import type { ConversationMeta, Task } from '@land/protocol';
import { icon } from './icons.ts';
import { esc, formatDateTime, providerLabel, safeHref } from './utils.ts';

const LIVE_STATUSES = new Set<Task['status']>(['starting', 'running', 'cancelling']);
const MAX_NESTING_DEPTH = 8;
const MAX_INLINE_DEPTH = 6;
const MAX_LANG_LENGTH = 32;
const MAX_LINK_PARENS = 16;
const MAX_LINK_LABEL_LEN = 2000;

const STATUS_LABELS: Record<Task['status'], string> = {
  starting: 'Запуск',
  running: 'Выполняется',
  cancelling: 'Отменяется',
  done: 'Готово',
  failed: 'Ошибка',
  cancelled: 'Отменено',
};

const ACCESS_LABELS: Record<Task['access'], string> = {
  read: 'Чтение',
  write: 'Запись',
};

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const HR_RE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const UL_RE = /^( *)([-*+])\s+(.*)$/;
const OL_RE = /^( *)(\d{1,9})([.)])\s+(.*)$/;
const TABLE_DELIM_CELL_RE = /^:?-+:?$/;
const LANG_CLASS_RE = /^[a-z0-9_+#.-]+$/;
const ALLOWED_PROTO_RE = /^(?:https?:|mailto:)/i;
const EXTERNAL_PROTO_RE = /^https?:/i;
const AUTOLINK_ANGLE_RE = /^<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>/i;
const BARE_URL_RE = /^(?:https?:\/\/[^\s<>"'`]+|mailto:[^\s<>"'`]+)/i;
const ESCAPABLE_RE = /[\\`*_{}[\]()#+\-.!~<>|]/;

type TableAlign = 'left' | 'center' | 'right' | null;

interface ListMarker {
  indent: number;
  ordered: boolean;
  start: number;
  content: string;
}

interface ParsedBlock {
  html: string;
  nextIndex: number;
}

export const isLive = (t: Task): boolean => LIVE_STATUSES.has(t.status);

export interface ConversationThread {
  id: string;
  title?: string;
  pinned?: boolean;
  turns: Task[];
}

/** Group by explicit continuation links, never by provider, title or folder. */
export function conversations(tasks: Task[], metaList: ConversationMeta[] = []): ConversationThread[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const metaMap = new Map(metaList.map((m) => [m.id, m]));
  const groups = new Map<string, Task[]>();

  for (const task of tasks) {
    let root = task;
    const seen = new Set<string>();
    while (root.continues && byId.has(root.continues) && !seen.has(root.id)) {
      seen.add(root.id);
      root = byId.get(root.continues)!;
    }
    // Even when an old parent has expired from retention, siblings stay together.
    const id = root.continues && !byId.has(root.continues) ? root.continues : root.id;
    const list = groups.get(id);
    if (list) {
      list.push(task);
    } else {
      groups.set(id, [task]);
    }
  }

  const threads: ConversationThread[] = [...groups].map(([id, turns]) => {
    const meta = metaMap.get(id);
    const sortedTurns = [...turns].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return {
      id,
      title: meta?.title,
      pinned: meta?.pinned ?? false,
      turns: sortedTurns,
    };
  });

  // Pinned at the top, then by latest turn time.
  return threads.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const aTime = a.turns.at(-1)?.createdAt ?? 0;
    const bTime = b.turns.at(-1)?.createdAt ?? 0;
    return bTime - aTime || a.id.localeCompare(b.id);
  });
}

function renderCodeBlock(rawLang: string, code: string): string {
  const firstToken = rawLang.trim().split(/\s+/)[0] ?? '';
  const truncated = firstToken.slice(0, MAX_LANG_LENGTH);
  const normalized = truncated.toLowerCase();
  const langClass = LANG_CLASS_RE.test(normalized) ? normalized : 'text';
  const langLabel = esc(truncated || 'text');
  return (
    `<div class="code-block">` +
    `<div class="code-head">` +
    `<span class="code-lang">${langLabel}</span>` +
    `<button type="button" class="copy-code-btn" data-copy-code aria-label="Копировать код">${icon('copy', 14)} Копировать</button>` +
    `</div>` +
    `<pre><code class="lang-${esc(langClass)}">${esc(code)}</code></pre>` +
    `</div>`
  );
}

function isClosingFence(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmedStart = line.replace(/^ {0,3}/, '');
  let count = 0;
  while (count < trimmedStart.length && trimmedStart[count] === fenceChar) count += 1;
  if (count < fenceLen) return false;
  for (let i = count; i < trimmedStart.length; i += 1) {
    if (!/\s/.test(trimmedStart[i])) return false;
  }
  return true;
}

function parseFencedCodeBlock(lines: string[], startIndex: number): ParsedBlock | null {
  const open = FENCE_OPEN_RE.exec(lines[startIndex]);
  if (!open) return null;

  const fence = open[1];
  const fenceChar = fence[0];
  const fenceLen = fence.length;
  const info = open[2];
  // In CommonMark, backtick fence info strings cannot contain backticks.
  if (fenceChar === '`' && info.includes('`')) return null;

  const codeLines: string[] = [];
  let i = startIndex + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (isClosingFence(line, fenceChar, fenceLen)) {
      i += 1;
      break;
    }
    codeLines.push(line);
    i += 1;
  }

  return {
    html: renderCodeBlock(info, codeLines.join('\n')),
    nextIndex: i,
  };
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !isEscapedAt(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string): TableAlign[] | null {
  if (!line.includes('|') && !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;

  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!TABLE_DELIM_CELL_RE.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) aligns.push('center');
    else if (right) aligns.push('right');
    else if (left) aligns.push('left');
    else aligns.push(null);
  }
  return aligns;
}

function alignAttr(align: TableAlign): string {
  if (align === 'center') return ' style="text-align:center"';
  if (align === 'right') return ' style="text-align:right"';
  if (align === 'left') return ' style="text-align:left"';
  return '';
}

function parseTable(lines: string[], startIndex: number): ParsedBlock | null {
  if (startIndex + 1 >= lines.length) return null;
  const headerLine = lines[startIndex];
  const delimLine = lines[startIndex + 1];
  if (!headerLine.includes('|')) return null;

  const aligns = parseTableDelimiter(delimLine);
  if (!aligns) return null;

  const headers = splitTableRow(headerLine);
  if (headers.length === 0 || headers.length !== aligns.length) return null;

  const theadCells = headers
    .map((cell, idx) => `<th${alignAttr(aligns[idx])}>${renderInline(cell)}</th>`)
    .join('');

  const bodyRows: string[] = [];
  let i = startIndex + 2;
  while (i < lines.length) {
    const rowLine = lines[i];
    if (!rowLine.trim() || !rowLine.includes('|')) break;
    if (isSpecialBlockStart(lines, i, true)) break;

    const rawCells = splitTableRow(rowLine);
    const tdCells: string[] = [];
    for (let col = 0; col < headers.length; col += 1) {
      tdCells.push(`<td${alignAttr(aligns[col])}>${renderInline(rawCells[col] ?? '')}</td>`);
    }
    bodyRows.push(`<tr>${tdCells.join('')}</tr>`);
    i += 1;
  }

  const tbody = bodyRows.length > 0 ? `<tbody>${bodyRows.join('')}</tbody>` : '';
  return {
    html: `<div class="md-table-wrap"><table class="md-table"><thead><tr>${theadCells}</tr></thead>${tbody}</table></div>`,
    nextIndex: i,
  };
}

function matchListMarker(line: string): ListMarker | null {
  const ul = UL_RE.exec(line);
  if (ul) {
    return { indent: ul[1].length, ordered: false, start: 1, content: ul[3] };
  }
  const ol = OL_RE.exec(line);
  if (ol) {
    const parsedStart = Number.parseInt(ol[2], 10);
    return {
      indent: ol[1].length,
      ordered: true,
      start: Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 1,
      content: ol[4],
    };
  }
  return null;
}

function parseList(lines: string[], startIndex: number, depth: number): ParsedBlock | null {
  const first = matchListMarker(lines[startIndex]);
  if (!first) return null;

  const baseIndent = first.indent;
  const ordered = first.ordered;
  const startNum = first.start;
  const items: string[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const marker = matchListMarker(lines[i]);
    if (!marker || marker.indent !== baseIndent || marker.ordered !== ordered) break;
    if (HR_RE.test(lines[i])) break;

    const itemLines: string[] = [marker.content];
    let hasBlockContent = false;
    i += 1;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        // Peek ahead: keep blank line only if next non-blank line continues this list item.
        let peek = i + 1;
        while (peek < lines.length && !lines[peek].trim()) peek += 1;
        if (peek >= lines.length) break;
        const nextLine = lines[peek];
        const nextLeading = countLeadingSpaces(nextLine);
        if (nextLeading <= baseIndent) break;
        itemLines.push('');
        hasBlockContent = true;
        i += 1;
        continue;
      }

      const leading = countLeadingSpaces(line);
      if (leading <= baseIndent) {
        const nextMarker = matchListMarker(line);
        if (nextMarker || isSpecialBlockStart(lines, i, false)) break;
        // Soft continuation line for the same item.
        itemLines.push(line.trim());
        i += 1;
        continue;
      }

      const stripped = line.slice(Math.min(leading, baseIndent + 2));
      if (
        matchListMarker(stripped) ||
        FENCE_OPEN_RE.test(stripped) ||
        BLOCKQUOTE_RE.test(stripped) ||
        HEADING_RE.test(stripped) ||
        HR_RE.test(stripped)
      ) {
        hasBlockContent = true;
      }
      itemLines.push(stripped);
      i += 1;
    }

    while (itemLines.length > 0 && !itemLines[itemLines.length - 1].trim()) {
      itemLines.pop();
    }

    if (depth >= MAX_NESTING_DEPTH) {
      items.push(`<li>${itemLines.map((l) => renderInline(l)).join('<br>')}</li>`);
    } else if (hasBlockContent) {
      items.push(`<li>${parseBlocks(itemLines, depth + 1)}</li>`);
    } else {
      items.push(`<li>${itemLines.map((l) => renderInline(l)).join('<br>')}</li>`);
    }
  }

  const tag = ordered ? 'ol' : 'ul';
  const startAttr = ordered && startNum !== 1 ? ` start="${startNum}"` : '';
  return {
    html: `<${tag} class="md-list"${startAttr}>${items.join('')}</${tag}>`,
    nextIndex: i,
  };
}

function parseBlockquote(lines: string[], startIndex: number, depth: number): ParsedBlock | null {
  if (!BLOCKQUOTE_RE.test(lines[startIndex])) return null;

  const innerLines: string[] = [];
  let i = startIndex;
  while (i < lines.length) {
    const match = BLOCKQUOTE_RE.exec(lines[i]);
    if (!match) break;
    innerLines.push(match[1]);
    i += 1;
  }

  const innerHtml =
    depth >= MAX_NESTING_DEPTH
      ? innerLines.map((l) => (l.trim() ? `<p>${renderInline(l)}</p>` : '')).join('')
      : parseBlocks(innerLines, depth + 1);

  return {
    html: `<blockquote class="md-quote">${innerHtml}</blockquote>`,
    nextIndex: i,
  };
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}

function isSpecialBlockStart(lines: string[], index: number, excludeTable: boolean): boolean {
  const line = lines[index];
  if (FENCE_OPEN_RE.test(line)) {
    const open = FENCE_OPEN_RE.exec(line)!;
    if (!(open[1][0] === '`' && open[2].includes('`'))) return true;
  }
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (matchListMarker(line)) return true;
  if (!excludeTable && index + 1 < lines.length && line.includes('|') && parseTableDelimiter(lines[index + 1])) {
    const headers = splitTableRow(line);
    const aligns = parseTableDelimiter(lines[index + 1]);
    if (aligns && headers.length === aligns.length) return true;
  }
  return false;
}

function parseBlocks(lines: string[], depth: number): string {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = parseFencedCodeBlock(lines, i);
    if (fence) {
      out.push(fence.html);
      i = fence.nextIndex;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      const tagLevel = Math.min(6, level + 2);
      out.push(`<h${tagLevel} class="md-h md-h${level}">${renderInline(heading[2].trim())}</h${tagLevel}>`);
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      out.push('<hr class="md-hr">');
      i += 1;
      continue;
    }

    const quote = parseBlockquote(lines, i, depth);
    if (quote) {
      out.push(quote.html);
      i = quote.nextIndex;
      continue;
    }

    const table = parseTable(lines, i);
    if (table) {
      out.push(table.html);
      i = table.nextIndex;
      continue;
    }

    const list = parseList(lines, i, depth);
    if (list) {
      out.push(list.html);
      i = list.nextIndex;
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isSpecialBlockStart(lines, i, false)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    out.push(`<p>${paraLines.map((l) => renderInline(l)).join('<br>')}</p>`);
  }

  return out.join('');
}

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

function safeLinkHref(raw: string): { href: string; external: boolean } | null {
  const checked = safeHref(raw);
  if (!checked || checked === '#') return null;
  const trimmed = checked.trim();
  if (!ALLOWED_PROTO_RE.test(trimmed)) return null;
  return { href: trimmed, external: EXTERNAL_PROTO_RE.test(trimmed) };
}

function renderAnchor(href: string, external: boolean, innerHtml: string): string {
  const attrs = external ? ' target="_blank" rel="noopener noreferrer"' : '';
  return `<a href="${esc(href)}"${attrs}>${innerHtml}</a>`;
}

function matchLinkAt(text: string, start: number): { label: string; url: string; end: number } | null {
  if (text[start] !== '[') return null;

  let bracketDepth = 1;
  let i = start + 1;
  const labelLimit = Math.min(text.length, start + 1 + MAX_LINK_LABEL_LEN);
  while (i < labelLimit && bracketDepth > 0) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const closeTick = findClosingBacktickRun(text, i);
      if (closeTick !== -1) {
        i = closeTick;
        continue;
      }
    }
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth -= 1;
    i += 1;
  }

  if (bracketDepth !== 0) return null;
  const labelEnd = i - 1;
  if (text[i] !== '(') return null;

  let urlStart = i + 1;
  while (urlStart < text.length && /\s/.test(text[urlStart])) urlStart += 1;
  if (urlStart >= text.length) return null;

  let parenDepth = 0;
  let urlEnd = urlStart;
  while (urlEnd < text.length) {
    const ch = text[urlEnd];
    if (ch === '\\' && urlEnd + 1 < text.length) {
      urlEnd += 2;
      continue;
    }
    if (ch === '(') {
      if (parenDepth >= MAX_LINK_PARENS) return null;
      parenDepth += 1;
    } else if (ch === ')') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
    } else if (/\s/.test(ch)) {
      break;
    }
    urlEnd += 1;
  }

  let closeIndex = urlEnd;
  while (closeIndex < text.length && /\s/.test(text[closeIndex])) closeIndex += 1;

  // Skip optional double- or single-quoted link title.
  if (closeIndex < text.length && (text[closeIndex] === '"' || text[closeIndex] === "'")) {
    const quote = text[closeIndex];
    closeIndex += 1;
    while (closeIndex < text.length && text[closeIndex] !== quote) {
      if (text[closeIndex] === '\\') closeIndex += 1;
      closeIndex += 1;
    }
    if (text[closeIndex] !== quote) return null;
    closeIndex += 1;
    while (closeIndex < text.length && /\s/.test(text[closeIndex])) closeIndex += 1;
  }

  if (text[closeIndex] !== ')') return null;

  return {
    label: text.slice(start + 1, labelEnd),
    url: text.slice(urlStart, urlEnd),
    end: closeIndex + 1,
  };
}

function findClosingBacktickRun(text: string, start: number): number {
  let runLen = 0;
  while (start + runLen < text.length && text[start + runLen] === '`') runLen += 1;
  let pos = start + runLen;
  while (pos < text.length) {
    const idx = text.indexOf('`', pos);
    if (idx === -1) return -1;
    let end = idx;
    while (end < text.length && text[end] === '`') end += 1;
    if (end - idx === runLen) return end;
    pos = end;
  }
  return -1;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' || last === ']') {
      const open = last === ')' ? '(' : '[';
      const openCount = url.split(open).length - 1;
      const closeCount = url.split(last).length - 1;
      if (closeCount > openCount) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function findClosingDelim(
  text: string,
  marker: string,
  from: number,
  noCloseFrom: Map<string, number>,
): number {
  const cachedMiss = noCloseFrom.get(marker);
  if (cachedMiss !== undefined && from >= cachedMiss) return -1;

  const isSingle = marker.length === 1;
  let pos = from;
  while (pos <= text.length - marker.length) {
    const idx = text.indexOf(marker, pos);
    if (idx === -1) {
      noCloseFrom.set(marker, Math.min(cachedMiss ?? Infinity, from));
      return -1;
    }
    if (isEscapedAt(text, idx)) {
      pos = idx + marker.length;
      continue;
    }
    // Avoid matching a single '*' or '_' against a double '**' / '__' marker.
    if (isSingle && text[idx + 1] === marker) {
      let runEnd = idx;
      while (runEnd < text.length && text[runEnd] === marker) runEnd += 1;
      pos = runEnd;
      continue;
    }
    if (isSingle && marker === '_' && isWordChar(text[idx + 1])) {
      pos = idx + 1;
      continue;
    }
    if (marker === '__' && isWordChar(text[idx + 2])) {
      pos = idx + 2;
      continue;
    }
    // Skip empty spans and leading whitespace right before closing delimiter.
    if (idx === from || /\s/.test(text[idx - 1])) {
      pos = idx + marker.length;
      continue;
    }
    return idx;
  }

  noCloseFrom.set(marker, Math.min(cachedMiss ?? Infinity, from));
  return -1;
}

function renderInline(text: string, depth = 0, allowLinks = true): string {
  if (!text) return '';
  if (depth >= MAX_INLINE_DEPTH) return esc(text);

  const noCloseFrom = new Map<string, number>();
  const noBacktickRunFrom = new Map<number, number>();
  let noBracketFrom = Infinity;
  let out = '';
  let plain = '';
  let i = 0;

  const flushPlain = (): void => {
    if (plain) {
      out += esc(plain);
      plain = '';
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE_RE.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    if (ch === '`') {
      let runLen = 0;
      while (i + runLen < text.length && text[i + runLen] === '`') runLen += 1;
      const missFrom = noBacktickRunFrom.get(runLen);
      if (missFrom === undefined || i < missFrom) {
        const closeEnd = findClosingBacktickRun(text, i);
        if (closeEnd !== -1) {
          flushPlain();
          let inner = text.slice(i + runLen, closeEnd - runLen);
          if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim().length > 0) {
            inner = inner.slice(1, -1);
          }
          out += `<code>${esc(inner)}</code>`;
          i = closeEnd;
          continue;
        }
        noBacktickRunFrom.set(runLen, Math.min(missFrom ?? Infinity, i));
      }
      plain += text.slice(i, i + runLen);
      i += runLen;
      continue;
    }

    if (allowLinks && ch === '<') {
      const rest = text.slice(i);
      const angleMatch = AUTOLINK_ANGLE_RE.exec(rest);
      if (angleMatch) {
        const safe = safeLinkHref(angleMatch[1]);
        if (safe) {
          flushPlain();
          out += renderAnchor(safe.href, safe.external, esc(angleMatch[1]));
          i += angleMatch[0].length;
          continue;
        }
      }
    }

    if (allowLinks && ch === '[' && i < noBracketFrom) {
      const link = matchLinkAt(text, i);
      if (link) {
        const safe = safeLinkHref(link.url);
        if (safe) {
          flushPlain();
          out += renderAnchor(safe.href, safe.external, renderInline(link.label, depth + 1, false));
          i = link.end;
          continue;
        }
        // Unsafe scheme (e.g. javascript:, data:, vbscript:): render as inert escaped text.
        plain += text.slice(i, link.end);
        i = link.end;
        continue;
      }
      if (text.indexOf('](', i + 1) === -1) {
        noBracketFrom = i;
      }
    }

    if (allowLinks && (ch === 'h' || ch === 'H' || ch === 'm' || ch === 'M')) {
      const prev = i > 0 ? text[i - 1] : undefined;
      if (prev === undefined || /[\s([{]/.test(prev)) {
        const bareMatch = BARE_URL_RE.exec(text.slice(i));
        if (bareMatch) {
          const url = trimTrailingUrlPunctuation(bareMatch[0]);
          const safe = safeLinkHref(url);
          if (safe) {
            flushPlain();
            out += renderAnchor(safe.href, safe.external, esc(url));
            i += url.length;
            continue;
          }
        }
      }
    }

    if (ch === '~' && text[i + 1] === '~' && text[i + 2] !== undefined && !/\s/.test(text[i + 2])) {
      const close = findClosingDelim(text, '~~', i + 2, noCloseFrom);
      if (close !== -1) {
        flushPlain();
        out += `<del>${renderInline(text.slice(i + 2, close), depth + 1, allowLinks)}</del>`;
        i = close + 2;
        continue;
      }
    }

    if (ch === '*' || ch === '_') {
      const prev = i > 0 ? text[i - 1] : undefined;
      const allowOpen = ch === '*' || !isWordChar(prev);
      if (allowOpen) {
        const triple = ch.repeat(3);
        const double = ch.repeat(2);

        if (text.startsWith(triple, i) && text[i + 3] !== undefined && !/\s/.test(text[i + 3])) {
          const close = findClosingDelim(text, triple, i + 3, noCloseFrom);
          if (close !== -1) {
            flushPlain();
            const inner = renderInline(text.slice(i + 3, close), depth + 1, allowLinks);
            out += `<strong><em>${inner}</em></strong>`;
            i = close + 3;
            continue;
          }
        }

        if (text.startsWith(double, i) && text[i + 2] !== undefined && !/\s/.test(text[i + 2])) {
          const close = findClosingDelim(text, double, i + 2, noCloseFrom);
          if (close !== -1) {
            flushPlain();
            out += `<strong>${renderInline(text.slice(i + 2, close), depth + 1, allowLinks)}</strong>`;
            i = close + 2;
            continue;
          }
        }

        if (text[i + 1] !== undefined && text[i + 1] !== ch && !/\s/.test(text[i + 1])) {
          const close = findClosingDelim(text, ch, i + 1, noCloseFrom);
          if (close !== -1) {
            flushPlain();
            out += `<em>${renderInline(text.slice(i + 1, close), depth + 1, allowLinks)}</em>`;
            i = close + 1;
            continue;
          }
        }
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return out;
}

/**
 * XSS-safe Markdown renderer for agent and user messages.
 * All raw HTML is always escaped to inert text; links are validated via safeHref.
 */
export function messageHtml(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const normalized = text.replace(/\u0000/g, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';

  const html = parseBlocks(normalized.split('\n'), 0);
  return html ? `<div class="md-body">${html}</div>` : '';
}

function wrapInlineCode(value: string): string {
  let longestRun = 0;
  let current = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '`') {
      current += 1;
      if (current > longestRun) longestRun = current;
    } else {
      current = 0;
    }
  }
  const fence = '`'.repeat(longestRun + 1);
  const needsPad = value.startsWith('`') || value.endsWith('`');
  return needsPad ? `${fence} ${value} ${fence}` : `${fence}${value}${fence}`;
}

function formatSizeSuffix(size?: number): string {
  return typeof size === 'number' && Number.isFinite(size) && size >= 0
    ? ` (полный размер: ${size} символов)`
    : '';
}

/** Export entire conversation history as a single Markdown string. */
export function exportConversationToMarkdown(thread: ConversationThread): string {
  const root = thread.turns[0];
  const title =
    thread.title?.trim() ||
    root?.prompt.trim().slice(0, 60).replace(/\s+/g, ' ') ||
    'Без названия';
  const createdLabel =
    root && Number.isFinite(root.createdAt) ? formatDateTime(root.createdAt) : 'неизвестно';

  const sections: string[] = [
    `# Разговор: ${title}`,
    '',
    `- **Идентификатор:** ${wrapInlineCode(thread.id)}`,
    `- **Проект:** ${wrapInlineCode(root?.cwd || 'не указан')}`,
    `- **Создан:** ${createdLabel}`,
    `- **Количество ходов:** ${thread.turns.length}`,
    '',
    '---',
    '',
  ];

  for (let i = 0; i < thread.turns.length; i += 1) {
    const t = thread.turns[i];
    const executorName = providerLabel(t.executor);
    const modelMeta = t.effort ? `${t.model}, ${t.effort}` : t.model;
    const statusLabel = STATUS_LABELS[t.status] ?? t.status;
    const accessLabel = ACCESS_LABELS[t.access] ?? t.access;
    const timeLabel = Number.isFinite(t.createdAt) ? formatDateTime(t.createdAt) : 'неизвестно';

    sections.push(`## Ход ${i + 1} (${executorName}, ${modelMeta})`);
    sections.push(`Статус: ${statusLabel}. Доступ: ${accessLabel}. Время: ${timeLabel}.`);
    sections.push('');
    sections.push('### Пользователь');
    sections.push('');
    sections.push(t.prompt);
    sections.push('');

    if (t.result) {
      sections.push(`### Исполнитель (${executorName})`);
      sections.push('');
      sections.push(t.result);
      sections.push('');
      if (t.resultTruncated) {
        sections.push(
          `> Примечание: ответ был сокращён при сохранении${formatSizeSuffix(t.resultSize)}.`,
        );
        sections.push('');
      }
    } else if (t.resultPreview) {
      sections.push(`### Исполнитель (${executorName})`);
      sections.push('');
      sections.push(t.resultPreview);
      sections.push('');
      sections.push(
        `> Примечание: сохранён только предварительный фрагмент ответа, полный текст не загружен${formatSizeSuffix(t.resultSize)}.`,
      );
      sections.push('');
    } else if (isLive(t)) {
      sections.push('Задача в процессе выполнения.');
      sections.push('');
    } else if (t.status === 'cancelled') {
      sections.push('Задача отменена до получения ответа.');
      sections.push('');
    } else {
      sections.push('Ответ отсутствует.');
      sections.push('');
    }

    sections.push('---');
    sections.push('');
  }

  return sections.join('\n');
}
