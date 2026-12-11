import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { VouchReport } from '../types.js';
import { STICKY_COMMENT_MARKER } from '../reporters/markdown.js';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_COMMENT_PAGES = 10;

export interface GitHubPrContext {
  owner: string;
  repo: string;
  prNumber: number;
  token: string;
  apiUrl: string;
}

export class GitHubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

export function detectGitHubPrContext(): GitHubPrContext | null {
  const token = process.env['GITHUB_TOKEN'];
  const repository = process.env['GITHUB_REPOSITORY'];
  const eventPath = process.env['GITHUB_EVENT_PATH'];
  const apiUrl = (process.env['GITHUB_API_URL'] ?? 'https://api.github.com').replace(/\/$/, '');

  if (!token || !repository || !eventPath || !existsSync(eventPath)) {
    return null;
  }

  const parts = repository.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }

  let prNumber: number | undefined;
  try {
    const event = JSON.parse(readFileSync(eventPath, 'utf8')) as {
      pull_request?: { number?: number };
      issue?: { number?: number; pull_request?: unknown };
    };
    prNumber = event.pull_request?.number ?? (event.issue?.pull_request ? event.issue.number : undefined);
  } catch {
    return null;
  }

  if (!prNumber || !Number.isInteger(prNumber) || prNumber <= 0) {
    return null;
  }

  return {
    owner: parts[0],
    repo: parts[1],
    prNumber,
    token,
    apiUrl,
  };
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const match = /<([^>]+)>;\s*rel="next"/.exec(linkHeader);
  return match?.[1] ?? null;
}

interface GitHubIssueComment {
  id: number;
  body?: string;
  html_url?: string;
  user?: { type?: string; login?: string };
}

export async function upsertStickyPrComment(
  ctx: GitHubPrContext,
  markdownBody: string,
): Promise<{ action: 'created' | 'updated'; url: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'vouchci-cli',
  };

  // Paginate PR comments looking for our sticky bot comment (starts with marker)
  let nextUrl: string | null =
    `${ctx.apiUrl}/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/issues/${ctx.prNumber}/comments?per_page=100`;
  let existing: GitHubIssueComment | undefined;

  for (let page = 0; page < MAX_COMMENT_PAGES && nextUrl; page++) {
    const listRes = await fetch(nextUrl, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!listRes.ok) {
      throw new GitHubApiError(
        listRes.status,
        `GitHub API list comments failed (${listRes.status}): ${await listRes.text()}`,
      );
    }

    const comments = (await listRes.json()) as GitHubIssueComment[];
    // Prefer bot-authored sticky comment starting with our marker (prevents matching quoted text by humans)
    existing = comments.find(
      (c) =>
        typeof c.body === 'string' &&
        c.body.trimStart().startsWith(STICKY_COMMENT_MARKER) &&
        (c.user?.type === 'Bot' || c.user?.login === 'github-actions[bot]'),
    );
    if (existing) break;

    nextUrl = parseNextLink(listRes.headers.get('link'));
  }

  if (existing) {
    const patchUrl = `${ctx.apiUrl}/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/issues/comments/${existing.id}`;
    const patchRes = await fetch(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body: markdownBody }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (patchRes.ok) {
      const updated = (await patchRes.json()) as { html_url?: string };
      return { action: 'updated', url: updated.html_url ?? existing.html_url ?? patchUrl };
    }
    // If PATCH failed with 403/404 on a mismatched comment, fall back to creating a fresh comment
    if (patchRes.status !== 403 && patchRes.status !== 404) {
      throw new GitHubApiError(
        patchRes.status,
        `GitHub API update comment failed (${patchRes.status}): ${await patchRes.text()}`,
      );
    }
  }

  const postUrl = `${ctx.apiUrl}/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/issues/${ctx.prNumber}/comments`;
  const postRes = await fetch(postUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: markdownBody }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!postRes.ok) {
    throw new GitHubApiError(
      postRes.status,
      `GitHub API create comment failed (${postRes.status}): ${await postRes.text()}`,
    );
  }
  const created = (await postRes.json()) as { html_url?: string };
  return { action: 'created', url: created.html_url ?? postUrl };
}

export function writeGitHubOutputs(report: VouchReport): void {
  const outputPath = process.env['GITHUB_OUTPUT'];
  if (!outputPath) return;

  const sanitize = (v: string | number): string => String(v).replace(/[\r\n]/g, '');
  const lines = [
    `score=${sanitize(report.score)}`,
    `verdict=${sanitize(report.verdict)}`,
    `findings_count=${sanitize(report.findings.length)}`,
  ];
  try {
    appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // Non-fatal if GITHUB_OUTPUT is unwritable outside Actions
  }
}

export function writeGitHubStepSummary(markdown: string): void {
  const summaryPath = process.env['GITHUB_STEP_SUMMARY'];
  if (!summaryPath) return;
  try {
    appendFileSync(summaryPath, `${markdown}\n`, 'utf8');
  } catch {
    // Non-fatal if GITHUB_STEP_SUMMARY is unwritable
  }
}
