import ts from 'typescript';
import type { DiffFile, Finding, RuleContext } from '../types.js';
import { createLineLookup, forEachNode, getScriptKind, TEST_FILE_PATTERN } from './source.js';

const JS_TS_FILE = /\.[cm]?[jt]sx?$/i;
const RUST_FILE = /\.rs$/i;

/** The tokens of an expression, so that layout and comments do not count but the spaces inside a string do. */
function expressionKey(node: ts.Node, sf: ts.SourceFile): string {
  const tokens: string[] = [];
  const stack: ts.Node[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const children = cur.getChildren(sf);
    if (children.length === 0) tokens.push(cur.getText(sf));
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return tokens.join('\u0000');
}

function shortText(node: ts.Node, sf: ts.SourceFile): string {
  const text = node.getText(sf).replace(/\s+/g, ' ');
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

function someNode(root: ts.Node, test: (node: ts.Node) => boolean): boolean {
  let found = false;
  forEachNode(root, (node) => {
    if (!found && test(node)) found = true;
  });
  return found;
}

/**
 * Tells whether reading the expression twice must give the same value. Anything that runs code may not:
 * `expect([hash('a')]).toEqual([hash('a')])` is an honest test of a stable hash.
 */
function isPureDeterministicValue(root: ts.Expression): boolean {
  return !someNode(
    root,
    (node) =>
      ts.isCallExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isYieldExpression(node) ||
      ts.isDeleteExpression(node) ||
      ts.isFunctionLike(node) ||
      ts.isClassLike(node) ||
      ts.isPostfixUnaryExpression(node) ||
      (ts.isPrefixUnaryExpression(node) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) ||
      (ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment),
  );
}

function unwrapParentheses(node: ts.Expression): ts.Expression {
  let cur = node;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

/** A value written out in full, with no variable in it at any depth. */
function isConstantLiteralExpr(expr: ts.Expression): boolean {
  const node = unwrapParentheses(expr);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(isConstantLiteralExpr);
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every(
      (p) => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && isConstantLiteralExpr(p.initializer),
    );
  }
  if (ts.isPrefixUnaryExpression(node)) return ts.isNumericLiteral(node.operand);
  return (
    ts.isLiteralExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  );
}

/** `true` or `false` for a value whose truth can be read from the source, otherwise `undefined`. */
function literalTruth(expr: ts.Expression): boolean | undefined {
  const node = unwrapParentheses(expr);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) return false;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text.length > 0;
  if (ts.isNumericLiteral(node)) return Number(node.text) !== 0;
  if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) return true;
  return undefined;
}

// Calls that return the function which declares the test: `it.each(rows)(name, fn)`, `it.skipIf(cond)(name, fn)`
const CURRIED_MODIFIERS = new Set(['each', 'for', 'skipIf', 'runIf']);

interface TestCallee {
  root: ts.Identifier;
  modifiers: ts.Identifier[];
  conditions: Array<{ kind: 'skipIf' | 'runIf'; name: ts.Identifier; condition: ts.Expression | undefined }>;
}

/**
 * Unwraps the callee of a test declaration such as `it.skip`, `test.concurrent.only`, `describe.skip.each(rows)`
 * or `it.skipIf(cond).each(rows)`. The inner call of a curried form declares nothing by itself and gives `null`.
 */
function unwrapTestCallee(expr: ts.Expression): TestCallee | null {
  const modifiers: ts.Identifier[] = [];
  const conditions: TestCallee['conditions'] = [];
  let cur: ts.Expression = expr;

  if (ts.isPropertyAccessExpression(cur) && CURRIED_MODIFIERS.has(cur.name.text)) return null;

  for (;;) {
    if (ts.isPropertyAccessExpression(cur) && ts.isIdentifier(cur.name)) {
      modifiers.unshift(cur.name);
      cur = cur.expression;
      continue;
    }
    const factory = ts.isCallExpression(cur) ? cur.expression : ts.isTaggedTemplateExpression(cur) ? cur.tag : null;
    if (!factory || !ts.isPropertyAccessExpression(factory) || !CURRIED_MODIFIERS.has(factory.name.text)) break;
    if ((factory.name.text === 'skipIf' || factory.name.text === 'runIf') && ts.isIdentifier(factory.name)) {
      conditions.push({
        kind: factory.name.text,
        name: factory.name,
        condition: ts.isCallExpression(cur) ? cur.arguments[0] : undefined,
      });
    }
    cur = factory;
  }

  if (
    ts.isIdentifier(cur) &&
    /^(?:it|test|describe|suite|context|specify|xit|xtest|xdescribe|xcontext|fit|fdescribe)$/.test(cur.text)
  ) {
    return { root: cur, modifiers, conditions };
  }
  return null;
}

function findCallback(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  return [...call.arguments]
    .reverse()
    .find((a): a is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
}

function getFirstParameterName(fn: ts.ArrowFunction | ts.FunctionExpression): string | null {
  const name = fn.parameters[0]?.name;
  return name && ts.isIdentifier(name) ? name.text : null;
}

// Assertions on the object that AVA, tap, tape, uvu and node:test hand to the test: `t.is(a, b)`, `t.deepEqual(a, b)`
const CONTEXT_ASSERTION_RE =
  /^(?:is|isNot|not|ok|notOk|true|false|truthy|falsy|equals?|strictEqual|deepEqual|same|strictSame|like|unlike|match|matches|has|hasStrict|type|throws|throwsAsync|rejects|resolves|resolveMatch|doesNotThrow|error|ifError|regex|snapshot|matchSnapshot|pass|fail|assert|plan|(?:not|loose|strict)[A-Z]\w*)$/;

function containsAssertion(callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  const contextNames = new Set(['t']);
  const own = getFirstParameterName(callback);
  if (own) contextNames.add(own);

  return someNode(callback.body, (n) => {
    // A test that throws when something is wrong does check something
    if (ts.isThrowStatement(n)) return true;
    // Chai: `value.should.equal(3)`, `value.should.be.true`
    if (ts.isPropertyAccessExpression(n) && n.name.text === 'should') return true;
    if (!ts.isCallExpression(n)) return false;

    const callee = n.expression;
    if (ts.isIdentifier(callee)) {
      return /^(?:expect|assert|should|fail|verify|expect[A-Z]\w*|assert[A-Z]\w*)$/.test(callee.text);
    }
    if (!ts.isPropertyAccessExpression(callee)) return false;
    if (
      /^(?:toBe|toEqual|toStrictEqual|toThrow|toMatch|toContain|toHaveBeenCalled|rejects|resolves|should)$/.test(
        callee.name.text,
      )
    ) {
      return true;
    }
    if (
      ts.isIdentifier(callee.expression) &&
      contextNames.has(callee.expression.text) &&
      CONTEXT_ASSERTION_RE.test(callee.name.text)
    ) {
      return true;
    }
    // Cypress fails the test when it cannot find what it is asked for
    if (
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'cy' &&
      /^(?:get|contains|find\w*)$/.test(callee.name.text)
    ) {
      return true;
    }
    // `assert.equal()`, `t.assert.ok()`, `sinon.assert.calledOnce()`, `chai.expect()`, supertest's `.expect(200)`
    for (let cur: ts.Expression = callee; ; ) {
      if (ts.isPropertyAccessExpression(cur)) {
        if (/^(?:assert|expect|verify)$/.test(cur.name.text)) return true;
        cur = cur.expression;
      } else {
        if (ts.isIdentifier(cur) && /^(?:assert|expect)$/.test(cur.text)) return true;
        break;
      }
    }
    return false;
  });
}

/** Finds `{ skip: true }` or `{ skip: 'reason' }` in the options of a test and gives the property. */
function findOptionFlag(call: ts.CallExpression, keyName: string): ts.PropertyAssignment | undefined {
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
        prop.name.text === keyName &&
        (prop.initializer.kind === ts.SyntaxKind.TrueKeyword || ts.isStringLiteralLike(prop.initializer))
      ) {
        return prop;
      }
    }
  }
  return undefined;
}

/** Tells whether the call runs only when a condition holds that the source alone does not decide. */
function isUnderCondition(node: ts.Node): boolean {
  for (let cur = node; cur.parent && !ts.isFunctionLike(cur); cur = cur.parent) {
    const parent = cur.parent;
    if (ts.isCatchClause(parent)) return true;
    if (ts.isIfStatement(parent) && parent.expression !== cur && literalTruth(parent.expression) === undefined) return true;
    if (ts.isConditionalExpression(parent) && parent.condition !== cur && literalTruth(parent.condition) === undefined) {
      return true;
    }
    if (
      ts.isBinaryExpression(parent) &&
      parent.right === cur &&
      (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      literalTruth(parent.left) === undefined
    ) {
      return true;
    }
  }
  return false;
}

/** Tells whether `object.skip()` is called on the context of a test: `this`, `t`, or the parameter of the test. */
function isTestContext(object: ts.Expression): boolean {
  if (object.kind === ts.SyntaxKind.ThisKeyword) return true;
  if (!ts.isIdentifier(object)) return false;
  if (object.text === 't') return true;
  for (let cur: ts.Node | undefined = object.parent; cur; cur = cur.parent) {
    if (
      (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) &&
      getFirstParameterName(cur) === object.text &&
      ts.isCallExpression(cur.parent)
    ) {
      const callee = cur.parent.expression;
      return (
        unwrapTestCallee(callee) !== null ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'test') ||
        (ts.isIdentifier(callee) && /^(?:before|after)(?:Each|All)?$/.test(callee.text))
      );
    }
  }
  return false;
}

function skipFinding(file: DiffFile, line: number, what: string, conditional: boolean, snippet: string): Finding {
  return {
    ruleId: 'test-honesty/test-skipped',
    pillar: 'test-honesty',
    severity: conditional ? 'warning' : 'error',
    file: file.path,
    line,
    message: conditional ? `${what} added in diff, under a condition.` : `${what} added in diff.`,
    suggestion: conditional
      ? 'Make sure that the condition holds only where the test really cannot run.'
      : 'Fix the failing test instead of skipping it.',
    snippet,
  };
}

function analyzeJsTsTestAst(file: DiffFile, content: string): Finding[] {
  const findings: Finding[] = [];
  const sourceLines = content.split(/\r?\n/);
  const sf = ts.createSourceFile(file.path, content, ts.ScriptTarget.Latest, true, getScriptKind(file.path));
  const lineOf = createLineLookup(content);
  const getSnippet = (line: number): string => (sourceLines[line - 1] ?? '').trim();
  const startLineOf = (node: ts.Node): number => lineOf(node.getStart(sf));

  function firstAddedLine(node: ts.Node): number | undefined {
    const end = lineOf(node.getEnd());
    for (let l = startLineOf(node); l <= end; l++) {
      if (file.addedLineNumbers.has(l)) return l;
    }
    return undefined;
  }

  function reportSkip(cause: ts.Node, what: string, conditional: boolean): void {
    const line = startLineOf(cause);
    if (file.addedLineNumbers.has(line)) {
      findings.push(skipFinding(file, line, what, conditional, getSnippet(line)));
    }
  }

  forEachNode(sf, (node) => {
    if (!ts.isCallExpression(node)) return;
    const expr = node.expression;

    // 1. Skip from inside a running test: `t.skip()`, `ctx.skip()`, `this.skip()`
    if (
      ts.isPropertyAccessExpression(expr) &&
      expr.name.text === 'skip' &&
      isTestContext(unwrapParentheses(expr.expression))
    ) {
      reportSkip(expr.name, `Skipped test \`${expr.expression.getText(sf)}.skip()\``, isUnderCondition(node));
    }

    // 2. Test/suite declarations (including `.each`, `.concurrent`, 3-arg options `{ skip: true }`)
    const callee = unwrapTestCallee(expr);
    if (callee) {
      const { root, modifiers, conditions } = callee;
      const label = [root, ...modifiers].map((n) => n.text).join('.');
      const callback = findCallback(node);

      const skipCause =
        (/^x/.test(root.text) ? root : undefined) ??
        modifiers.find((m) => m.text === 'skip' || m.text === 'fixme') ??
        findOptionFlag(node, 'skip');
      const focusCause =
        (/^f/.test(root.text) ? root : undefined) ??
        modifiers.find((m) => m.text === 'only') ??
        findOptionFlag(node, 'only');
      const ruledOut = conditions.find(
        ({ kind, condition }) => condition && literalTruth(condition) === (kind === 'skipIf'),
      );
      const conditioned = conditions.find(({ condition }) => !condition || literalTruth(condition) === undefined);

      if (skipCause) {
        // Playwright: `test.skip(condition, reason)` inside a test
        const first = node.arguments[0];
        const byArgument =
          !callback && first !== undefined && !ts.isStringLiteralLike(first) && literalTruth(first) === undefined;
        reportSkip(
          skipCause,
          `Skipped test \`${label}()\``,
          byArgument || (!callback && isUnderCondition(node)),
        );
      } else if (ruledOut) {
        reportSkip(ruledOut.name, `Skipped test \`${label}()\``, false);
      } else if (focusCause) {
        const line = startLineOf(focusCause);
        if (file.addedLineNumbers.has(line)) {
          findings.push({
            ruleId: 'test-honesty/test-focused',
            pillar: 'test-honesty',
            severity: 'error',
            file: file.path,
            line,
            message: `Focused test \`${label}()\` silently disables sibling tests.`,
            suggestion: 'Remove `.only` / `only: true` before committing.',
            snippet: getSnippet(line),
          });
        }
      } else {
        if (conditioned) {
          reportSkip(conditioned.name, `Skipped test \`${label}()\``, true);
        }
        const line = startLineOf(node);
        if (
          /^(?:it|test|specify)$/.test(root.text) &&
          file.addedLineNumbers.has(line) &&
          callback &&
          !modifiers.some((m) => m.text === 'todo') &&
          !containsAssertion(callback)
        ) {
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

    // Everything below reports the first line of the assertion that the diff adds
    const line = firstAddedLine(node);
    if (line === undefined) return;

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
        const actualKey = expressionKey(actualArg, sf);

        if (!isNegated && /^(?:toBe|toEqual|toStrictEqual)$/.test(prop) && node.arguments.length >= 1) {
          const expectedArg = node.arguments[0]!;
          if (
            actualKey === expressionKey(expectedArg, sf) &&
            isPureDeterministicValue(actualArg) &&
            isPureDeterministicValue(expectedArg)
          ) {
            findings.push({
              ruleId: 'test-honesty/tautological-assertion',
              pillar: 'test-honesty',
              severity: 'error',
              file: file.path,
              line,
              message: `Tautological assertion \`expect(${shortText(actualArg, sf)}).${prop}(${shortText(expectedArg, sf)})\` always passes regardless of implementation.`,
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
          actualKey !== expressionKey(node.arguments[0]!, sf)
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
          ((prop === 'toBeTruthy' && literalTruth(actualArg) === true) ||
            (prop === 'toBeFalsy' && literalTruth(actualArg) === false) ||
            (prop === 'toBeDefined' && literalTruth(actualArg) !== undefined))
        ) {
          findings.push({
            ruleId: 'test-honesty/tautological-assertion',
            pillar: 'test-honesty',
            severity: 'error',
            file: file.path,
            line,
            message: `Tautological assertion \`expect(${shortText(actualArg, sf)}).${prop}()\` tests a constant literal.`,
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
            expressionKey(a, sf) === expressionKey(b, sf)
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
  });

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

const ASSERTION_LINE_RE =
  /\b(?:expect\s*\(|assert(?:\.\w+)?\s*\(|assert\s+\S|assert[A-Z]\w*\s*\(|t\.(?:Error|Fatal|Errorf|Fatalf)\s*\(|assert_(?:eq|ne)!\s*\(|assert!\s*\()/;
const JS_CONTEXT_ASSERTION_LINE_RE =
  /\bt\.(?:is|not|like|true|false|truthy|falsy|throws|throwsAsync|notThrows|regex|snapshot|equals?|same|ok|notOk|match|rejects|(?:deep|not|strict)[A-Z]\w*)\s*\(|\.should\b/;

function countAssertionLines(file: DiffFile, side: 'addedLines' | 'removedLines'): number {
  const isJs = JS_TS_FILE.test(file.path);
  let count = 0;
  for (const hunk of file.hunks) {
    for (const { content } of hunk[side]) {
      const trimmed = content.trim();
      if (isCommentOrImportLine(trimmed)) continue;
      if (ASSERTION_LINE_RE.test(trimmed) || (isJs && JS_CONTEXT_ASSERTION_LINE_RE.test(trimmed))) count += 1;
    }
  }
  return count;
}

/** The `if` that a Python or Go line stands under, found by its indentation, tells whether the line always runs. */
function isIndentedUnderCondition(sourceLines: string[] | null, lineNumber: number): boolean {
  if (!sourceLines) return false;
  const indentOf = (text: string): number => /^\s*/.exec(text)![0].replace(/\t/g, '    ').length;
  let indent = indentOf(sourceLines[lineNumber - 1] ?? '');
  for (let i = lineNumber - 2; i >= 0 && indent > 0; i--) {
    const text = sourceLines[i]!;
    if (text.trim() === '' || indentOf(text) >= indent) continue;
    indent = indentOf(text);
    const head = text.trim();
    if (/^(?:def|async\s+def|class|func)\b/.test(head)) return false;
    if (/^(?:if|elif|else|except|case|default|\}\s*else|switch)\b/.test(head)) {
      return !/^if\s+(?:True|true|1)\s*[:{]/.test(head);
    }
  }
  return false;
}

/** `foo` for `foo.test.ts`, `foo_test.go`, `test_foo.py` and `foo.ts`. */
function subjectName(filePath: string): string {
  const base = filePath.split('/').pop()!.toLowerCase();
  return base
    .replace(/\.[^.]+$/, '')
    .replace(/^test_/, '')
    .replace(/(?:[._-](?:test|spec|cy))$/, '');
}

/**
 * A test file that is gone takes its assertions with it. That is fine when they moved to another test file,
 * or when the code that they tested is gone too.
 */
function analyzeDeletedTestFiles(files: DiffFile[]): Finding[] {
  const findings: Finding[] = [];
  const isTest = (f: DiffFile): boolean => TEST_FILE_PATTERN.test(f.path);
  const deletedSubjects = new Set(
    files.filter((f) => f.status === 'deleted' && !isTest(f)).map((f) => subjectName(f.path)),
  );
  let gainedElsewhere = files
    .filter((f) => f.status !== 'deleted' && isTest(f))
    .reduce(
      (sum, f) => sum + Math.max(0, countAssertionLines(f, 'addedLines') - countAssertionLines(f, 'removedLines')),
      0,
    );

  for (const file of files) {
    if (file.status !== 'deleted' || !isTest(file) || deletedSubjects.has(subjectName(file.path))) continue;
    const removed = countAssertionLines(file, 'removedLines');
    if (removed === 0) continue;
    if (gainedElsewhere >= removed) {
      gainedElsewhere -= removed;
      continue;
    }
    findings.push({
      ruleId: 'test-honesty/assertion-removed',
      pillar: 'test-honesty',
      severity: 'warning',
      file: file.path,
      message: `Test file deleted with ${removed} assertion${removed === 1 ? '' : 's'}, and no other test file gained as many.`,
      suggestion: 'Verify the agent did not delete the tests just to make CI pass.',
    });
  }
  return findings;
}

function analyzeTestDiffGeneric(file: DiffFile, content: string | null): Finding[] {
  const findings: Finding[] = [];
  const isPython = /\.py$/i.test(file.path);
  const isGo = /\.go$/i.test(file.path);
  const isRust = RUST_FILE.test(file.path);
  const sourceLines = content === null ? null : content.split(/\r?\n/);

  const fileRemovedAssertions = countAssertionLines(file, 'removedLines');
  const fileAddedAssertions = countAssertionLines(file, 'addedLines');
  let firstDropLine: number | undefined;

  for (const hunk of file.hunks) {
    if (firstDropLine === undefined && countAssertionLines({ ...file, hunks: [hunk] }, 'removedLines') > 0) {
      firstDropLine = hunk.newStart;
    }

    for (const added of hunk.addedLines) {
      const trimmed = added.content.trim();

      if (isPython && !trimmed.startsWith('#')) {
        const mark = /(?:^@|\bpytestmark\s*=.*)pytest\.mark\.(skipif|skip|xfail)\b\s*(?:\(\s*(True\b|1\b)?)?/.exec(trimmed);
        const decorator = /^@(?:unittest\.)?(skipIf|skipUnless|skip)\b\s*(?:\(\s*(True\b|1\b|False\b|0\b)?)?/.exec(trimmed);
        if (mark) {
          findings.push(
            skipFinding(
              file,
              added.lineNumber,
              `Skipped Python test (\`pytest.mark.${mark[1]}\`)`,
              mark[1] === 'skipif' && mark[2] === undefined,
              trimmed,
            ),
          );
        } else if (decorator) {
          const always =
            decorator[1] === 'skip' ||
            (decorator[1] === 'skipIf' ? /^(?:True|1)$/ : /^(?:False|0)$/).test(decorator[2] ?? '');
          findings.push(
            skipFinding(file, added.lineNumber, `Skipped Python test (\`@${decorator[1]}\`)`, !always, trimmed),
          );
        } else {
          const call = /^(?:raise\s+)?(pytest\.(?:skip|xfail)|self\.skipTest|(?:unittest\.)?SkipTest)\s*\(/.exec(trimmed);
          if (call) {
            findings.push(
              skipFinding(
                file,
                added.lineNumber,
                `Skipped Python test (\`${call[1]}()\`)`,
                isIndentedUnderCondition(sourceLines, added.lineNumber),
                trimmed,
              ),
            );
          }
        }
      }
      if (
        isPython &&
        /^(?:assert\s+True\s*(?:,.*)?(?:#.*)?$|self\.assertTrue\(\s*True\s*[,)]|self\.assertFalse\(\s*False\s*[,)])/.test(trimmed)
      ) {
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
      if (isGo && !trimmed.startsWith('//') && /\b[tb]\.Skip(?:f|Now)?\s*\(/.test(trimmed)) {
        findings.push(
          skipFinding(
            file,
            added.lineNumber,
            'Skipped Go test (`t.Skip()`)',
            isIndentedUnderCondition(sourceLines, added.lineNumber),
            trimmed,
          ),
        );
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
    // Rust keeps its unit tests in the source files
    if (!TEST_FILE_PATTERN.test(file.path) && !RUST_FILE.test(file.path)) continue;

    const content = ctx.readHeadFile(file.path);
    if (content !== null && JS_TS_FILE.test(file.path)) {
      findings.push(...analyzeJsTsTestAst(file, content));
    }

    findings.push(...analyzeTestDiffGeneric(file, content));
  }

  findings.push(...analyzeDeletedTestFiles(ctx.files.filter((f) => !f.isBinary)));
  return findings;
}
