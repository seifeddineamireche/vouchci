import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export interface SecretPattern {
  name: string;
  regex: RegExp;
}

export const SECRET_PATTERNS: SecretPattern[] = [
  { name: 'AWS Access Key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'GitHub Token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { name: 'Anthropic API Key', regex: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: 'OpenAI API Key', regex: /\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{24,}\b/g },
  { name: 'Stripe Live Secret Key', regex: /\b[sr]k_live_[A-Za-z0-9]{20,}\b/g },
  { name: 'Google API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'Slack Token', regex: /\bxox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{16,}\b/g },
  { name: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY-----/g },
];

export const PLACEHOLDER_SECRET_RE = /(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|YOUR_KEY|REPLACE_ME|TEST_KEY|000000|123456|xxxxxxxx)/i;

export function findHardcodedSecrets(text: string): Array<{ name: string; match: string }> {
  const hits: Array<{ name: string; match: string }> = [];
  for (const pat of SECRET_PATTERNS) {
    pat.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pat.regex.exec(text)) !== null) {
      const token = m[0];
      // Test placeholder patterns ONLY against the matched token, never the surrounding line
      if (!PLACEHOLDER_SECRET_RE.test(token)) {
        hits.push({ name: pat.name, match: token });
        break;
      }
    }
  }
  return hits;
}

export function redactSecrets(text: string): string {
  let redacted = text;
  for (const pat of SECRET_PATTERNS) {
    pat.regex.lastIndex = 0;
    redacted = redacted.replace(pat.regex, (token) =>
      PLACEHOLDER_SECRET_RE.test(token) ? token : '[REDACTED_SECRET]',
    );
  }
  return redacted;
}

/**
 * Safely resolves a repository-relative path inside `cwd`.
 * Prevents sibling-prefix traversal (`../repo-other`), absolute path overrides,
 * NUL bytes, and symlink escapes outside the repository root.
 */
export function resolveSafeRepoPath(cwd: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
    return null;
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(cwd));
  } catch {
    return null;
  }

  const candidate = resolve(realRoot, relPath);
  const preRel = relative(realRoot, candidate);
  if (!preRel || preRel.startsWith('..') || isAbsolute(preRel)) {
    return null;
  }

  let stat;
  try {
    stat = lstatSync(candidate);
  } catch {
    return null;
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return null;
  }

  const realRel = relative(realRoot, realTarget);
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
    return null;
  }

  return realTarget;
}
