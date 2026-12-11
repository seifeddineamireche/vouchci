import { chmodSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const cliPath = resolve(process.cwd(), 'dist', 'cli.js');
if (existsSync(cliPath)) {
  try {
    chmodSync(cliPath, 0o755);
  } catch {
    // Non-fatal on Windows filesystems
  }
}
