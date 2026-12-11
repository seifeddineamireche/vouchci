import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const testsDir = resolve(process.cwd(), 'dist-tests', 'tests');
const files = readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => join(testsDir, f));

const res = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
});
process.exit(res.status ?? 1);
