import ts from 'typescript';
import type { DiffFile, Finding, RuleContext } from '../types.js';
import { findHardcodedSecrets } from '../security/redact.js';
import {
  collectComments,
  createLineLookup,
  forEachNode,
  getScriptKind,
  TEST_FILE_PATTERN,
  type SourceComment,
} from './source.js';

const JS_TS_EXT = /\.(?:[cm]?[jt]sx?)$/i;
const TS_ONLY_EXT = /\.(?:[cm]?ts|tsx)$/i;
const PYTHON_EXT = /\.py$/i;
const GO_EXT = /\.go$/i;
const RUST_EXT = /\.rs$/i;
const CLI_OR_SCRIPT_PATTERN = /(?:^|\/)(?:cli|bin|scripts?|examples?)\/|(?:^|\/)cli\.[cm]?[jt]s$/i;

const INTENTIONAL_IGNORE_RE =
  /\b(?:intentional|expected|ignore|ignored|non-fatal|best-effort|noop|no-op|fallback|safe to ignore)\b/i;

// What stands in a block that is still to be written, or code that was switched off
const PLACEHOLDER_COMMENT_RE = /\b(?:todo|fixme|xxx|hack|handle|implement|placeholder|later)\b|\w\(.*\)\s*;?\s*$|[;{}=]\s*$/im;

// What a comment tells a tool, with its codes: `noqa: E722, S110`, `pragma: no cover`, `pylint: disable=bare-except`
const TOOL_DIRECTIVE_RE =
  /\b(?:noqa|nosec|nolint)\b:?(?:[\s,]*\b(?:[a-z]{1,4}\d+|(?<=nolint:)[\w,]+))*|\bpragma:\s*no\s+\w+|\b(?:pylint|ruff|pyright|mypy|type):\s*[\w-]+(?:\s*=\s*[\w-]+(?:\s*,\s*[\w-]+)*)?(?:\[[^\]]*\])?/gi;

/** Tells whether a comment says why a block is empty: `A pointer that is not valid leads to nothing`. */
function isExplanation(comment: string): boolean {
  if (INTENTIONAL_IGNORE_RE.test(comment)) return true;
  const text = comment.replace(TOOL_DIRECTIVE_RE, ' ').trim();
  return (text.match(/[\p{L}\p{N}_'’-]+/gu) ?? []).length >= 4 && !PLACEHOLDER_COMMENT_RE.test(text);
}

function explainsEmptyBlock(block: string): boolean {
  return isExplanation(block.slice(1, -1).replace(/\/\*+|\*+\/|^[ \t]*(?:\/\/+|\*)/gm, ' '));
}

// Also what editors write for a missing method: `Method not implemented.`
const STUB_THROW_RE =
  /^\s*(?:(?:this\s+)?(?:method|function|feature)\s+(?:is\s+)?)?(?:not[\s_-]+(?:yet[\s_-]+)?implemented|unimplemented|todo\b|fixme\b|stub\b)/i;

// A method that other classes have to write is complete as it is
const ABSTRACT_METHOD_RE = /\b(?:sub-?class(?:es)?|(?:child|derived|inheriting|concrete)\s+class(?:es)?|overrid(?:e|es|den|ing)|abstract(?:method)?)\b/i;
// `area() must be implemented`, `Redis does not implement restart`, `This storage doesn't support absolute paths`
const MEANT_MESSAGE_RE = new RegExp(
  String.raw`${ABSTRACT_METHOD_RE.source}|\b(?:must|should|has to|have to|needs? to)\b.*\bimplement|(?:\b(?:not|cannot)|n't)\s+(?:implement|support(?:ed)?)\b|\bnot\s+implemented\s+(?:for|on|with)\s+(?!now\b|the\s+moment\b)|\bunsupported\b`,
  'i',
);

// A directive counts only where the tool reads it: at the start of a comment, or of a line in it.
const LINT_DIRECTIVE_RE =
  /(?:^|\n)[ \t/*]*(?:eslint-disable(?:-next-line|-line)?|biome-ignore(?:-all|-start)?|oxlint-disable(?:-next-line|-line)?)(?![\w-])/;
const TS_DIRECTIVE_RE = /(?:^|\n)[ \t/*]*@ts-(nocheck|ignore|expect-error)(?![\w-])([\s\S]*)/;

// The error may have any name (`err`, `closeErr`, `e`), and may be set in the same `if`.
const GO_ERR_CHECK = String.raw`\bif\s+(?:[^{};]*;\s*)?(?:\w*[eE]rr\w*|e)\s*!=\s*nil\s*\{\s*`;
const GO_EMPTY_ERR_RE = new RegExp(String.raw`${GO_ERR_CHECK}\}`);
const GO_OPEN_ERR_RE = new RegExp(String.raw`${GO_ERR_CHECK}(//.*)?$`);

// A line that is only a comment can switch a linter off, but it can also speak about that: `# The first \`# noqa\` counts`
const PY_LINT_DIRECTIVE = String.raw`#\s*(?:(?:(?:flake8|ruff):\s*)?noqa|(?:type|pyright):\s*ignore|mypy:\s*ignore-errors|pylint:\s*disable)\b`;
const PY_LINT_DIRECTIVE_RE = new RegExp(PY_LINT_DIRECTIVE);
const PY_LINT_DIRECTIVE_LINE_RE = new RegExp(`^${PY_LINT_DIRECTIVE}`);
const GO_LINT_DIRECTIVE_RE = /\/\/\s*nolint\b/;
const GO_LINT_DIRECTIVE_LINE_RE = /^\/\/\s*nolint\b/;

// Nobody writes a line this long: it is the output of a bundler, whatever the folder is called
const MINIFIED_LINE_LENGTH = 1000;

function hasAddedLineInRange(addedLines: Set<number>, startLine: number, endLine: number): boolean {
  for (let l = startLine; l <= endLine; l++) {
    if (addedLines.has(l)) return true;
  }
  return false;
}

function commentsInside(comments: SourceComment[], node: ts.Node, sf: ts.SourceFile): string {
  const start = node.getStart(sf);
  const end = node.getEnd();
  return comments
    .filter((c) => c.start >= start && c.end <= end)
    .map((c) => c.text)
    .join('\n');
}

function getFunctionName(node: ts.FunctionLikeDeclaration): string | null {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node)) {
    if (node.name) return node.name.getText();
  }
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent) {
    if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
      return node.parent.name.text;
    }
    if (ts.isPropertyAssignment(node.parent)) {
      return node.parent.name.getText();
    }
  }
  return null;
}

function isNotImplementedThrow(stmt: ts.Statement, sf: ts.SourceFile): boolean {
  if (!ts.isThrowStatement(stmt) || !stmt.expression) return false;
  const expr = stmt.expression;

  if (ts.isNewExpression(expr)) {
    const callee = expr.expression.getText(sf);
    const firstArg = expr.arguments?.[0];
    if (firstArg && MEANT_MESSAGE_RE.test(firstArg.getText(sf))) return false;
    if (/NotImplemented/i.test(callee)) return true;
    if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
      return STUB_THROW_RE.test(firstArg.text);
    }
  } else if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return STUB_THROW_RE.test(expr.text);
  }
  return false;
}

function isEffectivelyEmptyBlock(block: ts.Block): boolean {
  return block.statements.every((s) => ts.isEmptyStatement(s));
}

function scanJsTsComments(
  file: DiffFile,
  comments: SourceComment[],
  lineOf: (pos: number) => number,
  sourceLines: string[],
): Finding[] {
  const findings: Finding[] = [];
  const isTs = TS_ONLY_EXT.test(file.path);

  for (const comment of comments) {
    const report = (
      ruleId: string,
      severity: Finding['severity'],
      match: RegExpExecArray,
      message: string,
      suggestion: string,
    ): void => {
      // The directive may stand on a later line of a block comment.
      const directiveOffset = match.index + match[0].search(/[@\w]/);
      const line = lineOf(comment.start + directiveOffset);
      if (!file.addedLineNumbers.has(line)) return;
      findings.push({
        ruleId,
        pillar: 'slop',
        severity,
        file: file.path,
        line,
        message,
        suggestion,
        snippet: (sourceLines[line - 1] ?? '').trim(),
      });
    };

    const tsDirective = isTs ? TS_DIRECTIVE_RE.exec(comment.text) : null;
    if (tsDirective?.[1] === 'nocheck') {
      report(
        'slop/type-escape',
        'error',
        tsDirective,
        '`@ts-nocheck` disables type checking for the entire file.',
        'Remove `@ts-nocheck` and fix underlying type errors.',
      );
    } else if (tsDirective?.[1] === 'ignore') {
      report(
        'slop/type-escape',
        'warning',
        tsDirective,
        '`@ts-ignore` hides TypeScript errors silently.',
        'Fix the type issue or use `@ts-expect-error` with an explanation.',
      );
    } else if (tsDirective && (tsDirective[2] ?? '').replace(/\*\/$/, '').trim().length < 8) {
      report(
        'slop/type-escape',
        'warning',
        tsDirective,
        '`@ts-expect-error` added without a clear explanation.',
        'Document why the suppression is required (at least a brief justification).',
      );
    }

    const lintDirective = LINT_DIRECTIVE_RE.exec(comment.text);
    if (lintDirective) {
      report(
        'slop/lint-suppression',
        'warning',
        lintDirective,
        'Linter suppression directive added in diff.',
        'Fix the underlying lint rule rather than suppressing it.',
      );
    }
  }

  return findings;
}

function analyzeJsTsAst(file: DiffFile, content: string): Finding[] {
  const findings: Finding[] = [];
  const sourceLines = content.split(/\r?\n/);
  const sourceFile = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, true, getScriptKind(file.path));
  const isTestFile = TEST_FILE_PATTERN.test(file.path);
  const isCliFile = CLI_OR_SCRIPT_PATTERN.test(file.path);
  const getSnippet = (line: number): string => (sourceLines[line - 1] ?? '').trim();
  const lineOf = createLineLookup(content);
  const comments = isTestFile ? [] : collectComments(sourceFile);

  findings.push(...scanJsTsComments(file, comments, lineOf, sourceLines));

  forEachNode(sourceFile, (node) => {
    const startLine = lineOf(node.getStart(sourceFile));
    const endLine = lineOf(node.getEnd());
    const startAdded = file.addedLineNumbers.has(startLine);
    const rangeAdded = hasAddedLineInRange(file.addedLineNumbers, startLine, endLine);

    // 1a. Empty or swallowed `catch` clause
    if (ts.isCatchClause(node) && rangeAdded) {
      const block = node.block;
      if (isEffectivelyEmptyBlock(block)) {
        const rawBlockText = content.slice(block.getStart(sourceFile), block.getEnd());
        if (!explainsEmptyBlock(rawBlockText)) {
          findings.push({
            ruleId: 'slop/empty-catch',
            pillar: 'slop',
            severity: 'error',
            file: file.path,
            line: startLine,
            endLine,
            message: 'Empty `catch` block silently swallows errors.',
            suggestion: 'Handle, rethrow, or log the error — or add an explicit comment explaining why ignoring is intentional.',
            snippet: getSnippet(startLine),
          });
        }
      }
    }

    // 1b. Swallowed Promise `.catch(() => {})`
    if (
      rangeAdded &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'catch' &&
      node.arguments.length >= 1
    ) {
      const handler = node.arguments[0]!;
      if (
        (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
        ts.isBlock(handler.body) &&
        isEffectivelyEmptyBlock(handler.body)
      ) {
        const rawBody = content.slice(handler.body.getStart(sourceFile), handler.body.getEnd());
        if (!explainsEmptyBlock(rawBody)) {
          findings.push({
            ruleId: 'slop/empty-catch',
            pillar: 'slop',
            severity: 'error',
            file: file.path,
            line: startLine,
            endLine,
            message: 'Empty `.catch(() => {})` handler silently swallows Promise rejections.',
            suggestion: 'Handle or log the rejection, or add an explicit comment explaining why ignoring is intentional.',
            snippet: getSnippet(startLine),
          });
        }
      }
    }

    // 2. Hollow / stub function added or gutted in diff (non-test files)
    if (
      !isTestFile &&
      rangeAdded &&
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node))
    ) {
      const body = node.body;
      const fnName = getFunctionName(node);

      if (body && ts.isBlock(body)) {
        const bodyComments = commentsInside(comments, body, sourceFile);
        const nonEmptyStmts = body.statements.filter((s) => !ts.isEmptyStatement(s));

        if (nonEmptyStmts.length === 0 && fnName) {
          if (!INTENTIONAL_IGNORE_RE.test(bodyComments) && !INTENTIONAL_IGNORE_RE.test(fnName)) {
            findings.push({
              ruleId: 'slop/hollow-function',
              pillar: 'slop',
              severity: 'warning',
              file: file.path,
              line: startLine,
              endLine,
              message: `Function \`${fnName}\` has an empty body (possible AI placeholder/stub).`,
              suggestion: 'Implement the function body or remove unused scaffold stubs before merging.',
              snippet: getSnippet(startLine),
            });
          }
        } else if (nonEmptyStmts.length === 1) {
          const onlyStmt = nonEmptyStmts[0]!;
          const stmtLine = lineOf(onlyStmt.getStart(sourceFile));
          if (isNotImplementedThrow(onlyStmt, sourceFile)) {
            findings.push({
              ruleId: 'slop/hollow-function',
              pillar: 'slop',
              severity: 'error',
              file: file.path,
              line: stmtLine,
              endLine,
              message: `Function${fnName ? ` \`${fnName}\`` : ''} throws a "not implemented" / TODO stub.`,
              suggestion: 'Complete the implementation before opening the PR.',
              snippet: getSnippet(stmtLine),
            });
          } else if (
            fnName &&
            ts.isReturnStatement(onlyStmt) &&
            /\b(?:TODO|FIXME|STUB|PLACEHOLDER)\b/i.test(bodyComments)
          ) {
            findings.push({
              ruleId: 'slop/hollow-function',
              pillar: 'slop',
              severity: 'warning',
              file: file.path,
              line: startLine,
              endLine,
              message: `Function \`${fnName}\` returns a stub value marked TODO/FIXME in comments.`,
              suggestion: 'Replace the placeholder return with real logic.',
              snippet: getSnippet(startLine),
            });
          }
        }
      }
    }

    // 3. Explicit `any` type escape hatches (TypeScript non-test files)
    if (!isTestFile && TS_ONLY_EXT.test(file.path)) {
      if (node.kind === ts.SyntaxKind.AnyKeyword && startAdded) {
        const parent = node.parent;
        const isCast = ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent);
        findings.push({
          ruleId: 'slop/type-escape',
          pillar: 'slop',
          severity: isCast ? 'warning' : 'info',
          file: file.path,
          line: startLine,
          message: isCast
            ? 'Type assertion to `any` bypasses TypeScript type safety.'
            : 'Explicit `any` type annotation weakens static type guarantees.',
          suggestion: 'Use `unknown` with a type guard or define a concrete interface.',
          snippet: getSnippet(startLine),
        });
      }
    }

    // 4. `debugger` statement (dedicated rule so console-log overrides cannot downgrade debugger)
    if (ts.isDebuggerStatement(node) && startAdded) {
      findings.push({
        ruleId: 'slop/debugger',
        pillar: 'slop',
        severity: 'error',
        file: file.path,
        line: startLine,
        message: 'Leftover `debugger` statement found in diff.',
        suggestion: 'Remove `debugger` before merging.',
        snippet: getSnippet(startLine),
      });
    }

    // 5. Stray `console.log` in non-test, non-CLI code
    if (
      !isTestFile &&
      !isCliFile &&
      startAdded &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'console' &&
      node.expression.name.text === 'log'
    ) {
      findings.push({
        ruleId: 'slop/console-log',
        pillar: 'slop',
        severity: 'info',
        file: file.path,
        line: startLine,
        message: 'Debug `console.log()` added in application source file.',
        suggestion: 'Remove debug logging or use a structured logger.',
        snippet: getSnippet(startLine),
      });
    }
  });

  return findings.filter((f) => (sourceLines[(f.line ?? 1) - 1] ?? '').length < MINIFIED_LINE_LENGTH);
}

/**
 * Tells whether `raise NotImplementedError` says something else than that code is missing: that subclasses write the
 * method, or that one case is not supported (`if sys.platform == "win32": raise NotImplementedError("No fork on Windows")`).
 */
function isMeantNotImplementedError(lines: string[], lineNumber: number): boolean {
  const indentOf = (line: string): number => /^\s*/.exec(line)![0].replace(/\t/g, '    ').length;
  const isBlank = (line: string): boolean => /^\s*(?:#.*)?$/.test(line);
  const raiseIndex = lineNumber - 1;
  const raised = lines.slice(raiseIndex, raiseIndex + 6).join('\n');
  const message = /\braise\s+NotImplementedError\s*\(\s*[rbfu]*("""|'''|"|')([\s\S]*?)\1/i.exec(raised)?.[2];
  if (message !== undefined && MEANT_MESSAGE_RE.test(message)) return true;

  // The head of the block: the next line above with a smaller indentation that ends with a colon
  let indent = indentOf(lines[raiseIndex] ?? '');
  let head = raiseIndex - 1;
  while (head >= 0 && (isBlank(lines[head] ?? '') || indentOf(lines[head]!) >= indent)) head -= 1;
  // `) -> None:` ends a head of several lines
  indent = indentOf(lines[head] ?? '');
  while (head > 0 && /^\s*[)\]]/.test(lines[head] ?? '')) {
    head -= 1;
    while (head > 0 && (isBlank(lines[head] ?? '') || indentOf(lines[head]!) > indent)) head -= 1;
  }
  const isMethod = /^\s*(?:async\s+)?def\b/.test(lines[head] ?? '');
  if (!isMethod) return message !== undefined && !STUB_THROW_RE.test(message);

  // The text of the method, which has a docstring at most, with its decorators
  let start = head;
  while (start > 0 && /^\s*@/.test(lines[start - 1] ?? '')) start -= 1;
  if (ABSTRACT_METHOD_RE.test(lines.slice(start, raiseIndex).join('\n'))) return true;

  // The class: `class Shape(ABC):`
  for (let i = head - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (isBlank(line) || indentOf(line) >= indentOf(lines[head]!)) continue;
    return /^\s*class\s+(?:_*Abstract|\w+.*\b(?:ABC|ABCMeta|Protocol)\b)/.test(line);
  }
  return false;
}

/** The text of the comment in a line, without the `#`. */
function pythonComment(line: string): string {
  return /#+(.*)$/.exec(line)?.[1] ?? '';
}

/** What the diff shows of a file, with each line at its place. */
function linesOfDiff(file: DiffFile): string[] {
  const lines: string[] = [];
  for (const { addedLines } of file.hunks) {
    for (const { lineNumber, content } of addedLines) lines[lineNumber - 1] = content;
  }
  return Array.from(lines, (line) => line ?? '');
}

function analyzeAddedLinesGeneric(file: DiffFile, content: string | null): Finding[] {
  const findings: Finding[] = [];
  const isTestFile = TEST_FILE_PATTERN.test(file.path);
  const isPython = PYTHON_EXT.test(file.path);
  const isGo = GO_EXT.test(file.path);
  const isRust = RUST_EXT.test(file.path);
  const pythonLines = isPython ? (content?.split(/\r?\n/) ?? linesOfDiff(file)) : [];

  // `except:`, `except A as e:`, `except (A, B):`, `except* A:` and, since Python 3.14, `except A, B:`
  const pyExceptHeaderRe = /^except(?:\s*\*)?\s*(?:\([^)]*\)|[\w.]+(?:\s*,\s*[\w.]+)*)?(?:\s+as\s+\w+)?\s*:/;

  for (const hunk of file.hunks) {
    for (let idx = 0; idx < hunk.addedLines.length; idx++) {
      const lineObj = hunk.addedLines[idx]!;
      const text = lineObj.content;
      const trimmed = text.trim();
      const isComment = trimmed.startsWith(isPython ? '#' : '//');

      // Non-JS/TS linter suppressions
      if (!isTestFile) {
        if (
          (isPython && (isComment ? PY_LINT_DIRECTIVE_LINE_RE : PY_LINT_DIRECTIVE_RE).test(trimmed)) ||
          (isGo && (isComment ? GO_LINT_DIRECTIVE_LINE_RE : GO_LINT_DIRECTIVE_RE).test(trimmed))
        ) {
          findings.push({
            ruleId: 'slop/lint-suppression',
            pillar: 'slop',
            severity: 'warning',
            file: file.path,
            line: lineObj.lineNumber,
            message: 'Linter or type-checker suppression directive added in diff.',
            suggestion: 'Fix the underlying lint rule rather than suppressing it.',
            snippet: trimmed,
          });
        }
      }

      // Python-specific slop checks
      if (isPython && !isTestFile) {
        if (pyExceptHeaderRe.test(trimmed)) {
          const afterColon = trimmed.slice(trimmed.indexOf(':') + 1).trim();
          if (/^(?:pass|\.\.\.)\s*(?:#.*)?$/.test(afterColon)) {
            if (!isExplanation(pythonComment(afterColon))) {
              findings.push({
                ruleId: 'slop/empty-catch',
                pillar: 'slop',
                severity: 'error',
                file: file.path,
                line: lineObj.lineNumber,
                message: 'Python `except: pass` silently swallows exceptions.',
                suggestion: 'Handle or log the exception explicitly, or explain why ignoring is intentional.',
                snippet: trimmed,
              });
            }
          } else if (afterColon === '' || afterColon.startsWith('#')) {
            // Look ahead past blank or comment lines for bare `pass` / `...`
            let lookIdx = idx + 1;
            let comment = pythonComment(afterColon);
            while (lookIdx < hunk.addedLines.length) {
              const candidate = hunk.addedLines[lookIdx]!;
              const cTrim = candidate.content.trim();
              if (cTrim === '' || cTrim.startsWith('#')) {
                comment += `\n${pythonComment(cTrim)}`;
                lookIdx += 1;
                continue;
              }
              if (/^(?:pass|\.\.\.)\s*(?:#.*)?$/.test(cTrim) && !isExplanation(`${comment}\n${pythonComment(cTrim)}`)) {
                findings.push({
                  ruleId: 'slop/empty-catch',
                  pillar: 'slop',
                  severity: 'error',
                  file: file.path,
                  line: lineObj.lineNumber,
                  message: 'Python `except` block with bare `pass`/`...` silently swallows exceptions.',
                  suggestion: 'Handle, re-raise, or log the exception explicitly.',
                  snippet: trimmed,
                });
              }
              break;
            }
          }
        }

        if (
          !isComment &&
          /\braise\s+NotImplementedError\b/.test(trimmed) &&
          !isMeantNotImplementedError(pythonLines, lineObj.lineNumber)
        ) {
          findings.push({
            ruleId: 'slop/hollow-function',
            pillar: 'slop',
            severity: 'error',
            file: file.path,
            line: lineObj.lineNumber,
            message: '`raise NotImplementedError` stub found in diff.',
            suggestion: 'Implement the method before merging.',
            snippet: trimmed,
          });
        }
      }

      // Go-specific slop checks
      if (isGo && !isTestFile && !isComment) {
        const openErrCheck = GO_OPEN_ERR_RE.exec(trimmed);
        if (GO_EMPTY_ERR_RE.test(trimmed)) {
          findings.push({
            ruleId: 'slop/empty-catch',
            pillar: 'slop',
            severity: 'error',
            file: file.path,
            line: lineObj.lineNumber,
            message: 'Empty `if err != nil {}` block silently discards Go error.',
            suggestion: 'Return or handle `err` explicitly.',
            snippet: trimmed,
          });
        } else if (openErrCheck) {
          let comment = (openErrCheck[1] ?? '').replace(/^\/\/+/, '');
          let nextIdx = idx + 1;
          while (/^\s*(?:\/\/.*)?$/.test(hunk.addedLines[nextIdx]?.content ?? '}')) {
            comment += `\n${hunk.addedLines[nextIdx]!.content.replace(/^\s*\/\/+/, '')}`;
            nextIdx += 1;
          }
          const next = hunk.addedLines[nextIdx];
          if (
            next &&
            next.lineNumber === lineObj.lineNumber + nextIdx - idx &&
            /^\s*\}\s*$/.test(next.content) &&
            !isExplanation(comment)
          ) {
            findings.push({
              ruleId: 'slop/empty-catch',
              pillar: 'slop',
              severity: 'error',
              file: file.path,
              line: lineObj.lineNumber,
              message: 'Empty multi-line `if err != nil {}` block silently discards Go error.',
              suggestion: 'Return or handle `err` explicitly.',
              snippet: trimmed,
            });
          }
        }
        if (/panic\s*\(\s*["'](?:not implemented|todo)/i.test(trimmed)) {
          findings.push({
            ruleId: 'slop/hollow-function',
            pillar: 'slop',
            severity: 'error',
            file: file.path,
            line: lineObj.lineNumber,
            message: 'Go `panic("not implemented")` stub found in diff.',
            suggestion: 'Implement the function before merging.',
            snippet: trimmed,
          });
        }
      }

      // Rust-specific slop checks
      if (isRust && !isTestFile) {
        if (!isComment && /\b(?:todo!|unimplemented!)\s*\(/.test(trimmed)) {
          findings.push({
            ruleId: 'slop/hollow-function',
            pillar: 'slop',
            severity: 'error',
            file: file.path,
            line: lineObj.lineNumber,
            message: 'Rust `todo!()` / `unimplemented!()` macro left in diff.',
            suggestion: 'Replace placeholder macro with real implementation.',
            snippet: trimmed,
          });
        }
      }

      // Hardcoded secrets across all languages (placeholder check scoped ONLY to matched credential)
      const secretHits = findHardcodedSecrets(text);
      if (secretHits.length > 0) {
        findings.push({
          ruleId: 'security/hardcoded-secret',
          pillar: 'security',
          severity: 'error',
          file: file.path,
          line: lineObj.lineNumber,
          message: `Possible hardcoded ${secretHits[0]!.name} detected in added line.`,
          suggestion: 'Revoke/rotate the credential and load it from environment variables or a secret manager.',
        });
      }
    }
  }

  return findings;
}

export function analyzeSlop(ctx: RuleContext): Finding[] {
  const findings: Finding[] = [];

  for (const file of ctx.files) {
    if (file.status === 'deleted' || file.isBinary || file.addedLineNumbers.size === 0) {
      continue;
    }

    const isJsTs = JS_TS_EXT.test(file.path);
    const content = isJsTs || PYTHON_EXT.test(file.path) ? ctx.readHeadFile(file.path) : null;
    if (isJsTs && content !== null) {
      findings.push(...analyzeJsTsAst(file, content));
    }

    findings.push(...analyzeAddedLinesGeneric(file, content));
  }

  return findings;
}
