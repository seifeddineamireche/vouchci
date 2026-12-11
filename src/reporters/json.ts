import type { Finding, RuleMeta, VouchReport } from '../types.js';
import { BUILTIN_RULES } from '../engine.js';
import { normalizePosixPath } from '../config.js';

export function formatJson(report: VouchReport): string {
  return JSON.stringify(report, null, 2);
}

function toSarifLevel(severity: Finding['severity']): 'error' | 'warning' | 'note' {
  if (severity === 'error') return 'error';
  if (severity === 'warning') return 'warning';
  return 'note';
}

function toSarifUri(filePath: string): string {
  return normalizePosixPath(filePath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function securitySeverityScore(ruleId: string): string | undefined {
  if (!ruleId.startsWith('security/')) return undefined;
  if (
    ruleId === 'security/hardcoded-secret' ||
    ruleId === 'security/mcp-hardcoded-secret' ||
    ruleId === 'security/mcp-dangerous-command' ||
    ruleId === 'security/prompt-injection'
  ) {
    return '8.5';
  }
  if (ruleId === 'security/mcp-broad-filesystem' || ruleId === 'security/mcp-insecure-url') {
    return '7.5';
  }
  return '5.5';
}

export function formatSarif(report: VouchReport): string {
  const knownRules = new Map<string, RuleMeta>(BUILTIN_RULES.map((r) => [r.id, r]));
  for (const custom of report.customRules ?? []) {
    knownRules.set(custom.id, custom);
  }

  const orderedRuleIds = Array.from(new Set(report.findings.map((f) => f.ruleId)));
  const ruleIndexMap = new Map<string, number>(orderedRuleIds.map((id, idx) => [id, idx]));

  const rules = orderedRuleIds.map((id) => {
    const meta = knownRules.get(id);
    const firstFinding = report.findings.find((f) => f.ruleId === id);
    const desc = meta?.description ?? id;
    const secScore = securitySeverityScore(id);

    return {
      id,
      name: id.replace(/[^A-Za-z0-9]/g, '_'),
      shortDescription: { text: desc },
      fullDescription: { text: desc },
      help: {
        text: desc,
        markdown: `**${id}**\n\n${desc}`,
      },
      defaultConfiguration: {
        level: toSarifLevel(firstFinding?.severity ?? 'warning'),
      },
      properties: {
        tags: meta ? ['vouchci', meta.pillar, ...(meta.pillar === 'security' ? ['security'] : [])] : ['vouchci'],
        ...(secScore ? { 'security-severity': secScore } : {}),
      },
    };
  });

  const results = report.findings.map((f) => {
    const startLine = Math.max(1, f.line ?? 1);
    const endLine = f.endLine && f.endLine >= startLine ? f.endLine : undefined;

    return {
      ruleId: f.ruleId,
      ruleIndex: ruleIndexMap.get(f.ruleId) ?? 0,
      level: toSarifLevel(f.severity),
      message: {
        text: f.suggestion ? `${f.message} (${f.suggestion})` : f.message,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri: toSarifUri(f.file),
              uriBaseId: '%SRCROOT%',
            },
            region: {
              startLine,
              ...(endLine ? { endLine } : {}),
            },
          },
        },
      ],
    };
  });

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'VouchCI',
            version: report.version,
            informationUri: 'https://github.com/seifeddineamireche/vouchci',
            rules,
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
