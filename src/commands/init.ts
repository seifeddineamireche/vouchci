import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { VERSION } from '../engine.js';

const DEFAULT_CONFIG_TEMPLATE = `{
  "$schema": "https://raw.githubusercontent.com/seifeddineamireche/vouchci/main/schema.json",
  "failOn": "error",
  "budget": {
    "maxAddedTokens": 2000,
    "maxPercentIncrease": 50,
    "maxTotalTokens": 16000
  },
  "mutation": {
    "enabled": false,
    "maxMutants": 15,
    "timeoutMs": 15000,
    "minKillRate": 70
  },
  "rules": {
    "slop/console-log": "info"
  }
}
`;

function buildWorkflowTemplate(): string {
  return `name: VouchCI PR Gate

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  vouchci:
    name: Verify AI-Authored Diff
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Run VouchCI
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: npx --yes vouchci@${VERSION} ci --no-mutate
`;
}

export interface InitResult {
  created: string[];
  skipped: string[];
}

export function runInit(cwd: string, options: { force?: boolean } = {}): InitResult {
  const created: string[] = [];
  const skipped: string[] = [];

  const targets: Array<{ rel: string; content: string }> = [
    { rel: 'vouchci.config.json', content: DEFAULT_CONFIG_TEMPLATE },
    { rel: '.github/workflows/vouchci.yml', content: buildWorkflowTemplate() },
  ];

  for (const t of targets) {
    const abs = resolve(cwd, t.rel);
    if (existsSync(abs) && !options.force) {
      skipped.push(t.rel);
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, t.content, 'utf8');
    created.push(t.rel);
  }

  return { created, skipped };
}
