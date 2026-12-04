/**
 * Learning from work that was KEPT — code that actually got committed into
 * the repo's main line — and only after the developer said yes.
 *
 *   Permission     asked once per scope (personal / company), stored in
 *                  team.json `learning`.  No answer = no learning.  Off can
 *                  be set at any time; `mod8 forget <project>` removes what
 *                  was taken.
 *   What counts    commits reachable from the main branch (origin/HEAD, else
 *                  HEAD), not merges, written by this developer (git
 *                  user.email), small enough to read (diff ≤ 40 KB).
 *   The request    what the developer typed to Claude Code in that repo
 *                  between the previous commit and this one (if that source
 *                  is on); otherwise the commit message.
 *   The answer     the commit itself (message + diff), scrubbed of secrets.
 *   Result         a PENDING example: nothing is learned until the developer
 *                  says `learn` on it (`mod8 team examples`).  Company
 *                  examples still wait for an admin.
 *   Kept           which mod8 member's work was followed by a commit within
 *                  2 hours — "changes that made it into the code".
 *
 * Client-data repos (marker file or blockedRepos) are never read.
 */

import { execFileSync } from 'node:child_process';
import { readHistory } from '../claudecode/reader.js';
import { readAll, type TurnRow } from '../storage/turnLedger.js';
import { addExample, type Scope } from './examples.js';
import { isBlockedRepo, loadTeam, readJson, repoKey, saveTeam, teamDir, writeJson, type TeamConfig } from './paths.js';

export type Consent = 'on' | 'off' | 'unset';

export interface LearningConfig {
  personal?: 'on' | 'off';
  company?: 'on' | 'off';
  sources: { mod8: boolean; claudeCode: boolean };
  decidedAt?: number;
}

export const DEFAULT_LEARNING: LearningConfig = { sources: { mod8: true, claudeCode: true } };

export function learningOf(t: TeamConfig): LearningConfig {
  const l = t.learning ?? {};
  return { ...l, sources: { ...DEFAULT_LEARNING.sources, ...(l.sources ?? {}) } };
}

export function consentFor(l: LearningConfig, scope: Scope): Consent {
  return l[scope] ?? 'unset';
}

export async function getLearning(): Promise<LearningConfig> {
  return learningOf(await loadTeam());
}

export async function setConsent(scope: Scope, value: 'on' | 'off', now = Date.now()): Promise<LearningConfig> {
  const t = await loadTeam();
  if (scope === 'company' && value === 'on' && !t.company) {
    throw new Error('no company set: run `mod8 team company <name>` first, then turn company learning on');
  }
  const l = learningOf(t);
  l[scope] = value;
  l.decidedAt = now;
  t.learning = l;
  await saveTeam(t);
  return l;
}

export async function setSources(sources: Partial<LearningConfig['sources']>): Promise<LearningConfig> {
  const t = await loadTeam();
  const l = learningOf(t);
  l.sources = { ...l.sources, ...sources };
  t.learning = l;
  await saveTeam(t);
  return l;
}

/** The permission screen.  Plain words: what is read, what is kept, what never leaves. */
export function consentScreen(scope: Scope, l: LearningConfig, company?: string): string {
  const who = scope === 'personal' ? 'your own projects' : `work you do for ${company ?? 'your company'}`;
  const L = [
    `Let mod8 learn from ${who}?`,
    '',
    'What mod8 looks at',
    '  - Changes you committed to the main branch (only your commits, never other people\'s)',
    l.sources.claudeCode ? '  - What you asked Claude Code in that project just before the commit' : '  - (Claude Code requests: off)',
    l.sources.mod8 ? '  - Which mod8 model did the work, so it can see which models\' changes you kept' : '  - (mod8 work log: off)',
    '',
    'What it does with it',
    '  - Makes a short example: the request, and the change you kept',
    '  - Removes keys, passwords, tokens and email addresses first',
    '  - Saves it ONLY on this computer, waiting for you: nothing is learned until you say "learn" on it',
    scope === 'company'
      ? '  - Company examples are kept apart from your personal ones, and an admin must also agree'
      : '  - Personal examples are kept apart from any company work',
    '',
    'What it never does',
    '  - Never reads a project marked as client data (.mod8-client-data file)',
    '  - Never sends code or examples to mod8.ai: the website only gets counts',
    '  - Never trains anything without a second yes from you',
    '',
    'Change your mind any time: mod8 team learning off --scope ' + scope + '   ·   remove a project: mod8 forget <project>',
  ];
  return L.join('\n');
}

// ── git ─────────────────────────────────────────────────────────────

const git = (root: string, args: string[], maxBuffer = 16 * 1024 * 1024): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'ignore'] });

function tryGit(root: string, args: string[]): string | null {
  try { return git(root, args).trim(); } catch { return null; }
}

/** The main line: origin's default branch if known, else HEAD. */
export function mainRef(root: string): string {
  const r = tryGit(root, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
  return r && r !== 'origin/HEAD' ? r : 'HEAD';
}

export interface KeptCommit { sha: string; ts: number; email: string; subject: string; body: string; files: string[] }

export function keptCommits(root: string, opts: { sinceMs: number; email?: string; max: number }): KeptCommit[] {
  const ref = mainRef(root);
  const sep = '\x1e';
  const raw = tryGit(root, ['log', ref, '--no-merges', `--since=${Math.floor(opts.sinceMs / 1000)}`, `--max-count=${opts.max * 5}`,
    `--format=${sep}%H%x1f%ct%x1f%ae%x1f%s%x1f%b%x1f`, '--name-only']);
  if (!raw) return [];
  const out: KeptCommit[] = [];
  for (const chunk of raw.split(sep)) {
    if (!chunk.trim()) continue;
    const [sha, ct, email, subject, body, rest] = chunk.split('\x1f');
    if (!sha || !ct) continue;
    if (opts.email && email?.toLowerCase() !== opts.email.toLowerCase()) continue;
    out.push({ sha, ts: Number(ct) * 1000, email: email ?? '', subject: subject ?? '', body: (body ?? '').trim(), files: (rest ?? '').split('\n').map((s) => s.trim()).filter(Boolean) });
  }
  return out; // newest first
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$/i;
const NOISE_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.(js|css)|dist\/.*)$/;

export function jobKindFor(files: string[]): 'tests' | 'code' | null {
  const real = files.filter((f) => !NOISE_FILE.test(f));
  if (!real.length) return null;
  return real.every((f) => TEST_FILE.test(f)) ? 'tests' : 'code';
}

// ── seen commits + kept counts ──────────────────────────────────────

interface Learned { v: 1; shas: string[]; kept: Record<string, { checked: number; kept: number }>; turns: number[] }

const learnedPath = (key: string) => teamDir('learned', `${key}.json`);

async function loadLearned(key: string): Promise<Learned> {
  const l = await readJson<Partial<Learned>>(learnedPath(key), {});
  return { v: 1, shas: l.shas ?? [], kept: l.kept ?? {}, turns: l.turns ?? [] };
}

export const KEPT_WINDOW_MS = 2 * 60 * 60 * 1000;

/** For each mod8 work turn (code/tests, finished ok) inside the scanned
 *  span: was a kept commit made within 2 hours after it? */
export function keptByMember(turns: TurnRow[], commitTimes: number[], window = KEPT_WINDOW_MS): Record<string, { checked: number; kept: number }> {
  const out: Record<string, { checked: number; kept: number }> = {};
  for (const t of turns) {
    if (t.jobKind !== 'code' && t.jobKind !== 'tests') continue;
    if (t.outcome !== 'ok') continue;
    const m = `${t.provider}/${t.model}`;
    const e = (out[m] ??= { checked: 0, kept: 0 });
    e.checked++;
    if (commitTimes.some((c) => c >= t.ts && c - t.ts <= window)) e.kept++;
  }
  return out;
}

// ── the run ─────────────────────────────────────────────────────────

export class NoConsentError extends Error {
  constructor(public scope: Scope, public state: Consent) {
    super(state === 'off'
      ? `learning is off for ${scope} work. Turn it on: mod8 team learning on --scope ${scope}`
      : `mod8 has not asked you yet. See what it would read and say yes or no: mod8 team learning`);
  }
}

export interface LearnResult {
  repo: string;
  scope: Scope;
  scanned: number;
  added: Array<{ id: string; jobKind: string; subject: string; from: 'claude-code' | 'commit-message'; redactions: number }>;
  skipped: Array<{ sha: string; why: string }>;
  kept: Record<string, { checked: number; kept: number }>;
}

export const MAX_DIFF_BYTES = 40_000;

export async function learnFromRepo(input: { root: string; scope: Scope; sinceMs?: number; max?: number; now?: number }): Promise<LearnResult> {
  const now = input.now ?? Date.now();
  const t = await loadTeam();
  const l = learningOf(t);
  const c = consentFor(l, input.scope);
  if (c !== 'on') throw new NoConsentError(input.scope, c);
  const block = await isBlockedRepo(input.root);
  if (block.blocked) throw new Error(`not reading this repo: ${block.why}`);

  const key = repoKey(input.root);
  const seen = await loadLearned(key);
  const max = input.max ?? 20;
  const since = input.sinceMs ?? now - 30 * 24 * 3600 * 1000;
  const email = tryGit(input.root, ['config', 'user.email']) ?? undefined;
  const commits = keptCommits(input.root, { sinceMs: since, email, max });
  const history = l.sources.claudeCode ? await readHistory({ since, project: input.root }) : [];

  const res: LearnResult = { repo: input.root, scope: input.scope, scanned: commits.length, added: [], skipped: [], kept: {} };

  // oldest first, so "since the previous commit" is easy
  const ordered = [...commits].reverse();
  for (let i = 0; i < ordered.length && res.added.length < max; i++) {
    const cm = ordered[i]!;
    if (seen.shas.includes(cm.sha)) continue;
    const kind = jobKindFor(cm.files);
    if (!kind) { res.skipped.push({ sha: cm.sha, why: 'only lock files or build output' }); seen.shas.push(cm.sha); continue; }
    let diff: string;
    try { diff = git(input.root, ['show', '--no-color', '--format=', cm.sha, '--', ...cm.files.filter((f) => !NOISE_FILE.test(f))], 4 * MAX_DIFF_BYTES); }
    catch { res.skipped.push({ sha: cm.sha, why: 'change too big to read' }); seen.shas.push(cm.sha); continue; }
    if (!diff.trim()) { res.skipped.push({ sha: cm.sha, why: 'empty change' }); seen.shas.push(cm.sha); continue; }
    if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) { res.skipped.push({ sha: cm.sha, why: `change too big (${Math.round(Buffer.byteLength(diff) / 1000)} KB, max ${MAX_DIFF_BYTES / 1000} KB)` }); seen.shas.push(cm.sha); continue; }

    const prev = i > 0 ? ordered[i - 1]!.ts : cm.ts - 6 * 3600 * 1000;
    const asked = history.filter((h) => h.ts > prev && h.ts <= cm.ts).slice(-3).map((h) => h.text.trim()).filter((s) => s.length > 3);
    const from: 'claude-code' | 'commit-message' = asked.length ? 'claude-code' : 'commit-message';
    const prompt = asked.length ? asked.join('\n\n') : [cm.subject, cm.body].filter(Boolean).join('\n\n');
    const answer = `${cm.subject}${cm.body ? '\n\n' + cm.body : ''}\n\n${diff}`;
    const ex = await addExample({ root: input.root, scope: input.scope, jobKind: kind, prompt, answer, taskId: `commit:${cm.sha.slice(0, 12)}` });
    res.added.push({ id: ex.id, jobKind: kind, subject: cm.subject, from, redactions: ex.redactions });
    seen.shas.push(cm.sha);
  }

  if (l.sources.mod8 && commits.length) {
    const oldest = commits[commits.length - 1]!.ts - KEPT_WINDOW_MS;
    const rows = (await readAll()).filter((r): r is TurnRow => r.kind === 'turn' && r.ts >= oldest && r.ts <= now && !seen.turns.includes(r.ts));
    res.kept = keptByMember(rows, commits.map((x) => x.ts));
    for (const [m, v] of Object.entries(res.kept)) {
      const e = (seen.kept[m] ??= { checked: 0, kept: 0 });
      e.checked += v.checked;
      e.kept += v.kept;
    }
    seen.turns.push(...rows.filter((r) => r.jobKind === 'code' || r.jobKind === 'tests').map((r) => r.ts));
    seen.turns = seen.turns.slice(-5000);
  }
  await writeJson(learnedPath(key), seen);
  return res;
}

/** Kept counts across every repo learned from (for the team page). */
export async function keptTotals(): Promise<{ checked: number; kept: number; byMember: Array<{ member: string; checked: number; kept: number }> }> {
  const { promises: fs } = await import('node:fs');
  let names: string[] = [];
  try { names = (await fs.readdir(teamDir('learned'))).filter((n) => n.endsWith('.json')); } catch { /* none yet */ }
  const by: Record<string, { checked: number; kept: number }> = {};
  for (const n of names) {
    const l = await loadLearned(n.replace(/\.json$/, ''));
    for (const [m, v] of Object.entries(l.kept)) {
      const e = (by[m] ??= { checked: 0, kept: 0 });
      e.checked += v.checked;
      e.kept += v.kept;
    }
  }
  const byMember = Object.entries(by).map(([member, v]) => ({ member, ...v })).sort((a, b) => b.checked - a.checked);
  return { checked: byMember.reduce((s, x) => s + x.checked, 0), kept: byMember.reduce((s, x) => s + x.kept, 0), byMember };
}

export function renderLearn(r: LearnResult): string {
  const L: string[] = [];
  L.push(`${r.scope} · looked at ${r.scanned} of your kept commit${r.scanned === 1 ? '' : 's'}`);
  if (!r.added.length) L.push('  nothing new to learn from');
  for (const a of r.added) L.push(`  + ${a.id} [${a.jobKind}] ${a.subject.slice(0, 70)}  (request from ${a.from === 'claude-code' ? 'Claude Code' : 'commit message'}${a.redactions ? `, ${a.redactions} secret${a.redactions === 1 ? '' : 's'} removed` : ''})`);
  for (const s of r.skipped.slice(0, 5)) L.push(`  - skipped ${s.sha.slice(0, 7)}: ${s.why}`);
  if (r.skipped.length > 5) L.push(`  - and ${r.skipped.length - 5} more skipped`);
  const k = Object.entries(r.kept);
  if (k.length) {
    L.push('Kept in the code (mod8 work followed by a commit within 2 hours)');
    for (const [m, v] of k) L.push(`  ${m.padEnd(36)} ${v.kept} of ${v.checked}`);
  }
  if (r.added.length) L.push(`Nothing is learned yet. Look at them and decide: mod8 team examples list`);
  return L.join('\n');
}
