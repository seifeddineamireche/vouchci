import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseUnifiedDiff } from '../src/git/diff.js';

describe('parseUnifiedDiff', () => {
  it('parses added, modified, deleted, renamed, and binary files accurately', () => {
    const rawDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,3 +10,4 @@ export function run() {',
      '   const a = 1;',
      '-  return a;',
      '+  const b = a + 1;',
      '+  return b;',
      ' }',
      'diff --git a/src/new-file.ts b/src/new-file.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new-file.ts',
      '@@ -0,0 +1,2 @@',
      '+export const x = 42;',
      '+export const y = 99;',
      'diff --git a/old name.ts b/new name.ts',
      'similarity index 100%',
      'rename from old name.ts',
      'rename to new name.ts',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
      'diff --git a/obsolete.ts b/obsolete.ts',
      'deleted file mode 100644',
      '--- a/obsolete.ts',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-export const old = true;',
    ].join('\n');

    const files = parseUnifiedDiff(rawDiff);
    assert.equal(files.length, 5);

    const app = files[0]!;
    assert.equal(app.path, 'src/app.ts');
    assert.equal(app.status, 'modified');
    assert.equal(app.isBinary, false);
    assert.deepEqual(Array.from(app.addedLineNumbers), [11, 12]);
    assert.deepEqual(Array.from(app.removedLineNumbers), [11]);

    const added = files[1]!;
    assert.equal(added.path, 'src/new-file.ts');
    assert.equal(added.status, 'added');
    assert.deepEqual(Array.from(added.addedLineNumbers), [1, 2]);

    const renamed = files[2]!;
    assert.equal(renamed.status, 'renamed');
    assert.equal(renamed.oldPath, 'old name.ts');
    assert.equal(renamed.path, 'new name.ts');

    const binary = files[3]!;
    assert.equal(binary.path, 'assets/logo.png');
    assert.equal(binary.isBinary, true);

    const deleted = files[4]!;
    assert.equal(deleted.path, 'obsolete.ts');
    assert.equal(deleted.status, 'deleted');
  });

  it('handles quoted paths with spaces and CRLF line endings', () => {
    const rawDiff = [
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      '@@ -1 +1,2 @@',
      ' const ok = true;',
      '+const extra = 1;',
    ].join('\r\n');

    const files = parseUnifiedDiff(rawDiff);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.path, 'src/my file.ts');
    assert.deepEqual(Array.from(files[0]!.addedLineNumbers), [2]);
  });
});
