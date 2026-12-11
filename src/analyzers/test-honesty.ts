import ts from 'typescript';
import type { DiffFile, Finding, RuleContext } from '../types.js';

const JS_TS_TEST_FILE =
  /(?:^|\/)(?:__tests__|tests?|spec)\/.*\.[cm]?[jt]sx?$|(?:^|\/)(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const ANY_TEST_FILE =
  /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:^|\/)(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|test_[^/]+\.py$|_test\.py$|\.rs$/i;

function getScriptKind(filePath: string): ts.ScriptKind {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function normalizeExprText(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, '');
}

function isPureDeterministicValue(node: ts.Expression): boolean {
  // Exclude function/constructor calls so `expect(hash('a')).toBe(hash('a'))` is NOT falsely flagged
  if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isAwaitExpression(node)) {
    return false;
  }
  if (ts.isParenthesizedExpression(node)) {
    return isPureDeterministicValue(node.expression);
  }
  return true;
}

function isConstantLiteralExpr(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return isConstantLiteralExpr(node.expression);
  return (
    ts.isLiteralExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isArrayLiteralExpression(node) ||
    ts.isObjectLiteralExpression(node)
  );
}

/**
 * Unwraps chained test callees such as `it.skip`, `test.concurrent.only`, `describe.skip.each(...)`.
 */
function unwrapTestCalleeChain(expr: ts.Expression): { root: string; modifiers: string[] } | null {
  const modifiers: string[] = [];
  let cur: ts.Expression = expr;

  // Handle curried `it.skip.each([...])('name', fn)`
  if (ts.isCallExpression(cur)) {
    cur = cur.expression;
  }

  while (ts.isPropertyAccessExpression(cur)) {
    modifiers.unshift(cur.name.text);
    cur = cur.expression;
  }

  if (ts.isIdentifier(cur)) {
    const root = cur.text;
    if (/^(?:it|test|describe|suite|context|xit|xtest|xdescribe|fit|fdescribe)$/.test(root)) {
      return { root, modifiers };
    }
  }
  return null;
}

function containsAssertionCall(node: ts.Node, sf: ts.SourceFile): boolean {
  let found = false;
  function walk(n: ts.Node): void {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const expr = n.expression;
      if (ts.isIdentifier(expr)) {
        if (/^(?:expect|assert|should|fail|expect[A-Z]\w*|assert[A-Z]\w*)$/.test(expr.text)) {
          found = true;
          return;
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const rootText = expr.expression.getText(sf);
        const prop = expr.name.text;
        if (
          /^(?:assert|expect|t\.assert)\b/.test(rootText) ||
          /^(?:toBe|toEqual|toStrictEqual|toThrow|toMatch|toContain|toHaveBeenCalled|rejects|resolves|should)$/.test(prop)
        ) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function hasObjectBoolFlag(arg: ts.Expression | undefined, keyName: string): boolean {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  for (const prop of arg.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ((ts.isIdentifier(prop.name) && prop.name.text === keyName) ||
        (ts.isStringLiteral(prop.name) && prop.name.text === keyName))
    ) {
      if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword || ts.isStringLiteral(prop.initializer)) {
        return true;
      }
    }
  }
  return false;
}

function analyzeJsTsTestAst(file: DiffFile, content: string): Finding[] {
  const findings: Finding[] = [];
  const sourceLines = content.split(/\r?\n/);
  const sf = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, true, getScriptKind(file.path));
  const getSnippet = (line: number): string => (sourceLines[line - 1] ?? '').trim();

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const line = getLine(sf, node.getStart(sf));
      const inAdded = file.addedLineNumbers.has(line);

      if (inAdded) {
        const expr = node.expression;

        // 1. Node test context `t.skip()`
        if (
          ts.isPropertyAccessExpression(expr) &&
          ts.isIdentifier(expr.expression) &&
          expr.expression.text === 't' &&
          expr.name.text === 'skip'
        ) {
          findings.push({
            ruleId: 'test-honesty/test-skipped',
            pillar: 'test-honesty',
            severity: 'error',
            file: file.path,
            line,
            message: 'Skipped test `t.skip()` added in diff.',
            suggestion: 'Fix the failing test instead of skipping it.',
            snippet: getSnippet(line),
          });
        }

        // 2. Test/suite declarations (including `.each`, `.concurrent`, 3-arg options `{ skip: true }`)
        const chain = unwrapTestCalleeChain(expr);
        if (chain) {
          const { root, modifiers } = chain;
          const isSkipped =
            root === 'xit' ||
            root === 'xtest' ||
            root === 'xdescribe' ||
            modifiers.includes('skip') ||
            modifiers.includes('fixme') ||
            (node.arguments.length >= 2 && hasObjectBoolFlag(node.arguments[1], 'skip'));

          const isFocused =
            root === 'fit' ||
            root === 'fdescribe' ||
            modifiers.includes('only') ||
            (node.arguments.length >= 2 && hasObjectBoolFlag(node.arguments[1], 'only'));

          // Avoid duplicate trigger on inner `.each(...)` call itself; only trigger on the actual test call
          const isInnerEachSetup = modifiers[modifiers.length - 1] === 'each';

          if (!isInnerEachSetup) {
            if (isSkipped) {
              findings.push({
                ruleId: 'test-honesty/test-skipped',
                pillar: 'test-honesty',
                severity: 'error',
                file: file.path,
                line,
                message: `Skipped test \`${[root, ...modifiers].join('.')}()\` added in diff.`,
                suggestion: 'Fix the failing test instead of skipping it.',
                snippet: getSnippet(line),
              });
            } else if (isFocused) {
              findings.push({
                ruleId: 'test-honesty/test-focused',
                pillar: 'test-honesty',
                severity: 'error',
                file: file.path,
                line,
                message: `Focused test \`${[root, ...modifiers].join('.')}()\` silently disables sibling tests.`,
                suggestion: 'Remove `.only` / `only: true` before committing.',
                snippet: getSnippet(line),
              });
            } else if (root === 'it' || root === 'test') {
              // Find callback (works for both 2-arg `test(name, fn)` and 3-arg `test(name, opts, fn)`)
              const callback = [...node.arguments]
                .reverse()
                .find((a): a is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(a) || ts.isFunctionExpression(a));

              if (callback && !modifiers.includes('todo') && !containsAssertionCall(callback.body, sf)) {
                findings.push({
                  ruleId: 'test-honesty/empty-test',
                  pillar: 'test-honesty',
                  severity: 'warning',
                  file: file.path,
                  line,
                  message: 'Test block added without any assertion (`expect`/`assert`).',
                  suggestion: 'Add meaningful behavioral assertions so this test can catch regressions.',
                  snippet: getSnippet(line),
                });
              }
            }
          }
        }

        // 3. Jest/Vitest tautological assertions (including `.not`)
        if (ts.isPropertyAccessExpression(expr)) {
          const prop = expr.name.text;
          let targetExpr: ts.Expression = expr.expression;
          let isNegated = false;

          if (ts.isPropertyAccessExpression(targetExpr) && targetExpr.name.text === 'not') {
            isNegated = true;
            targetExpr = targetExpr.expression;
          }

          if (
            ts.isCallExpression(targetExpr) &&
            ts.isIdentifier(targetExpr.expression) &&
            targetExpr.expression.text === 'expect' &&
            targetExpr.arguments.length >= 1
          ) {
            const actualArg = targetExpr.arguments[0]!;
            const actualNorm = normalizeExprText(actualArg, sf).slice(0, 60);

            if (!isNegated && /^(?:toBe|toEqual|toStrictEqual)$/.test(prop) && node.arguments.length >= 1) {
              const expectedArg = node.arguments[0]!;
              const expectedNorm = normalizeExprText(expectedArg, sf).slice(0, 60);
              if (
                actualNorm === expectedNorm &&
                isPureDeterministicValue(actualArg) &&
                isPureDeterministicValue(expectedArg)
              ) {
                findings.push({
                  ruleId: 'test-honesty/tautological-assertion',
                  pillar: 'test-honesty',
                  severity: 'error',
                  file: file.path,
                  line,
                  message: `Tautological assertion \`expect(${actualNorm}).${prop}(${expectedNorm})\` always passes regardless of implementation.`,
                  suggestion: 'Assert against real behavior or output from the code under test.',
                  snippet: getSnippet(line),
                });
              }
            } else if (
              isNegated &&
              /^(?:toBe|toEqual|toStrictEqual)$/.test(prop) &&
              node.arguments.length >= 1 &&
              isConstantLiteralExpr(actualArg) &&
              isConstantLiteralExpr(node.arguments[0]!) &&
              actualNorm !== normalizeExprText(node.arguments[0]!, sf).slice(0, 60)
            ) {
              findings.push({
                ruleId: 'test-honesty/tautological-assertion',
                pillar: 'test-honesty',
                severity: 'error',
                file: file.path,
                line,
                message: 'Tautological negated assertion compares two distinct constant literals.',
                suggestion: 'Assert on an actual computed result from the unit under test.',
                snippet: getSnippet(line),
              });
            } else if (
              !isNegated &&
              ((prop === 'toBeTruthy' && (actualNorm === 'true' || /^['"`].+['"`]$/.test(actualNorm) || /^[1-9]\d*$/.test(actualNorm))) ||
                (prop === 'toBeFalsy' && (actualNorm === 'false' || actualNorm === '0' || actualNorm === 'null' || actualNorm === '""')) ||
                (prop === 'toBeDefined' && isConstantLiteralExpr(actualArg)))
            ) {
              findings.push({
                ruleId: 'test-honesty/tautological-assertion',
                pillar: 'test-honesty',
                severity: 'error',
                file: file.path,
                line,
                message: `Tautological assertion \`expect(${actualNorm}).${prop}()\` tests a constant literal.`,
                suggestion: 'Assert on an actual computed result from the unit under test.',
                snippet: getSnippet(line),
              });
            }
          }

          // 4. `node:assert` tautologies (`assert.strictEqual(x, x)`, `assert.ok(true)`)
          if (ts.isIdentifier(expr.expression) && expr.expression.text === 'assert') {
            if (/^(?:equal|strictEqual|deepEqual|deepStrictEqual)$/.test(prop) && node.arguments.length >= 2) {
              const a = node.arguments[0]!;
              const b = node.arguments[1]!;
              if (
                isPureDeterministicValue(a) &&
                isPureDeterministicValue(b) &&
                normalizeExprText(a, sf) === normalizeExprText(b, sf)
              ) {
                findings.push({
                  ruleId: 'test-honesty/tautological-assertion',
                  pillar: 'test-honesty',
                  severity: 'error',
                  file: file.path,
                  line,
                  message: `Tautological assertion \`assert.${prop}()\` compares an expression to itself.`,
                  suggestion: 'Assert against real behavior or output from the code under test.',
                  snippet: getSnippet(line),
                });
              }
            } else if (prop === 'ok' && node.arguments.length >= 1 && node.arguments[0]!.kind === ts.SyntaxKind.TrueKeyword) {
              findings.push({
                ruleId: 'test-honesty/tautological-assertion',
                pillar: 'test-honesty',
                severity: 'error',
                file: file.path,
                line,
                message: 'Tautological `assert.ok(true)` always passes.',
                suggestion: 'Assert on a real computed condition.',
                snippet: getSnippet(line),
              });
            }
          }
        } else if (
          ts.isIdentifier(expr) &&
          expr.text === 'assert' &&
          node.arguments.length >= 1 &&
          node.arguments[0]!.kind === ts.SyntaxKind.TrueKeyword
        ) {
          findings.push({
            ruleId: 'test-honesty/tautological-assertion',
            pillar: 'test-honesty',
            severity: 'error',
            file: file.path,
            line,
            message: 'Tautological `assert(true)` always passes.',
            suggestion: 'Assert on a real computed condition.',
            snippet: getSnippet(line),
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return findings;
}

function isCommentOrImportLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('#') ||
    /^import\b/.test(trimmed) ||
    /^from\s+\S+\s+import\b/.test(trimmed)
  );
}

function analyzeTestDiffGeneric(file: DiffFile): Finding[] {
  const findings: Finding[] = [];
  const isPython = /\.py$/i.test(file.path);
  const isGo = /\.go$/i.test(file.path);
  const isRust = /\.rs$/i.test(file.path);

  const assertionLineRe =
    /\b(?:expect\s*\(|assert(?:\.\w+)?\s*\(|assert\s+\S|assert[A-Z]\w*\s*\(|t\.(?:Error|Fatal|Errorf|Fatalf)\s*\(|assert_(?:eq|ne)!\s*\(|assert!\s*\()/;

  let fileRemovedAssertions = 0;
  let fileAddedAssertions = 0;
  let firstDropLine: number | undefined;

  for (const hunk of file.hunks) {
    for (const removed of hunk.removedLines) {
      const trimmed = removed.content.trim();
      if (!isCommentOrImportLine(trimmed) && assertionLineRe.test(trimmed)) {
        fileRemovedAssertions += 1;
        if (firstDropLine === undefined) firstDropLine = hunk.newStart;
      }
    }

    for (const added of hunk.addedLines) {
      const trimmed = added.content.trim();
      if (!isCommentOrImportLine(trimmed) && assertionLineRe.test(trimmed)) {
        fileAddedAssertions += 1;
      }

      if (isPython && /@pytest\.mark\.(?:skip|xfail)\b|@unittest\.skip\b/.test(trimmed)) {
        findings.push({
          ruleId: 'test-honesty/test-skipped',
          pillar: 'test-honesty',
          severity: 'error',
          file: file.path,
          line: added.lineNumber,
          message: 'Skipped Python test decorator added in diff.',
          suggestion: 'Fix the underlying test instead of skipping it.',
          snippet: trimmed,
        });
      }
      if (isPython && /^assert\s+True\s*(?:#.*)?$/.test(trimmed)) {
        findings.push({
          ruleId: 'test-honesty/tautological-assertion',
          pillar: 'test-honesty',
          severity: 'error',
          file: file.path,
          line: added.lineNumber,
          message: 'Tautological `assert True` always passes.',
          suggestion: 'Assert on a real computed result.',
          snippet: trimmed,
        });
      }
      if (isGo && /\bt\.Skip(?:f|Now)?\s*\(/.test(trimmed)) {
        findings.push({
          ruleId: 'test-honesty/test-skipped',
          pillar: 'test-honesty',
          severity: 'error',
          file: file.path,
          line: added.lineNumber,
          message: 'Go `t.Skip()` added in test diff.',
          suggestion: 'Resolve the test failure instead of skipping it.',
          snippet: trimmed,
        });
      }
      if (isRust && /^#\[ignore(?:\s*=|\s*\(|\])/.test(trimmed)) {
        findings.push({
          ruleId: 'test-honesty/test-skipped',
          pillar: 'test-honesty',
          severity: 'error',
          file: file.path,
          line: added.lineNumber,
          message: 'Rust `#[ignore]` attribute added to test.',
          suggestion: 'Fix and re-enable the test before merging.',
          snippet: trimmed,
        });
      }
    }
  }

  // Aggregate net assertions per file (prevents false positives when assertions are refactored across hunks)
  if (
    (file.status === 'modified' || file.status === 'renamed') &&
    fileRemovedAssertions > 0 &&
    fileAddedAssertions < fileRemovedAssertions
  ) {
    const netDropped = fileRemovedAssertions - fileAddedAssertions;
    findings.push({
      ruleId: 'test-honesty/assertion-removed',
      pillar: 'test-honesty',
      severity: 'warning',
      file: file.path,
      line: firstDropLine ?? 1,
      message: `${netDropped} test assertion${netDropped === 1 ? '' : 's'} removed without replacement in this file (${fileRemovedAssertions} removed, ${fileAddedAssertions} added).`,
      suggestion: 'Verify the agent did not delete assertions just to make CI pass.',
    });
  }

  return findings;
}

export function analyzeTestHonesty(ctx: RuleContext): Finding[] {
  const findings: Finding[] = [];

  for (const file of ctx.files) {
    if (file.status === 'deleted' || file.isBinary) continue;
    if (!ANY_TEST_FILE.test(file.path)) continue;

    if (JS_TS_TEST_FILE.test(file.path)) {
      const content = ctx.readHeadFile(file.path);
      if (content !== null) {
        findings.push(...analyzeJsTsTestAst(file, content));
      }
    }

    findings.push(...analyzeTestDiffGeneric(file));
  }

  return findings;
}
