import ts from 'typescript';
import type { DiffFile, Finding, RuleContext } from '../types.js';
import { findHardcodedSecrets } from '../security/redact.js';

const JS_TS_EXT = /\.(?:[cm]?[jt]sx?)$/i;
const TS_ONLY_EXT = /\.(?:[cm]?ts|tsx)$/i;
const PYTHON_EXT = /\.py$/i;
const GO_EXT = /\.go$/i;
const RUST_EXT = /\.rs$/i;
const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:^|\/)(?:test|spec)\.[cm]?[jt]sx?$|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:_test\.go$)|(?:test_[^/]+\.py$)|(?:_test\.py$)/i;
const CLI_OR_SCRIPT_PATTERN = /(?:^|\/)(?:cli|bin|scripts?|examples?)\/|(?:^|\/)cli\.[cm]?[jt]s$/i;

const INTENTIONAL_IGNORE_RE =
  /\b(?:intentional|expected|ignore|ignored|non-fatal|best-effort|noop|no-op|fallback|safe to ignore)\b/i;

const STUB_THROW_RE =
  /^\s*(?:not[\s_-]+implemented|unimplemented|todo\b|fixme\b|stub\b)/i;

function getScriptKind(filePath: string): ts.ScriptKind {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function getLineNumber(sourceFile: ts.SourceFile, pos: number): number {
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasAddedLineInRange(addedLines: Set<number>, startLine: number, endLine: number): boolean {
  for (let l = startLine; l <= endLine; l++) {
    if (addedLines.has(l)) return true;
  }
  return false;
}

function extractCommentsInText(text: string): string {
  const comments: string[] = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      comments.push(scanner.getTokenText());
    }
    token = scanner.scan();
  }
  return comments.join('\n');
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
    if (/NotImplemented/i.test(callee)) return true;
    const firstArg = expr.arguments?.[0];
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

function scanJsTsComments(file: DiffFile, content: string, sourceLines: string[]): Finding[] {
  const findings: Finding[] = [];
  if (TEST_FILE_PATTERN.test(file.path)) return findings;

  const sf = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, false, getScriptKind(file.path));
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, content);
  const isTs = TS_ONLY_EXT.test(file.path);

  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const startPos = scanner.getTokenPos();
      const line = sf.getLineAndCharacterOfPosition(startPos).line + 1;
      if (file.addedLineNumbers.has(line)) {
        const raw = scanner.getTokenText();
        const snippet = (sourceLines[line - 1] ?? '').trim();

        if (isTs) {
          if (/@ts-nocheck\b/.test(raw)) {
            findings.push({
              ruleId: 'slop/type-escape',
              pillar: 'slop',
              severity: 'error',
              file: file.path,
              line,
              message: '`@ts-nocheck` disables type checking for the entire file.',
              suggestion: 'Remove `@ts-nocheck` and fix underlying type errors.',
              snippet,
            });
          } else if (/@ts-ignore\b/.test(raw)) {
            findings.push({
              ruleId: 'slop/type-escape',
              pillar: 'slop',
              severity: 'warning',
              file: file.path,
              line,
              message: '`@ts-ignore` hides TypeScript errors silently.',
              suggestion: 'Fix the type issue or use `@ts-expect-error` with an explanation.',
              snippet,
            });
          } else {
            const expectErr = /@ts-expect-error([\s\S]*?)(?:\*\/|$)/.exec(raw);
            if (expectErr && (expectErr[1] ?? '').trim().length < 8) {
              findings.push({
                ruleId: 'slop/type-escape',
                pillar: 'slop',
                severity: 'warning',
                file: file.path,
                line,
                message: '`@ts-expect-error` added without a clear explanation.',
                suggestion: 'Document why the suppression is required (at least a brief justification).',
                snippet,
              });
            }
          }
        }

        if (/\b(?:eslint-disable(?:-next-line|-line)?|biome-ignore|oxlint-disable)\b/.test(raw)) {
          findings.push({
            ruleId: 'slop/lint-suppression',
            pillar: 'slop',
            severity: 'warning',
            file: file.path,
            line,
            message: 'Linter suppression directive added in diff.',
            suggestion: 'Fix the underlying lint rule rather than suppressing it.',
            snippet,
          });
        }
      }
    }
    token = scanner.scan();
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

  findings.push(...scanJsTsComments(file, content, sourceLines));

  function visit(node: ts.Node): void {
    const startLine = getLineNumber(sourceFile, node.getStart(sourceFile));
    const endLine = getLineNumber(sourceFile, node.getEnd());
    const startAdded = file.addedLineNumbers.has(startLine);
    const rangeAdded = hasAddedLineInRange(file.addedLineNumbers, startLine, endLine);

    // 1a. Empty or swallowed `catch` clause
    if (ts.isCatchClause(node) && rangeAdded) {
      const block = node.block;
      if (isEffectivelyEmptyBlock(block)) {
        const rawBlockText = content.slice(block.getStart(sourceFile), block.getEnd());
        if (!INTENTIONAL_IGNORE_RE.test(rawBlockText)) {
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
        if (!INTENTIONAL_IGNORE_RE.test(rawBody)) {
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
        const rawBody = content.slice(body.getStart(sourceFile), body.getEnd());
        const bodyComments = extractCommentsInText(rawBody);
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
          const stmtLine = getLineNumber(sourceFile, onlyStmt.getStart(sourceFile));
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

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

function analyzeAddedLinesGeneric(file: DiffFile): Finding[] {
  const findings: Finding[] = [];
  const isTestFile = TEST_FILE_PATTERN.test(file.path);
  const isPython = PYTHON_EXT.test(file.path);
  const isGo = GO_EXT.test(file.path);
  const isRust = RUST_EXT.test(file.path);

  const pyExceptHeaderRe = /^except(?:\s+(?:\([^)]+\)|[\w.]+)(?:\s+as\s+\w+)?)?\s*:/;

  for (const hunk of file.hunks) {
    for (let idx = 0; idx < hunk.addedLines.length; idx++) {
      const lineObj = hunk.addedLines[idx]!;
      const text = lineObj.content;
      const trimmed = text.trim();

      // Non-JS/TS linter suppressions
      if (!isTestFile) {
        if (
          (isPython && /#\s*(?:noqa|type:\s*ignore)\b/.test(trimmed)) ||
          (isGo && /\/\/\s*nolint\b/.test(trimmed))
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
            if (!INTENTIONAL_IGNORE_RE.test(afterColon)) {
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
            let commentCtx = afterColon;
            while (lookIdx < hunk.addedLines.length) {
              const candidate = hunk.addedLines[lookIdx]!;
              const cTrim = candidate.content.trim();
              if (cTrim === '' || cTrim.startsWith('#')) {
                commentCtx += ' ' + cTrim;
                lookIdx += 1;
                continue;
              }
              if (/^(?:pass|\.\.\.)\s*(?:#.*)?$/.test(cTrim) && !INTENTIONAL_IGNORE_RE.test(commentCtx + ' ' + cTrim)) {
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

        if (/\braise\s+NotImplementedError\b/.test(trimmed)) {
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
      if (isGo && !isTestFile) {
        if (/if\s+err\s*!=\s*nil\s*\{\s*\}/.test(trimmed)) {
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
        } else if (/if\s+err\s*!=\s*nil\s*\{\s*$/.test(trimmed)) {
          const next = hunk.addedLines[idx + 1];
          if (next && next.lineNumber === lineObj.lineNumber + 1 && /^\s*\}\s*$/.test(next.content)) {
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
        if (/\b(?:todo!|unimplemented!)\s*\(/.test(trimmed)) {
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

    if (JS_TS_EXT.test(file.path)) {
      const content = ctx.readHeadFile(file.path);
      if (content !== null) {
        findings.push(...analyzeJsTsAst(file, content));
      }
    }

    findings.push(...analyzeAddedLinesGeneric(file));
  }

  return findings;
}
