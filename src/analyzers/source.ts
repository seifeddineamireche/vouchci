import ts from 'typescript';

/** Test files of the languages that VouchCI knows. */
export const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:^|\/)(?:test|spec)\.[cm]?[jt]sx?$|(?:\.(?:test|spec|cy)|_test|-spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|_test\.py$/i;

export function getScriptKind(filePath: string): ts.ScriptKind {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Finds the line of a position the way git counts lines: only `\n` ends one.
 * TypeScript also breaks lines at a lone `\r`, U+2028 and U+2029, which would shift every line after it.
 */
export function createLineLookup(content: string): (pos: number) => number {
  const starts = [0];
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) {
    starts.push(i + 1);
  }
  return (pos) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= pos) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

/** Visits every node in source order, without recursion, so that a very deep file cannot exhaust the stack. */
export function forEachNode(root: ts.Node, visit: (node: ts.Node) => void): void {
  const stack: ts.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    visit(node);
    const children: ts.Node[] = [];
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
}

export interface SourceComment {
  start: number;
  end: number;
  text: string;
}

/**
 * Collects the comments of a file from the spaces between its tokens. A bare scanner cannot do this: it does not
 * know that a `}` ends the `${...}` of a template, that a `/` starts a regular expression, or what JSX text is.
 */
export function collectComments(sourceFile: ts.SourceFile): SourceComment[] {
  const content = sourceFile.text;
  const found = new Map<number, SourceComment>();
  const stack: ts.Node[] = [sourceFile];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) continue;
    const children = node.getChildren(sourceFile);
    if (children.length > 0) {
      for (const child of children) stack.push(child);
      continue;
    }
    if (node.kind === ts.SyntaxKind.JsxText || node.getStart(sourceFile) === node.pos) continue;
    for (const range of [
      ...(ts.getTrailingCommentRanges(content, node.pos) ?? []),
      ...(ts.getLeadingCommentRanges(content, node.pos) ?? []),
    ]) {
      found.set(range.pos, { start: range.pos, end: range.end, text: content.slice(range.pos, range.end) });
    }
  }

  return [...found.values()].sort((a, b) => a.start - b.start);
}
