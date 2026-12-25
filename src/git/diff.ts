import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import type { DiffFile, DiffHunk } from '../types.js';
import { normalizePosixPath } from '../config.js';
import { resolveSafeRepoPath } from '../security/redact.js';

const MAX_BUFFER = 50 * 1024 * 1024;
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SAFE_GIT_DIFF_FLAGS = [
  '--unified=3',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/**
 * Single-pass C-escape + octal UTF-8 decoder for Git quoted paths (core.quotePath = true).
 */
export function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"')) || trimmed.length < 2) {
    return trimmed;
  }

  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (/[0-7]/.test(next)) {
        const oct = inner.slice(i + 1, i + 4);
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(parseInt(oct, 8));
          i += 3;
          continue;
        }
      }
      i += 1;
      if (next === 'n') bytes.push(0x0a);
      else if (next === 'r') bytes.push(0x0d);
      else if (next === 't') bytes.push(0x09);
      else if (next === 'b') bytes.push(0x08);
      else if (next === 'f') bytes.push(0x0c);
      else if (next === '"' || next === '\\') bytes.push(next.charCodeAt(0));
      else {
        for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
      }
    } else {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    }
  }

  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(rawPath: string): string {
  // Strip optional trailing tab/timestamp emitted by some diff tools on `---`/`+++` lines
  const clean = rawPath.replace(/\t.*$/, '').trim();
  const unquoted = unquoteGitPath(clean);
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) {
    return normalizePosixPath(unquoted.slice(2));
  }
  return normalizePosixPath(unquoted);
}

function parseDiffHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice('diff --git '.length);

  // Quoted tokens case: `"a/..." "b/..."` or mixed
  if (rest.includes('"')) {
    const tokens: string[] = [];
    let i = 0;
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === ' ') i++;
      if (i >= rest.length) break;

      if (rest[i] === '"') {
        let end = i + 1;
        while (end < rest.length) {
          if (rest[end] === '\\') {
            end += 2;
            continue;
          }
          if (rest[end] === '"') {
            end += 1;
            break;
          }
          end += 1;
        }
        tokens.push(rest.slice(i, end));
        i = end;
      } else {
        // Consume up to next ` b/` or ` "b/` or end
        const nextQuote = rest.indexOf(' "', i);
        const nextB = rest.indexOf(' b/', i);
        let end = rest.length;
        if (tokens.length === 0) {
          if (nextQuote !== -1 && (nextB === -1 || nextQuote < nextB)) end = nextQuote;
          else if (nextB !== -1) end = nextB;
        }
        tokens.push(rest.slice(i, end));
        i = end;
      }
    }
    if (tokens.length >= 2) {
      return {
        oldPath: stripDiffPrefix(tokens[0]!),
        newPath: stripDiffPrefix(tokens[1]!),
      };
    }
  }

  // Unquoted case (including paths with spaces!): `a/my file.ts b/my file.ts`
  if (rest.startsWith('a/')) {
    // Fast exact match when old and new paths are identical (most common)
    const half = Math.floor((rest.length - 1) / 2);
    if (rest[half] === ' ' && rest.slice(2, half) === rest.slice(half + 3) && rest.slice(half + 1, half + 3) === 'b/') {
      const p = normalizePosixPath(rest.slice(2, half));
      return { oldPath: p, newPath: p };
    }

    // Fallback: split on ` b/`
    const splitIdx = rest.indexOf(' b/');
    if (splitIdx !== -1) {
      return {
        oldPath: normalizePosixPath(rest.slice(2, splitIdx)),
        newPath: normalizePosixPath(rest.slice(splitIdx + 3)),
      };
    }
  }

  const parts = rest.split(' ');
  if (parts.length >= 2) {
    return {
      oldPath: stripDiffPrefix(parts[0]!),
      newPath: stripDiffPrefix(parts[1]!),
    };
  }
  return null;
}

export function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n');

  let currentFile: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of lines) {
    // Inside an active hunk body: ONLY parse hunk lines (+, -, ' ', \)
    // Prevents added/removed source lines starting with `+++ ` or `--- ` from hijacking parser state!
    if (currentHunk && (oldRemaining > 0 || newRemaining > 0)) {
      if (line.startsWith('+')) {
        const content = line.slice(1);
        currentHunk.addedLines.push({ lineNumber: newLine, content });
        currentFile!.addedLineNumbers.add(newLine);
        newLine += 1;
        newRemaining -= 1;
        continue;
      }
      if (line.startsWith('-')) {
        const content = line.slice(1);
        currentHunk.removedLines.push({ lineNumber: oldLine, content });
        currentFile!.removedLineNumbers.add(oldLine);
        oldLine += 1;
        oldRemaining -= 1;
        continue;
      }
      if (line.startsWith(' ')) {
        oldLine += 1;
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
        continue;
      }
      if (line.startsWith('\\')) {
        // `\ No newline at end of file`
        continue;
      }
      if (line === '') {
        // An empty context line whose space was cut off (`diff.suppressBlankEmpty`, or a trimmed patch file)
        oldLine += 1;
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
        continue;
      }
      // Unexpected line ends the current hunk cleanly and falls through to header handling
      currentHunk = null;
      oldRemaining = 0;
      newRemaining = 0;
    }

    if (line.startsWith('diff --git ')) {
      if (currentFile) {
        files.push(currentFile);
      }
      const parsed = parseDiffHeaderPaths(line);
      const path = parsed?.newPath ?? '';
      currentFile = {
        path,
        oldPath: parsed && parsed.oldPath !== parsed.newPath ? parsed.oldPath : undefined,
        status: 'modified',
        isBinary: false,
        hunks: [],
        addedLineNumbers: new Set<number>(),
        removedLineNumbers: new Set<number>(),
      };
      currentHunk = null;
      oldRemaining = 0;
      newRemaining = 0;
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith('new file mode ')) {
      currentFile.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      currentFile.status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ')) {
      currentFile.status = 'renamed';
      currentFile.oldPath = normalizePosixPath(unquoteGitPath(line.slice('rename from '.length)));
      continue;
    }
    if (line.startsWith('rename to ')) {
      currentFile.status = 'renamed';
      currentFile.path = normalizePosixPath(unquoteGitPath(line.slice('rename to '.length)));
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      currentFile.isBinary = true;
      const binMatch = /^Binary files (.+) and (.+) differ$/.exec(line);
      if (binMatch) {
        const left = binMatch[1]!.trim();
        const right = binMatch[2]!.trim();
        if (right !== '/dev/null') {
          currentFile.path = stripDiffPrefix(right);
        } else if (left !== '/dev/null') {
          currentFile.path = stripDiffPrefix(left);
          currentFile.status = 'deleted';
        }
      }
      continue;
    }
    if (line.startsWith('--- ')) {
      const target = line.slice(4).replace(/\t.*$/, '').trim();
      if (target === '/dev/null') {
        currentFile.status = 'added';
      } else {
        const oldP = stripDiffPrefix(target);
        if (currentFile.status === 'deleted') {
          currentFile.path = oldP;
          currentFile.oldPath = undefined;
        } else if (currentFile.status === 'renamed') {
          currentFile.oldPath = oldP;
        }
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).replace(/\t.*$/, '').trim();
      if (target === '/dev/null') {
        currentFile.status = 'deleted';
      } else {
        currentFile.path = stripDiffPrefix(target);
      }
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1]);
      const oldLines = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newLines = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;

      currentHunk = {
        oldStart,
        oldLines,
        newStart,
        newLines,
        addedLines: [],
        removedLines: [],
      };
      currentFile.hunks.push(currentHunk);
      oldLine = oldStart;
      newLine = newStart;
      oldRemaining = oldLines;
      newRemaining = newLines;
    }
  }

  if (currentFile) {
    files.push(currentFile);
  }

  return files.filter((f) => f.path.length > 0);
}

export function assertSafeGitRef(ref: string, label = 'git ref'): string {
  const trimmed = ref.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('-') ||
    /[\s\0\r\n]/.test(trimmed) ||
    trimmed.includes('..')
  ) {
    throw new Error(`Invalid ${label}: "${ref}"`);
  }
  return trimmed;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Root of the repository that holds `cwd`, and `cwd` inside it, or `null` when there is no repository. */
export function locateInRepo(cwd: string): { root: string; folder: string } | null {
  try {
    const root = runGit(cwd, ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, '');
    const folder = runGit(cwd, ['rev-parse', '--show-prefix']).replace(/\/?\r?\n$/, '');
    return root ? { root, folder } : null;
  } catch {
    return null;
  }
}

function assertGitRepository(cwd: string): void {
  if (!existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  try {
    const out = runGit(cwd, ['rev-parse', '--is-inside-work-tree']).trim();
    if (out !== 'true') {
      throw new Error(`Not inside a git working tree: ${cwd}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Not inside')) throw err;
    throw new Error(`Not a git repository: ${cwd}. Run VouchCI inside a git repository.`);
  }
}

function resolveCommitSha(cwd: string, ref: string): string | null {
  try {
    const safe = assertSafeGitRef(ref);
    return runGit(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${safe}^{commit}`]).trim() || null;
  } catch {
    return null;
  }
}

function getMergeBase(cwd: string, baseSha: string, headSha: string): string | null {
  try {
    return runGit(cwd, ['merge-base', '--end-of-options', baseSha, headSha]).trim() || null;
  } catch {
    return null;
  }
}

function readGitHubPrBaseSha(): string | null {
  const eventPath = process.env['GITHUB_EVENT_PATH'];
  if (!eventPath || !existsSync(eventPath)) return null;
  try {
    const event = JSON.parse(readFileSync(eventPath, 'utf8')) as {
      pull_request?: { base?: { sha?: string } };
    };
    const sha = event.pull_request?.base?.sha;
    return typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export interface GitDiffResult {
  rawDiff: string;
  baseRef: string;
  headRef: string;
  resolvedBaseRef: string;
  isWorkingTree: boolean;
  /** What was compared, as arguments of `git diff`. */
  range: string[];
}

/** Runs `git diff` for a range; the diff goes into the result together with it. */
function diffRange(cwd: string, range: string[]): Pick<GitDiffResult, 'rawDiff' | 'range'> {
  return { rawDiff: runGit(cwd, ['diff', ...SAFE_GIT_DIFF_FLAGS, ...range]), range };
}

/**
 * A `.gitattributes` line such as `*.ts -diff` makes git call a source file binary and leave its lines out of the
 * diff, so a pull request could hide all of its code. This reads those files again as text. Real binary files
 * have a NUL byte near their start, which is how git itself knows them.
 */
export function revealHiddenTextFiles(
  cwd: string,
  range: string[],
  files: DiffFile[],
  readFile: (file: DiffFile) => string | null,
): DiffFile[] {
  const hidden = files.filter((f) => {
    if (!f.isBinary) return false;
    const content = readFile(f);
    return content !== null && !content.slice(0, 8000).includes('\0');
  });
  if (hidden.length === 0) return files;

  const revealed = new Map<string, DiffFile>();
  for (let i = 0; i < hidden.length; i += 100) {
    const paths = hidden.slice(i, i + 100).flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path]));
    const raw = runGit(cwd, ['--literal-pathspecs', 'diff', '--text', ...SAFE_GIT_DIFF_FLAGS, ...range, '--', ...paths]);
    for (const file of parseUnifiedDiff(raw)) revealed.set(file.path, file);
  }
  return files.map((f) => (f.isBinary ? (revealed.get(f.path) ?? f) : f));
}

/** New files that git does not follow yet, which `git diff` leaves out. */
export function listUntrackedFiles(cwd: string): string[] {
  try {
    return runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function diffBetweenRefs(cwd: string, base: string, head: string): GitDiffResult {
  const safeBase = assertSafeGitRef(base, '--base');
  const safeHead = assertSafeGitRef(head, '--head');

  const baseSha = resolveCommitSha(cwd, safeBase);
  if (!baseSha) {
    throw new Error(`Base git ref "${safeBase}" could not be resolved. Ensure it exists locally (in CI, use actions/checkout with fetch-depth: 0).`);
  }
  const headSha = resolveCommitSha(cwd, safeHead);
  if (!headSha) {
    throw new Error(`Head git ref "${safeHead}" could not be resolved.`);
  }

  const mergeBase = getMergeBase(cwd, baseSha, headSha);
  const compareFrom = mergeBase ?? baseSha;

  return {
    ...diffRange(cwd, ['--end-of-options', compareFrom, headSha]),
    baseRef: safeBase,
    headRef: safeHead,
    resolvedBaseRef: compareFrom,
    isWorkingTree: false,
  };
}

export function resolveGitDiff(options: {
  cwd: string;
  base?: string;
  head?: string;
  staged?: boolean;
}): GitDiffResult {
  const { cwd, staged } = options;
  assertGitRepository(cwd);

  if (staged) {
    const hasHead = resolveCommitSha(cwd, 'HEAD') !== null;
    return {
      ...diffRange(cwd, ['--cached']),
      baseRef: hasHead ? 'HEAD' : EMPTY_TREE_SHA,
      headRef: 'STAGED',
      resolvedBaseRef: hasHead ? 'HEAD' : EMPTY_TREE_SHA,
      isWorkingTree: true,
    };
  }

  if (options.base) {
    return diffBetweenRefs(cwd, options.base, options.head ?? 'HEAD');
  }

  // Auto-detect GitHub Actions PR context if available
  const ghBaseRef = process.env['GITHUB_BASE_REF'];
  if (ghBaseRef) {
    const candidates = [`origin/${ghBaseRef}`, ghBaseRef];
    const prBaseSha = readGitHubPrBaseSha();
    if (prBaseSha) candidates.push(prBaseSha);

    for (const candidate of candidates) {
      if (resolveCommitSha(cwd, candidate)) {
        return diffBetweenRefs(cwd, candidate, options.head ?? 'HEAD');
      }
    }

    throw new Error(
      `Could not resolve PR base ref "${ghBaseRef}" (likely a shallow clone). Configure actions/checkout@v4 with "fetch-depth: 0".`,
    );
  }

  // Standalone `--head <ref>` without `--base`: diff HEAD..head (or merge-base)
  if (options.head && options.head !== 'HEAD') {
    return diffBetweenRefs(cwd, 'HEAD', options.head);
  }

  // Local mode: prefer uncommitted changes against HEAD, then staged on 0-commit repo, then last commit
  const hasHead = resolveCommitSha(cwd, 'HEAD') !== null;
  if (!hasHead) {
    return {
      ...diffRange(cwd, ['--cached']),
      baseRef: EMPTY_TREE_SHA,
      headRef: 'STAGED',
      resolvedBaseRef: EMPTY_TREE_SHA,
      isWorkingTree: true,
    };
  }

  const working = diffRange(cwd, ['HEAD']);
  if (working.rawDiff.trim().length > 0) {
    return {
      ...working,
      baseRef: 'HEAD',
      headRef: 'WORKING_TREE',
      resolvedBaseRef: 'HEAD',
      isWorkingTree: true,
    };
  }

  if (resolveCommitSha(cwd, 'HEAD~1')) {
    return {
      ...diffRange(cwd, ['HEAD~1', 'HEAD']),
      baseRef: 'HEAD~1',
      headRef: 'HEAD',
      resolvedBaseRef: 'HEAD~1',
      isWorkingTree: false,
    };
  }

  // Single-commit repo with clean working tree: diff against empty tree
  return {
    ...diffRange(cwd, [EMPTY_TREE_SHA, 'HEAD']),
    baseRef: EMPTY_TREE_SHA,
    headRef: 'HEAD',
    resolvedBaseRef: EMPTY_TREE_SHA,
    isWorkingTree: false,
  };
}

export function readFileAtGitRef(cwd: string, ref: string, filePath: string): string | null {
  const posix = normalizePosixPath(filePath);
  if (!posix || posix.includes('\0')) return null;

  if (ref === EMPTY_TREE_SHA) {
    return null;
  }
  if (ref === 'WORKING_TREE') {
    return readWorkingTreeFile(cwd, posix);
  }
  if (ref === 'STAGED') {
    try {
      return runGit(cwd, ['cat-file', '-p', `:${posix}`]);
    } catch {
      return null;
    }
  }
  try {
    const safeRef = assertSafeGitRef(ref);
    return runGit(cwd, ['cat-file', '-p', `${safeRef}:${posix}`]);
  } catch {
    return null;
  }
}

/**
 * Reads many files with one git process, because starting one for each file takes most of the time of a run.
 * A file that is not in the result (missing there, or an odd name) can still be read with `readFileAtGitRef`.
 */
export function readFilesAtGitRef(cwd: string, ref: string, filePaths: string[]): Map<string, string> {
  const contents = new Map<string, string>();
  if (ref === EMPTY_TREE_SHA || ref === 'WORKING_TREE') return contents;
  const paths = filePaths.filter((p) => !/[\n\0]/.test(p));
  if (paths.length < 2) return contents;

  let output: Buffer;
  try {
    const prefix = ref === 'STAGED' ? '' : assertSafeGitRef(ref);
    output = execFileSync('git', ['cat-file', '--batch'], {
      cwd,
      input: paths.map((p) => `${prefix}:${p}\n`).join(''),
      maxBuffer: MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    return contents;
  }

  // For each file: `<id> blob <size>`, the content and a line break, or one line that says `missing`
  let offset = 0;
  for (const path of paths) {
    const lineEnd = output.indexOf(0x0a, offset);
    if (lineEnd === -1) break;
    const header = /^[0-9a-f]+ (\w+) (\d+)$/.exec(output.toString('utf8', offset, lineEnd));
    offset = lineEnd + 1;
    if (!header) continue;
    const end = offset + Number(header[2]);
    if (header[1] === 'blob') contents.set(path, output.toString('utf8', offset, end));
    offset = end + 1;
  }
  return contents;
}

export function readWorkingTreeFile(cwd: string, filePath: string): string | null {
  const safePath = resolveSafeRepoPath(cwd, filePath);
  if (!safePath) return null;
  try {
    return readFileSync(safePath, 'utf8');
  } catch {
    return null;
  }
}
