/**
 * The turn ledger: ONE file that records every work turn mod8 runs.
 *
 *   $MOD8_CONFIG_DIR/ledger.jsonl   (default ~/.config/mod8/ledger.jsonl)
 *
 * Replaces the two stores that never agreed with each other:
 *   - routing.jsonl        (only logged panel recommendations, and only for
 *                           non-ride-along topics, so tests/review/bug-fix
 *                           turns were invisible)
 *   - routing-prefs.json   (lived in ~/.mod8, a DIFFERENT folder, and held
 *                           only counters with no way to audit them)
 *
 * Now every work turn writes one `turn` row with its job kind, provider,
 * model, tokens, cost, duration and outcome.  Panel recommendations write
 * a `recommend` row; the user switching away from a recommendation writes
 * an `override` row (and the next turn carries `overrideOf`).  `/why`
 * reads this file, and routing preferences are DERIVED from it, so there
 * is one source of truth.
 *
 * Rotation, not truncation: past MAX_BYTES the file is renamed to
 * ledger.1.jsonl (replacing the previous one) and a fresh file starts.
 * Rows are never cut in half and the previous generation stays readable.
 *
 * Best-effort I/O: a write failure never breaks a turn.
 */

import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LEDGER_VERSION = 1;
const MAX_BYTES = 1024 * 1024;

export type JobKind = 'plan' | 'code' | 'tests' | 'review' | 'other';
export const JOB_KINDS: JobKind[] = ['plan', 'code', 'tests', 'review', 'other'];

export type TurnOutcome = 'ok' | 'error' | 'aborted';

export interface TurnRow {
  v: number;
  kind: 'turn';
  ts: number;
  jobKind: JobKind;
  topic: string;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  durationMs: number;
  outcome: TurnOutcome;
  error?: string;
  promptDigest: string;
  /** What the panel recommended for this topic this session, if anything. */
  recommended?: string;
  /** Set when the turn ran on a provider other than the recommended one. */
  overrideOf?: string;
  /** 'chat' for real turns, 'dev' for rows written by dev commands. */
  source: 'chat' | 'dev';
}

export interface RecommendRow {
  v: number;
  kind: 'recommend';
  ts: number;
  jobKind: JobKind;
  topic: string;
  recommended: string;
  candidates: string[];
  reason: string;
  personalized: boolean;
  promptDigest: string;
}

export interface OverrideRow {
  v: number;
  kind: 'override';
  ts: number;
  topic: string;
  /** The provider the user moved to. */
  provider: string;
  /** The provider mod8 had recommended. */
  overrideOf: string;
}

/** A mechanically checked job (tests ran / review named the fixed line).
 *  Written by real experiment runs, never by simulations.  This is the
 *  evidence the learned router reads. */
export interface CheckRow {
  v: number;
  kind: 'check';
  ts: number;
  jobKind: JobKind;
  member: string;
  passed: boolean;
  costUsd: number;
  durationMs: number;
  taskId: string;
  source: 'experiment' | 'chat' | 'dev';
}

export type LedgerRow = TurnRow | RecommendRow | OverrideRow | CheckRow;

/** Resolved at call time so tests (and the verify sandbox) can point
 *  MOD8_CONFIG_DIR somewhere else per process. */
export function ledgerDir(): string {
  return process.env['MOD8_CONFIG_DIR'] ?? join(homedir(), '.config', 'mod8');
}
export function ledgerPath(): string {
  return join(ledgerDir(), 'ledger.jsonl');
}
function rotatedPath(): string {
  return join(ledgerDir(), 'ledger.1.jsonl');
}

type NewRow =
  | Omit<TurnRow, 'v'>
  | Omit<RecommendRow, 'v'>
  | Omit<OverrideRow, 'v'>
  | Omit<CheckRow, 'v'>;

export async function appendRow(row: NewRow): Promise<void> {
  try {
    await fs.mkdir(ledgerDir(), { recursive: true });
    const line = JSON.stringify({ v: LEDGER_VERSION, ...row }) + '\n';
    try {
      const stat = await fs.stat(ledgerPath());
      if (stat.size + line.length > MAX_BYTES) {
        await fs.rename(ledgerPath(), rotatedPath());
      }
    } catch {
      /* no file yet */
    }
    await fs.appendFile(ledgerPath(), line, { mode: 0o600 });
  } catch {
    /* the ledger is a record, never a reason to fail a turn */
  }
}

async function readFileRows(path: string): Promise<LedgerRow[]> {
  let raw: string;
  try {
    raw = await fs.readFile(path, 'utf8');
  } catch {
    return [];
  }
  const out: LedgerRow[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as LedgerRow;
      if (row && typeof row === 'object' && typeof row.kind === 'string') out.push(row);
    } catch {
      /* skip a torn line */
    }
  }
  return out;
}

/** All rows, oldest first, across the rotated file and the live one. */
export async function readAll(): Promise<LedgerRow[]> {
  return [...(await readFileRows(rotatedPath())), ...(await readFileRows(ledgerPath()))];
}

/** The newest n rows, newest first. */
export async function readRecent(n: number): Promise<LedgerRow[]> {
  const all = await readAll();
  return all.slice(-n).reverse();
}

/** FNV-1a 32-bit hex digest.  The ledger stores this, never the prompt. */
export function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ── Job kind ────────────────────────────────────────────────────────

const REVIEW_RE =
  /\b(review|code review|look over|go over|critique|audit|pull request|pr\s*#?\d+|the diff|this diff|my diff|my changes|these changes)\b/;
const TESTS_RE =
  /\b(tests?|testing|unit[- ]tests?|e2e|integration tests?|spec|specs|jest|vitest|pytest|mocha|tdd|test coverage|coverage)\b/;
const WRITE_TESTS_RE =
  /\b(write|add|create|generate|cover|fix)\b[^.?!]{0,40}\b(tests?|specs?|coverage)\b/;
const PLAN_RE =
  /\b(plan|design|architect|architecture|approach|how should (i|we)|strategy|outline|proposal|trade-?offs?)\b/;
const CODE_RE =
  /\b(implement|add|build|create|write|fix|refactor|rename|change|update|edit|remove|delete|migrate|bug|error|crash|function|class|component|endpoint|route|file|module|script|api|css|query)\b/;

/** What kind of job is this prompt?  Deterministic keyword rules, so a
 *  row can be re-checked later.  Order matters:
 *    1. "write/add tests ..." is tests even if it mentions review.
 *    2. review language wins over test language ("review the tests").
 *    3. tests, then plan, then code; everything else is other. */
export function classifyJobKind(prompt: string): JobKind {
  const t = prompt.toLowerCase();
  if (WRITE_TESTS_RE.test(t)) return 'tests';
  if (REVIEW_RE.test(t)) return 'review';
  if (TESTS_RE.test(t)) return 'tests';
  if (PLAN_RE.test(t)) return 'plan';
  if (CODE_RE.test(t)) return 'code';
  return 'other';
}

// ── Derived views ───────────────────────────────────────────────────

/** Per-topic provider counts from successful turns.  This is what
 *  routing preferences are built from. */
export function pickCounts(rows: LedgerRow[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const r of rows) {
    if (r.kind !== 'turn' || r.outcome !== 'ok') continue;
    const byProv = (out[r.topic] ??= {});
    byProv[r.provider] = (byProv[r.provider] ?? 0) + 1;
  }
  return out;
}

export interface JobKindSummary {
  jobKind: JobKind;
  turns: number;
  ok: number;
  errors: number;
  costUsd: number;
  byProvider: Record<string, number>;
}

export function summarizeByJobKind(rows: LedgerRow[]): JobKindSummary[] {
  const map = new Map<JobKind, JobKindSummary>();
  for (const k of JOB_KINDS) {
    map.set(k, { jobKind: k, turns: 0, ok: 0, errors: 0, costUsd: 0, byProvider: {} });
  }
  for (const r of rows) {
    if (r.kind !== 'turn') continue;
    const s = map.get(r.jobKind) ?? map.get('other')!;
    s.turns++;
    if (r.outcome === 'ok') s.ok++;
    if (r.outcome === 'error') s.errors++;
    s.costUsd += r.costUsd ?? 0;
    s.byProvider[r.provider] = (s.byProvider[r.provider] ?? 0) + 1;
  }
  return [...map.values()];
}

/** One readable line per row, for /why and dev:ledger. */
export function formatRow(r: LedgerRow, now = Date.now()): string {
  const secs = Math.max(1, Math.floor((now - r.ts) / 1000));
  const when =
    secs < 60 ? `${secs}s ago` : secs < 3600 ? `${Math.floor(secs / 60)}m ago` : `${Math.floor(secs / 3600)}h ago`;
  if (r.kind === 'recommend') {
    const tag = r.personalized ? 'your usual pick' : 'mod8 default';
    return `  ${when}  recommend  ${r.jobKind}/${r.topic}  →  ${r.recommended}  (${tag})\n    ${r.reason}`;
  }
  if (r.kind === 'check') {
    return `  ${when}  check      ${r.jobKind}  ${r.member}  ${r.passed ? 'passed' : 'failed'}  $${r.costUsd.toFixed(4)}  ${r.taskId}`;
  }
  if (r.kind === 'override') {
    return `  ${when}  override   ${r.topic}  ${r.overrideOf} → ${r.provider}  (your call)`;
  }
  const cost = typeof r.costUsd === 'number' ? `  $${r.costUsd.toFixed(4)}` : '';
  const dur = `  ${(r.durationMs / 1000).toFixed(1)}s`;
  const ov = r.overrideOf ? `  (instead of ${r.overrideOf})` : '';
  const err = r.outcome === 'error' && r.error ? `\n    error: ${r.error}` : '';
  return `  ${when}  turn       ${r.jobKind}/${r.topic}  ${r.provider} ${r.model}  ${r.outcome}${cost}${dur}${ov}${err}`;
}
