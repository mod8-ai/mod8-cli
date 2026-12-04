/**
 * Stage 3 — the routing experiment: same unseen tasks, four arms.
 *
 *   baseline  the developer's default member for every job (Claude for most)
 *   static    today's topic router + star table (ride-along topics such as
 *             testing keep the default, exactly like the chat does today)
 *   cheapest  the cheapest member every time (shows the floor)
 *   learned   the new router, reading ONLY evidence from the seen set
 *
 * Modes:
 *   mock     the simulation team (MOCK_TEAM) through MockLanguageModelV3:
 *            $0, offline, and every tests answer is still checked for real
 *            in a worktree.  Results are marked simulated and prove the
 *            pipeline, not any model's quality.
 *   dry-run  prints the calls it would make and the expected spend.
 *   real     real members; refuses to start unless the estimate is within
 *            --spend-cap, and stops the moment actual spend reaches it.
 *
 * The learned arm's evidence comes from a calibration pass over SEEN tasks.
 * Unseen tasks never feed it.
 */

import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkReviewJob, checkTestsJob, createWorktree, removeWorktree, type Worktree } from './checks.js';
import { MOCK_TEAM, parseMember, priceOf, runJob, type Member } from './members.js';
import { route, verifyReason, type Evidence } from './router.js';
import { estimateTokens, loadTaskSet, taskSetPath, type Task, type TaskKind, type TaskSet } from './tasks.js';
import { probeTests } from './probe.js';
import { loadTeam, readJson, teamDir, writeJson } from './paths.js';
import { classifyTopic, comparisonFor } from '../agent/topicRouter.js';
import { appendRow } from '../storage/turnLedger.js';

export type Arm = 'baseline' | 'static' | 'cheapest' | 'learned';
export const ARMS: Arm[] = ['baseline', 'static', 'cheapest', 'learned'];

export interface ExperimentOptions {
  repo: string;
  mode: 'mock' | 'real' | 'dry-run';
  members?: string[]; // real/dry-run; mock uses MOCK_TEAM
  defaultMember?: string;
  perKind?: number; // unseen tasks per kind (default: all)
  calibPerKind?: number; // seen tasks per kind for calibration
  spendCapUsd?: number;
  seed?: string;
  kinds?: TaskKind[];
}

export interface JobRecord {
  arm: Arm | 'calibration';
  taskId: string;
  kind: TaskKind;
  member: string;
  passed: boolean;
  detail: string;
  costUsd: number;
  durationMs: number;
  fallbackFired: boolean;
  fallbackMember?: string;
  reason?: string;
  reasonHonest?: boolean;
  reasonCheck?: string;
  reused?: boolean;
  findings?: number;
  error?: string;
}

export interface ArmSummary {
  arm: Arm;
  jobs: number;
  passed: number;
  passRate: number;
  costUsd: number;
  avgMs: number;
  fallbacks: number;
  reasons: number;
  reasonsHonest: number;
  byKind: Record<string, { jobs: number; passed: number; costUsd: number }>;
}

export interface ExperimentResult {
  v: 1;
  id: string;
  repo: string;
  head: string;
  startedAt: number;
  finishedAt: number;
  mode: 'mock' | 'real';
  simulated: boolean;
  members: string[];
  defaultMember: string;
  qualityBar: number;
  calibration: { jobs: number; costUsd: number };
  tasks: { unseen: string[]; seen: string[]; note?: string };
  jobs: JobRecord[];
  arms: ArmSummary[];
  verdict: string;
  /** Real money sent to providers.  Always 0 for a mock run. */
  spentUsd: number;
  /** Mock runs only: what the same tokens would cost at list price.  Never counts against --spend-cap. */
  simulatedCostUsd?: number;
  /** Job kinds with too few unseen jobs to judge (fewer than MIN_UNSEEN_PER_KIND). */
  thinKinds?: string[];
  externalCalls: number;
  stoppedAtCap: boolean;
}

export interface DryRunLine { member: string; calls: number; inputTokens: number; outputTokens: number; usd: number }
export interface DryRun {
  repo: string;
  unseen: number;
  seen: number;
  lines: DryRunLine[];
  totalUsd: number;
  worstCaseUsd: number;
  note: string;
}

const DEFAULT_REAL_MEMBERS = ['anthropic/claude-sonnet-4-6', 'deepseek/deepseek-chat', 'google/gemini-2.5-flash', 'local/probe'];

function pickTasks(tasks: Task[], split: 'seen' | 'unseen', kinds: TaskKind[], perKind?: number): Task[] {
  const out: Task[] = [];
  for (const k of kinds) {
    // newest first for unseen (the most "future" work), oldest first for seen
    const ofKind = tasks.filter((t) => t.kind === k && t.split === split).sort((a, b) => (split === 'unseen' ? b.ts - a.ts : a.ts - b.ts));
    out.push(...(perKind ? ofKind.slice(0, perKind) : ofKind));
  }
  return out;
}

/** What today's chat would use: topic router for non-ride-along topics,
 *  the developer's default otherwise. */
function staticPick(task: Task, members: Member[], defaultMember: string): string {
  const text = task.kind === 'tests' ? `write tests for ${task.fn} in ${task.file}` : `review this change\n${task.diff.slice(0, 2000)}`;
  const providers = [...new Set(members.filter((m) => m.kind === 'external' || m.kind === 'mock').map((m) => (m.kind === 'mock' ? mockProvider(m.id) : m.provider)))];
  const comp = comparisonFor(classifyTopic(text), providers);
  if (!comp) return defaultMember;
  const hit = members.find((m) => (m.kind === 'mock' ? mockProvider(m.id) : m.provider) === comp.recommendedProvider);
  return hit?.id ?? defaultMember;
}
function mockProvider(id: string): string {
  return id === 'mock/claude' ? 'anthropic' : id === 'mock/deepseek' ? 'deepseek' : id === 'mock/flash' ? 'google' : id;
}

function cheapestPick(task: Task, members: Member[]): string {
  const e = estimateTokens(task);
  const able = members.filter((m) => !(m.kind === 'probe' && task.kind === 'review'));
  return [...able].sort((a, b) => priceOf(a, e.input, e.output) - priceOf(b, e.input, e.output) || a.id.localeCompare(b.id))[0]!.id;
}

/** For mock runs: which tests tasks the local writer can pass.  Cached in
 *  the task set file. */
export async function ensureProbeSolves(set: TaskSet, log: (s: string) => void = () => {}): Promise<Record<string, boolean>> {
  const todo = set.tasks.filter((t) => t.kind === 'tests' && set.probeSolves?.[t.id] === undefined);
  if (!todo.length) return set.probeSolves ?? {};
  log(`checking which of ${todo.length} test jobs the local writer can solve (once, cached)`);
  const parent = mkdtempSync(join(tmpdir(), 'mod8-fair-'));
  const wt = createWorktree(set.repo, parent, 'fair');
  set.probeSolves ??= {};
  try {
    for (const t of todo) {
      if (t.kind !== 'tests') continue;
      set.probeSolves[t.id] = (await checkTestsJob(wt, t, probeTests(wt, t).code)).passed;
    }
  } finally {
    removeWorktree(wt);
    rmSync(parent, { recursive: true, force: true });
  }
  await writeJson(taskSetPath(set.repo), set);
  return set.probeSolves;
}

export function resolveMembers(opts: ExperimentOptions): { members: Member[]; defaultMember: string } {
  if (opts.mode === 'mock') {
    const members = opts.members?.length ? MOCK_TEAM.filter((m) => opts.members!.includes(m.id)) : MOCK_TEAM;
    if (!members.length) throw new Error(`mock members are: ${MOCK_TEAM.map((m) => m.id).join(', ')}`);
    return { members, defaultMember: opts.defaultMember ?? members[0]!.id };
  }
  const ids = opts.members?.length ? opts.members : DEFAULT_REAL_MEMBERS;
  return { members: ids.map(parseMember), defaultMember: opts.defaultMember ?? ids[0]! };
}

// ── dry run ─────────────────────────────────────────────────────────

export async function dryRun(opts: ExperimentOptions): Promise<DryRun> {
  const set = await loadTaskSet(opts.repo);
  if (!set) throw new Error('no task set for this repo: run `mod8 team tasks build` first');
  const kinds = opts.kinds ?? ['tests', 'review'];
  const { members, defaultMember } = resolveMembers({ ...opts, mode: opts.mode === 'mock' ? 'mock' : 'real' });
  const unseen = pickTasks(set.tasks, 'unseen', kinds, opts.perKind);
  const seen = pickTasks(set.tasks, 'seen', kinds, opts.calibPerKind);
  const acc = new Map<string, DryRunLine>();
  const add = (m: Member, t: Task, times = 1) => {
    if (m.kind === 'probe' && t.kind === 'review') return;
    const e = estimateTokens(t);
    const l = acc.get(m.id) ?? { member: m.id, calls: 0, inputTokens: 0, outputTokens: 0, usd: 0 };
    l.calls += times;
    if (m.kind !== 'probe') {
      l.inputTokens += e.input * times;
      l.outputTokens += e.output * times;
    }
    l.usd += priceOf(m, e.input, e.output) * times;
    acc.set(m.id, l);
  };
  // calibration: every member on every seen task
  for (const t of seen) for (const m of members) add(m, t);
  // arms: one call per distinct member per unseen task (results are shared
  // between arms that pick the same member).  Upper bound: every member.
  for (const t of unseen) for (const m of members) add(m, t);
  const lines = [...acc.values()].sort((a, b) => b.usd - a.usd);
  const totalUsd = lines.reduce((a, l) => a + l.usd, 0);
  // worst case: learned arm falls back to the default on every unseen task
  const dm = members.find((m) => m.id === defaultMember)!;
  const fb = unseen.reduce((a, t) => {
    const e = estimateTokens(t);
    return a + priceOf(dm, e.input, e.output);
  }, 0);
  return {
    repo: opts.repo,
    unseen: unseen.length,
    seen: seen.length,
    lines,
    totalUsd,
    worstCaseUsd: totalUsd + fb,
    note: 'Estimate from prompt length (≈3.5 chars/token) and fixed answer sizes (tests 1,500, review 700 tokens) at list prices. Nothing was sent.',
  };
}

// ── run ─────────────────────────────────────────────────────────────

export function experimentsDir(): string {
  return teamDir('experiments');
}

export async function runExperiment(opts: ExperimentOptions, log: (s: string) => void = () => {}): Promise<ExperimentResult> {
  if (opts.mode === 'dry-run') throw new Error('use dryRun() for dry-run');
  const set = await loadTaskSet(opts.repo);
  if (!set) throw new Error('no task set for this repo: run `mod8 team tasks build` first');
  const team = await loadTeam();
  const kinds = opts.kinds ?? ['tests', 'review'];
  const { members, defaultMember } = resolveMembers(opts);
  const seed = opts.seed ?? 's1';

  if (opts.mode === 'real') {
    if (opts.spendCapUsd === undefined) throw new Error('a real run needs --spend-cap <usd> (see `mod8 team experiment dry-run` for the estimate)');
    const est = await dryRun(opts);
    if (est.worstCaseUsd > opts.spendCapUsd) {
      throw new Error(`estimate $${est.worstCaseUsd.toFixed(2)} (worst case) is over the cap $${opts.spendCapUsd.toFixed(2)}: nothing was sent`);
    }
  }

  let pool = set.tasks;
  let fairNote = '';
  if (opts.mode === 'mock') {
    const solves = await ensureProbeSolves(set, log);
    const before = pool.filter((t) => t.kind === 'tests').length;
    pool = pool.filter((t) => t.kind !== 'tests' || solves[t.id]);
    fairNote = `mock runs use the ${pool.filter((t) => t.kind === 'tests').length} of ${before} test jobs the local writer can solve, so mock skill levels decide the outcome`;
  }
  const unseen = pickTasks(pool, 'unseen', kinds, opts.perKind);
  const seen = pickTasks(pool, 'seen', kinds, opts.calibPerKind);
  const id = `exp_${new Date().toISOString().slice(0, 10)}_${Math.random().toString(16).slice(2, 8)}`;
  const parent = mkdtempSync(join(tmpdir(), 'mod8-exp-'));
  const wts = new Map<string, Worktree>();
  const wtFor = (name: string) => {
    let w = wts.get(name);
    if (!w) {
      w = createWorktree(opts.repo, parent, name);
      wts.set(name, w);
    }
    return w;
  };
  const jobs: JobRecord[] = [];
  let spent = 0; // real money only
  let simulated = 0; // mock runs: list-price value of the invented tokens
  let externalCalls = 0;
  let stoppedAtCap = false;
  const cache = new Map<string, Omit<JobRecord, 'arm' | 'reason' | 'reasonHonest' | 'reasonCheck' | 'fallbackFired' | 'fallbackMember'>>();

  const doJob = async (member: Member, task: Task, wtName: string): Promise<Omit<JobRecord, 'arm' | 'reason' | 'reasonHonest' | 'reasonCheck' | 'fallbackFired' | 'fallbackMember'>> => {
    const key = `${member.id}|${task.id}`;
    const hit = cache.get(key);
    if (hit) return { ...hit, reused: true };
    if (opts.mode === 'real' && opts.spendCapUsd !== undefined && spent >= opts.spendCapUsd) {
      stoppedAtCap = true;
      throw new Error('spend cap reached');
    }
    const wt = task.kind === 'tests' ? wtFor(wtName) : null;
    try {
      const r = await runJob(member, task, { wt, seed });
      if (member.kind === 'mock') simulated += r.costUsd;
      else spent += r.costUsd;
      if (r.external) externalCalls++;
      const chk = task.kind === 'tests' ? await checkTestsJob(wt!, task, r.text) : checkReviewJob(task, r.text);
      const rec = {
        taskId: task.id,
        kind: task.kind,
        member: member.id,
        passed: chk.passed,
        detail: chk.detail,
        costUsd: r.costUsd,
        durationMs: r.durationMs,
        findings: 'findings' in chk ? chk.findings : undefined,
      };
      cache.set(key, rec);
      return rec;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      if (msg === 'spend cap reached') throw err;
      const rec = { taskId: task.id, kind: task.kind, member: member.id, passed: false, detail: 'call failed', costUsd: 0, durationMs: 0, error: msg };
      cache.set(key, rec);
      return rec;
    }
  };

  try {
    // 1. calibration on SEEN tasks → evidence for the learned arm
    const evidence: Evidence[] = [];
    log(`calibration: ${members.length} members × ${seen.length} seen tasks`);
    for (const t of seen) {
      for (const m of members) {
        if (m.kind === 'probe' && t.kind === 'review') continue;
        const r = await doJob(m, t, 'calibration');
        jobs.push({ ...r, arm: 'calibration', fallbackFired: false });
        evidence.push({ member: m.id, jobKind: t.kind, passed: r.passed, costUsd: r.costUsd, durationMs: r.durationMs });
      }
    }
    const calCost = jobs.reduce((a, j) => a + j.costUsd, 0);

    // 2. four arms on UNSEEN tasks
    const ids = members.map((m) => m.id);
    for (const arm of ARMS) {
      log(`arm ${arm}: ${unseen.length} unseen tasks`);
      for (const t of unseen) {
        let pick: string;
        let reason: string | undefined;
        let fallback: string | null = null;
        if (arm === 'baseline') pick = defaultMember;
        else if (arm === 'static') pick = staticPick(t, members, defaultMember);
        else if (arm === 'cheapest') pick = cheapestPick(t, members);
        else {
          const able = ids.filter((m) => !(m === 'local/probe' && t.kind === 'review'));
          const d = route({ jobKind: t.kind, members: able, rows: evidence, defaultMember, qualityBar: team.qualityBar });
          pick = d.member;
          reason = d.reason;
          fallback = d.fallback;
        }
        const m = members.find((x) => x.id === pick) ?? parseMember(pick);
        const r = await doJob(m, t, arm);
        const rec: JobRecord = { ...r, arm, fallbackFired: false };
        if (reason) {
          const v = verifyReason(reason, evidence, t.kind);
          rec.reason = reason;
          rec.reasonHonest = v.honest;
          rec.reasonCheck = v.why;
        }
        // fall back on QUALITY: a failed check sends the job to the default
        if (arm === 'learned' && !r.passed && fallback) {
          const fm = members.find((x) => x.id === fallback) ?? parseMember(fallback);
          const f = await doJob(fm, t, arm);
          rec.fallbackFired = true;
          rec.fallbackMember = fallback;
          rec.passed = f.passed;
          rec.detail = `${r.detail} → fallback ${fallback}: ${f.detail}`;
          rec.costUsd += f.costUsd;
          rec.durationMs += f.durationMs;
        }
        jobs.push(rec);
      }
    }

    const arms = ARMS.map((arm) => summarize(arm, jobs.filter((j) => j.arm === arm)));
    const result: ExperimentResult = {
      v: 1,
      id,
      repo: opts.repo,
      head: set.head,
      startedAt: Date.now(),
      finishedAt: Date.now(),
      mode: opts.mode,
      simulated: opts.mode === 'mock',
      members: ids,
      defaultMember,
      qualityBar: team.qualityBar,
      calibration: { jobs: jobs.filter((j) => j.arm === 'calibration').length, costUsd: calCost },
      tasks: { unseen: unseen.map((t) => t.id), seen: seen.map((t) => t.id), note: fairNote || undefined },
      jobs,
      arms,
      verdict: verdict(arms),
      spentUsd: spent,
      simulatedCostUsd: opts.mode === 'mock' ? simulated : undefined,
      thinKinds: thinKinds(unseen, kinds),
      externalCalls,
      stoppedAtCap,
    };
    await writeJson(join(experimentsDir(), `${id}.json`), result);
    // Real evidence (never simulated) joins the ledger for the Team tab.
    if (opts.mode === 'real') {
      for (const j of jobs) {
        await appendRow({ kind: 'check', ts: Date.now(), jobKind: j.kind, member: j.member, passed: j.passed, costUsd: j.costUsd, durationMs: j.durationMs, taskId: j.taskId, source: 'experiment' });
      }
    }
    return result;
  } finally {
    for (const w of wts.values()) removeWorktree(w);
    rmSync(parent, { recursive: true, force: true });
  }
}

/** Below this many unseen jobs a kind's score is mostly luck: say so. */
export const MIN_UNSEEN_PER_KIND = 5;

export function thinKinds(unseen: Task[], kinds: TaskKind[]): string[] {
  return kinds.filter((k) => unseen.filter((t) => t.kind === k).length < MIN_UNSEEN_PER_KIND);
}

function summarize(arm: Arm, js: JobRecord[]): ArmSummary {
  const byKind: ArmSummary['byKind'] = {};
  for (const j of js) {
    const k = (byKind[j.kind] ??= { jobs: 0, passed: 0, costUsd: 0 });
    k.jobs++;
    if (j.passed) k.passed++;
    k.costUsd += j.costUsd;
  }
  const passed = js.filter((j) => j.passed).length;
  const withReason = js.filter((j) => j.reason);
  return {
    arm,
    jobs: js.length,
    passed,
    passRate: js.length ? passed / js.length : 0,
    costUsd: js.reduce((a, j) => a + j.costUsd, 0),
    avgMs: js.length ? js.reduce((a, j) => a + j.durationMs, 0) / js.length : 0,
    fallbacks: js.filter((j) => j.fallbackFired).length,
    reasons: withReason.length,
    reasonsHonest: withReason.filter((j) => j.reasonHonest).length,
    byKind,
  };
}

/** The pass mark from the plan: learned ≥ baseline on quality AND cheaper
 *  or faster; or better on quality at the same cost.  Otherwise say so. */
export function verdict(arms: ArmSummary[]): string {
  const b = arms.find((a) => a.arm === 'baseline')!;
  const l = arms.find((a) => a.arm === 'learned')!;
  if (!b || !l || b.jobs === 0) return 'no unseen jobs ran';
  const q = `learned ${l.passed}/${l.jobs} vs baseline ${b.passed}/${b.jobs}`;
  const c = `$${l.costUsd.toFixed(4)} vs $${b.costUsd.toFixed(4)}`;
  if (l.reasons && l.reasonsHonest < l.reasons) return `FAIL: ${l.reasons - l.reasonsHonest} reason line(s) did not match the evidence (${q})`;
  if (l.passed >= b.passed && (l.costUsd < b.costUsd || l.avgMs < b.avgMs)) return `PASS: ${q}, cost ${c}`;
  if (l.passed > b.passed && l.costUsd <= b.costUsd * 1.05) return `PASS: better quality at the same cost (${q}, ${c})`;
  return `NOT PASSED: ${q}, cost ${c}. The router keeps the developer's default.`;
}

export async function listExperiments(): Promise<ExperimentResult[]> {
  let names: string[] = [];
  try {
    names = (await fs.readdir(experimentsDir())).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: ExperimentResult[] = [];
  for (const n of names) {
    const r = await readJson<ExperimentResult | null>(join(experimentsDir(), n), null);
    if (r) out.push(r);
  }
  return out.sort((a, b) => b.finishedAt - a.finishedAt);
}

export function renderExperiment(r: ExperimentResult): string {
  const head = `${r.id}  ${r.simulated ? 'SIMULATED (mock members, invented skill levels: proves the pipeline, not any model)' : 'REAL'}  repo ${r.repo} @ ${r.head}`;
  const rows = r.arms.map((a) => {
    const kinds = Object.entries(a.byKind).map(([k, v]) => `${k} ${v.passed}/${v.jobs}`).join(', ');
    const rs = a.reasons ? `  reasons honest ${a.reasonsHonest}/${a.reasons}` : '';
    return `  ${a.arm.padEnd(9)} ${String(a.passed).padStart(3)}/${String(a.jobs).padEnd(3)} passed  $${a.costUsd.toFixed(4).padStart(8)}  ${(a.avgMs / 1000).toFixed(1).padStart(5)}s/job  fallbacks ${a.fallbacks}${rs}   (${kinds})`;
  });
  const sample = r.jobs.find((j) => j.arm === 'learned' && j.reason);
  return [
    head,
    `calibration on seen tasks: ${r.calibration.jobs} jobs, $${r.calibration.costUsd.toFixed(4)}   unseen tasks: ${r.tasks.unseen.length}   external calls: ${r.externalCalls}   spent: $${r.spentUsd.toFixed(4)}${r.simulatedCostUsd !== undefined ? ` (simulated cost $${r.simulatedCostUsd.toFixed(4)}, not charged)` : ''}${r.stoppedAtCap ? '  (stopped at cap)' : ''}`,
    ...(r.tasks.note ? [`  (${r.tasks.note})`] : []),
    ...(r.thinKinds ?? []).map((k) => {
      const n = r.jobs.filter((j) => j.arm === 'baseline' && j.kind === k).length;
      return `  warning: only ${n} unseen ${k} job${n === 1 ? '' : 's'} (need ${MIN_UNSEEN_PER_KIND}+): the ${k} scores are mostly luck, not a verdict`;
    }),
    ...rows,
    sample ? `  learned arm says, e.g.: ${sample.reason}` : '',
    `verdict: ${r.verdict}`,
  ].filter(Boolean).join('\n');
}
