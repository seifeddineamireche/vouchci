export type Severity = 'error' | 'warning' | 'info';

export type RuleLevel = 'off' | Severity;

export type Pillar = 'slop' | 'test-honesty' | 'mutation' | 'agent-budget' | 'security';

export type Verdict = 'pass' | 'warn' | 'fail';

export type FailOn = 'error' | 'warning' | 'never';

export interface Finding {
  ruleId: string;
  pillar: Pillar;
  severity: Severity;
  file: string;
  line?: number;
  endLine?: number;
  message: string;
  suggestion?: string;
  snippet?: string;
}

export interface DiffLine {
  lineNumber: number;
  content: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  addedLines: DiffLine[];
  removedLines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  isBinary: boolean;
  hunks: DiffHunk[];
  addedLineNumbers: Set<number>;
  removedLineNumbers: Set<number>;
}

export interface TokenFileDelta {
  file: string;
  kind: 'instructions' | 'mcp-config';
  baseTokens: number;
  headTokens: number;
  deltaTokens: number;
  deltaPercent: number;
  securityIssues: number;
}

export interface AgentBudgetSummary {
  files: TokenFileDelta[];
  totalBaseTokens: number;
  totalHeadTokens: number;
  totalDeltaTokens: number;
  totalDeltaPercent: number;
  budgetExceeded: boolean;
}

export type MutantOutcome = 'killed' | 'survived' | 'timeout' | 'error';

export interface MutantRecord {
  file: string;
  line: number;
  operator: string;
  original: string;
  mutated: string;
  outcome: MutantOutcome;
  durationMs: number;
}

export interface MutationSummary {
  enabled: boolean;
  executed: boolean;
  skippedReason?: string;
  baselinePassed: boolean;
  minKillRate: number;
  totalMutants: number;
  killed: number;
  survived: number;
  timeouts: number;
  errors: number;
  killRate: number;
  mutants: MutantRecord[];
}

export interface BudgetConfig {
  maxAddedTokens: number;
  maxPercentIncrease: number;
  maxTotalTokens: number;
}

export interface MutationConfig {
  enabled: boolean;
  testCommand?: string;
  maxMutants: number;
  timeoutMs: number;
  minKillRate: number;
}

export interface RuleContext {
  /** Folder in which VouchCI runs. */
  cwd: string;
  /** Root of the repository, which the paths in `files` are relative to. The same as `cwd` when it is not set. */
  repoRoot?: string;
  files: DiffFile[];
  config: VouchConfig;
  readHeadFile: (filePath: string) => string | null;
  readBaseFile: (filePath: string) => string | null;
}

export interface RulePlugin {
  id: string;
  pillar: Pillar;
  description: string;
  defaultSeverity: Severity;
  run: (ctx: RuleContext) => Promise<Finding[]> | Finding[];
}

export interface VouchConfig {
  ignore: string[];
  failOn: FailOn;
  rules: Record<string, RuleLevel>;
  budget: BudgetConfig;
  mutation: MutationConfig;
  plugins: RulePlugin[];
}

export interface AnalyzeOptions {
  cwd?: string;
  base?: string;
  head?: string;
  staged?: boolean;
  rawDiff?: string;
  config?: Partial<VouchConfig>;
  mutate?: boolean;
  testCommand?: string;
  trustConfig?: boolean;
  failOn?: FailOn;
}

export interface RuleMeta {
  id: string;
  pillar: Pillar;
  description: string;
}

export interface VouchReport {
  version: string;
  timestamp: string;
  baseRef: string;
  headRef: string;
  filesAnalyzed: number;
  linesAdded: number;
  linesRemoved: number;
  score: number;
  verdict: Verdict;
  findings: Finding[];
  budget: AgentBudgetSummary;
  mutation: MutationSummary;
  customRules?: RuleMeta[];
  durationMs: number;
}
