/**
 * Unified-diff parsing for review anchoring.
 *
 * Findings cite `file:line` on the new side of the diff, so this tracks the
 * new-file line numbers of each hunk (added + context lines) and lets the
 * pipeline check that a cited range is actually visible in the diff.
 */

export interface DiffHunk {
  readonly header: string;
  readonly text: string;
  /** Added + context lines, numbered on the new file. */
  readonly rightLines: ReadonlySet<number>;
}

export interface DiffFile {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed';
  readonly text: string;
  readonly hunks: ReadonlyArray<DiffHunk>;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

const FILE_HEADER = 'diff --git ';
const PATH_ESCAPES = new Map(Object.entries({ a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }));

/** Decode Git's C-style quoting. Octal escapes represent UTF-8 bytes, not characters. */
function decodePath(raw: string): string {
  if (!raw.startsWith('"')) return raw.includes('"') ? '' : raw;
  if (raw.length < 2 || !raw.endsWith('"')) return '';
  const bytes = Buffer.from(raw.slice(1, -1));
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 34) return ''; // Unescaped quote inside a quoted path.
    if (byte !== 92) {
      bytes[length++] = byte;
      continue;
    }
    const first = bytes[++i];
    const escape = PATH_ESCAPES.get(String.fromCharCode(first));
    if (escape !== undefined) {
      bytes[length++] = escape;
      continue;
    }
    const second = bytes[++i];
    const third = bytes[++i];
    if (!(first >= 48 && first <= 51 && second >= 48 && second <= 55 && third >= 48 && third <= 55)) return '';
    bytes[length++] = (first - 48) * 64 + (second - 48) * 8 + third - 48;
  }
  const decoded = bytes.subarray(0, length);
  const path = decoded.toString('utf8');
  // Do not silently turn undecodable bytes into a different path.
  return !path.includes('\0') && Buffer.from(path).equals(decoded) ? path : '';
}

function rightPath(raw: string): string {
  const path = decodePath(raw);
  return path.startsWith('b/') ? path.slice(2) : '';
}

/** Find the new-side path in linear time, including paths that contain spaces. */
function newPath(header: string): string {
  const raw = header.slice(FILE_HEADER.length);
  if (raw.startsWith('"a/')) {
    for (let i = 3; i < raw.length; i++) {
      if (raw[i] === '\\') i++;
      else if (raw[i] === '"') {
        return raw[i + 1] === ' ' && decodePath(raw.slice(0, i + 1)).length > 2 ? rightPath(raw.slice(i + 2)) : '';
      }
    }
    return '';
  }
  if (!raw.startsWith('a/')) return '';
  // Non-renames use the same name on both sides. Prefer that exact split if
  // the name itself contains ' b/'. Rename/copy metadata can refine the path.
  const middle = (raw.length - 1) / 2;
  if (Number.isInteger(middle) && raw.startsWith(' b/', middle) && raw.slice(2, middle) === raw.slice(middle + 3)) {
    return rightPath(raw.slice(middle + 1));
  }
  const quoted = raw.indexOf(' "b/');
  const at = quoted === -1 ? raw.lastIndexOf(' b/', raw.length - 4) : quoted;
  return at > 2 ? rightPath(raw.slice(at + 1)) : '';
}

/** Parse Git file sections, reporting whether any input could not be assigned a path. */
export function parseUnifiedDiffResult(diff: string): { files: ReadonlyArray<DiffFile>; unparsed: boolean } {
  const files: DiffFile[] = [];
  const lines = diff.split('\n');

  let path = '';
  let unparsed = false;
  let status: DiffFile['status'] = 'modified';
  let fileLines: string[] = [];
  let hunks: DiffHunk[] = [];
  let hunkHeader = '';
  let hunkLines: string[] = [];
  let hunkRight = new Set<number>();
  let rightCursor = 0;

  const flushHunk = () => {
    if (hunkHeader) {
      hunks.push({ header: hunkHeader, text: hunkLines.join('\n'), rightLines: hunkRight });
    }
    hunkHeader = '';
    hunkLines = [];
    hunkRight = new Set();
    rightCursor = 0;
  };
  const flushFile = () => {
    flushHunk();
    if (path) {
      files.push({ path, status, text: fileLines.join('\n'), hunks });
    } else if (fileLines.length > 0) {
      unparsed = true;
    }
    path = '';
    status = 'modified';
    fileLines = [];
    hunks = [];
  };

  for (const line of lines) {
    if (line.startsWith(FILE_HEADER)) {
      flushFile();
      path = newPath(line);
      fileLines = [line];
      continue;
    }
    if (fileLines.length === 0) {
      if (line.trim() !== '') unparsed = true;
      continue;
    }
    fileLines.push(line);

    if (hunkHeader || line.startsWith('@@')) {
      const match = line.match(HUNK_HEADER);
      if (match) {
        flushHunk();
        hunkHeader = line;
        hunkLines = [line];
        rightCursor = Number.parseInt(match[1], 10);
        continue;
      }
    }
    if (line.startsWith('new file mode')) {
      status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from')) {
      status = 'renamed';
      continue;
    }
    if (path && !hunkHeader && (line.startsWith('rename to ') || line.startsWith('copy to '))) {
      path = decodePath(line.slice(line.indexOf(' to ') + 4));
      continue;
    }
    if (path && !hunkHeader && line.startsWith('+++ ')) {
      const target = line.slice(4).split('\t', 1)[0];
      if (target === '/dev/null') status = 'deleted';
      else path = rightPath(target);
      continue;
    }
    if (!hunkHeader) {
      continue;
    }
    hunkLines.push(line);
    if (line.startsWith('+')) {
      hunkRight.add(rightCursor);
      rightCursor += 1;
    } else if (line.startsWith(' ')) {
      hunkRight.add(rightCursor);
      rightCursor += 1;
    } else if (line.startsWith('-')) {
      // removed line: no new-file number
    } else {
      // '\ No newline at end of file' and similar annotations
    }
  }
  flushFile();

  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), unparsed };
}

export function parseUnifiedDiff(diff: string): ReadonlyArray<DiffFile> {
  return parseUnifiedDiffResult(diff).files;
}

const NUMBER_WIDTH = 5;

/**
 * Prefix every new-side line (added or context) of a unified diff with its
 * new-file line number, so the model can cite lines without counting from
 * the hunk header. Removed lines get a blank gutter; headers are unchanged.
 * Numbering follows `parseUnifiedDiff`, so cited numbers match the anchors.
 */
export function numberDiffLines(diff: string): string {
  const blank = ' '.repeat(NUMBER_WIDTH);
  let cursor = 0;
  let inHunk = false;
  return diff
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ')) {
        inHunk = false;
        return line;
      }
      const header = line.match(HUNK_HEADER);
      if (header) {
        inHunk = true;
        cursor = Number.parseInt(header[1], 10);
        return line;
      }
      if (!inHunk) {
        return line;
      }
      if (line.startsWith('+') || line.startsWith(' ')) {
        return `${String(cursor++).padStart(NUMBER_WIDTH)} ${line}`;
      }
      if (line.startsWith('-')) {
        return `${blank} ${line}`;
      }
      return line;
    })
    .join('\n');
}

/** The single hunk whose right-side lines contain every line in [startLine, endLine], or null. */
export function findAnchorHunk(file: DiffFile, startLine: number, endLine: number): DiffHunk | null {
  if (startLine > endLine) {
    return null;
  }
  for (const hunk of file.hunks) {
    let all = true;
    for (let n = startLine; n <= endLine; n++) {
      if (!hunk.rightLines.has(n)) {
        all = false;
        break;
      }
    }
    if (all) {
      return hunk;
    }
  }
  return null;
}

/** Added + removed lines, excluding file headers. */
export function countChangedLines(files: ReadonlyArray<DiffFile>): number {
  let count = 0;
  for (const file of files) {
    for (const line of file.text.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) {
        continue;
      }
      if (line.startsWith('+') || line.startsWith('-')) {
        count += 1;
      }
    }
  }
  return count;
}
