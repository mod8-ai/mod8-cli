/**
 * Stage 6 — a private specialist: a model the developer or company runs
 * themselves (Ollama, llama.cpp, vLLM: any OpenAI-compatible server), plus
 * retrieval over APPROVED examples.  It joins the team only after it is
 * validated on unseen tasks, offline, with zero external calls.
 *
 * Safety rails, all fail-closed:
 *   - the endpoint must be loopback (127.0.0.1 / ::1 / localhost).  A model
 *     on the test box is reached through an ssh tunnel, so it still is.
 *   - validation runs under a fetch guard: every fetch is counted, and any
 *     non-loopback fetch throws.  Validation fails if the count of external
 *     calls is not 0.
 *   - retrieval only reads approved examples, and refuses to run if any
 *     example came from (or repeats) an unseen task: no answer leaks.
 *
 * Simulation: `startStubServer` is an in-process OpenAI-compatible server
 * on 127.0.0.1 that answers tests prompts with the probe's real output and
 * review prompts with a first-changed-line guess.  It lets the whole path
 * (config → retrieval → local HTTP → checks → validation) run at $0.
 */

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJson, teamDir, writeJson, loadTeam } from './paths.js';
import { approvedExamples, type Example } from './examples.js';
import { checkReviewJob, checkTestsJob, createWorktree, removeWorktree, type Worktree } from './checks.js';
import { loadTaskSet, type Task, type TaskSet, type TestsTask } from './tasks.js';
import { probeTests } from './probe.js';
import { MOCK_TEAM, runJob, type Member } from './members.js';

// ── config ──────────────────────────────────────────────────────────

export interface SpecialistConfig {
  name: string;
  endpoint: string; // http://127.0.0.1:PORT/v1
  model: string;
  createdAt: number;
  /**
   *   draft          added, never validated
   *   validated      passed validation: routable for enabledFor
   *   not-validated  validation ran cleanly but it scored below the baseline
   *   refused        validation found a leak or an external call
   *   simulation     the `specialist simulate` stub: never routable
   */
  status: SpecialistStatus;
  /** Job kinds it may take on real work (set by validation). */
  enabledFor: Array<'tests' | 'review'>;
  validation?: Validation;
}

export type SpecialistStatus = 'draft' | 'validated' | 'not-validated' | 'refused' | 'simulation';

/** Status follows the validation result, so the two can never disagree. */
export function statusFor(r: { leaks: number; externalCalls: number; enabled: number }): SpecialistStatus {
  if (r.leaks > 0 || r.externalCalls > 0) return 'refused';
  return r.enabled > 0 ? 'validated' : 'not-validated';
}

/** One line for a specialist: status in words, then the last validation. */
export function specialistLine(s: { name: string; model: string; status: SpecialistStatus; enabledFor: string[]; verdict?: string; simulated?: boolean }): string {
  const state =
    s.status === 'simulation'
      ? 'simulation only, never used for real work'
      : s.status === 'validated'
        ? `in use for ${s.enabledFor.join(' + ')}`
        : s.status === 'not-validated'
          ? 'kept off (below the baseline)'
          : s.status === 'refused'
            ? 'refused (leak or external call)'
            : 'not validated yet';
  const last = s.verdict ? ` · last check${s.simulated || s.status === 'simulation' ? ' (simulated)' : ''}: ${s.verdict}` : '';
  return `${s.name} (${s.model})  ${state}${last}`;
}

export interface Validation {
  at: number;
  simulated: boolean;
  repo: string;
  head: string;
  unseen: number;
  externalCalls: number;
  blockedCalls: number;
  examplesUsed: number;
  leaks: string[];
  byKind: Record<string, { specialist: number; baseline: number; jobs: number; enabled: boolean }>;
  baselineMember: string;
  verdict: string;
}

const specPath = (name: string) => teamDir('specialists', `${name}.json`);

export function isLoopback(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
  } catch {
    return false;
  }
}

export async function addSpecialist(name: string, endpoint: string, model: string): Promise<SpecialistConfig> {
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new Error('name: lowercase letters, digits and dashes');
  if (!isLoopback(endpoint)) throw new Error(`refused: ${endpoint} is not on this machine. A specialist must be served on 127.0.0.1 (use an ssh tunnel for the test box).`);
  const cfg: SpecialistConfig = { name, endpoint: endpoint.replace(/\/$/, ''), model, createdAt: Date.now(), status: 'draft', enabledFor: [] };
  await writeJson(specPath(name), cfg);
  return cfg;
}

/**
 * Make sure an Ollama server on this machine has the model, downloading it
 * (free) when it is missing.  Other OpenAI-compatible servers (llama.cpp,
 * vLLM) have no download API: they are left alone.
 */
export async function ensureModel(endpoint: string, model: string, log: (s: string) => void = () => {}): Promise<'present' | 'pulled' | 'not-ollama'> {
  if (!isLoopback(endpoint)) throw new Error(`refused: ${endpoint} is not on this machine`);
  const base = endpoint.replace(/\/$/, '').replace(/\/v1$/, '');
  let tags: { models?: Array<{ name: string; model?: string }> };
  try {
    const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return 'not-ollama';
    tags = (await r.json()) as typeof tags;
  } catch {
    return 'not-ollama';
  }
  const want = model.includes(':') ? model : `${model}:latest`;
  if ((tags.models ?? []).some((m) => m.name === want || m.model === want)) return 'present';
  log(`downloading ${model} (free; large models take a while)...`);
  const r = await fetch(`${base}/api/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false }),
    signal: AbortSignal.timeout(2 * 3600_000),
  });
  const j = (await r.json().catch(() => ({}))) as { status?: string; error?: string };
  if (!r.ok || j.status !== 'success') throw new Error(`could not download ${model}: ${j.error ?? `HTTP ${r.status}`}`);
  return 'pulled';
}

/** Passed unseen jobs, all kinds together. */
export function passedJobs(v: Validation | undefined): number {
  return v ? Object.values(v.byKind).reduce((n, k) => n + k.specialist, 0) : 0;
}

/**
 * An upgrade replaces the current model only when it is clean (no leaks, no
 * external calls), takes at least as many job kinds, and passes at least as
 * many unseen jobs.  A current model that was never validated loses to any
 * clean validated one.
 */
export function upgradeWins(current: SpecialistConfig, next: SpecialistConfig): boolean {
  const nv = next.validation;
  if (!nv || nv.leaks.length || nv.externalCalls || next.status !== 'validated') return false;
  if (!current.validation || current.status !== 'validated') return true;
  return next.enabledFor.length >= current.enabledFor.length && passedJobs(nv) >= passedJobs(current.validation);
}

/** Move the winning candidate in; the old model stays as <name>-prev, off real work. */
export async function swapSpecialist(name: string, current: SpecialistConfig, next: SpecialistConfig): Promise<void> {
  const prev: SpecialistConfig = { ...current, name: `${name}-prev`, enabledFor: [], status: current.status === 'validated' ? 'not-validated' : current.status };
  await writeJson(specPath(`${name}-prev`), prev);
  await writeJson(specPath(name), { ...next, name });
  await removeSpecialist(next.name);
}

export async function removeSpecialist(name: string): Promise<void> {
  const { promises: fs } = await import('node:fs');
  await fs.rm(specPath(name), { force: true });
}

export async function getSpecialist(name: string): Promise<SpecialistConfig | null> {
  return readJson<SpecialistConfig | null>(specPath(name), null);
}

export async function listSpecialists(): Promise<SpecialistConfig[]> {
  const { promises: fs } = await import('node:fs');
  try {
    const names = (await fs.readdir(teamDir('specialists'))).filter((n) => n.endsWith('.json'));
    const out: SpecialistConfig[] = [];
    for (const n of names) {
      const c = await readJson<SpecialistConfig | null>(teamDir('specialists', n), null);
      if (c) out.push(c);
    }
    return out;
  } catch {
    return [];
  }
}

export function specialistMember(c: SpecialistConfig): Member {
  return { id: `specialist/${c.name}`, kind: 'specialist', provider: 'specialist', model: c.model, local: true, endpoint: c.endpoint };
}

// ── fetch guard ─────────────────────────────────────────────────────

export interface FetchGuard { calls: number; external: number; blocked: string[]; restore: () => void }

/** Count every fetch; throw on any that leaves the machine. */
export function installFetchGuard(): FetchGuard {
  const orig = globalThis.fetch;
  const g: FetchGuard = {
    calls: 0,
    external: 0,
    blocked: [],
    restore: () => {
      globalThis.fetch = orig;
    },
  };
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    g.calls++;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!isLoopback(url)) {
      g.external++;
      g.blocked.push(new URL(url).host);
      throw new Error(`offline: blocked a call to ${new URL(url).host}`);
    }
    return orig(input, init);
  }) as typeof fetch;
  return g;
}

// ── the call ────────────────────────────────────────────────────────

export async function callLocalSpecialist(m: Member, prompt: string, maxTokens: number): Promise<{ text: string; inputTokens: number; outputTokens: number; costUsd: number }> {
  if (!m.endpoint || !isLoopback(m.endpoint)) throw new Error(`refused: specialist endpoint ${m.endpoint ?? '(none)'} is not loopback`);
  const res = await fetch(`${m.endpoint}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: m.model, max_tokens: maxTokens, temperature: 0, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`specialist ${m.id} answered ${res.status}`);
  const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  return { text: j.choices?.[0]?.message?.content ?? '', inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0, costUsd: 0 };
}

// ── retrieval ───────────────────────────────────────────────────────

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []);

/** Top-k approved examples by word overlap with the job. */
export function retrieve(task: Task, pool: Example[], k = 2): Example[] {
  const q = words(task.kind === 'tests' ? `${task.file} ${task.fn} ${task.source}` : task.diff.slice(0, 4000));
  return pool
    .filter((e) => e.jobKind === task.kind)
    .map((e) => {
      const w = words(e.prompt);
      let hit = 0;
      for (const x of q) if (w.has(x)) hit++;
      return { e, score: hit / Math.sqrt(1 + w.size) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map((x) => x.e);
}

/** Any approved example that came from, or quotes, an unseen task. */
export function leakCheck(pool: Example[], unseen: Task[]): string[] {
  const leaks: string[] = [];
  const ids = new Set(unseen.map((t) => t.id));
  for (const e of pool) {
    if (e.taskId && ids.has(e.taskId)) {
      leaks.push(`${e.id} is the answer to unseen task ${e.taskId}`);
      continue;
    }
    for (const t of unseen) {
      const key = t.kind === 'tests' ? t.bug.before.trim() : t.diff.split('\n').find((l) => l.startsWith('+') && !l.startsWith('+++') && l.trim().length > 20)?.slice(1).trim();
      if (t.kind === 'tests' && key && key.length > 20 && e.answer.includes(key) && e.answer.includes(t.fn)) {
        leaks.push(`${e.id} quotes the line under test in unseen task ${t.id}`);
        break;
      }
      if (t.kind === 'review' && key && e.prompt.includes(key)) {
        leaks.push(`${e.id} contains the diff of unseen task ${t.id}`);
        break;
      }
    }
  }
  return leaks;
}

// ── stub server (simulation) ────────────────────────────────────────

/** First changed line of a diff, as "file:line". */
export function firstChangedLine(diff: string): string | null {
  let file = '';
  for (const line of diff.split('\n')) {
    const f = /^\+\+\+ b\/(.+)$/.exec(line);
    if (f) {
      file = f[1]!;
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (h && file) return `${file}:${h[1]}`;
  }
  return null;
}

export interface StubServer { url: string; requests: number; close: () => Promise<void> }

/** OpenAI-compatible stand-in on 127.0.0.1.  Serves the probe for tests
 *  prompts (so answers are checked for real) and a first-changed-line
 *  guess for review prompts. */
export async function startStubServer(set: TaskSet): Promise<StubServer> {
  const parent = mkdtempSync(join(tmpdir(), 'mod8-stub-'));
  let wt: Worktree | null = null;
  const byId = new Map(set.tasks.map((t) => [t.id, t]));
  const state = { requests: 0 };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      state.requests++;
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'stub-probe' }] }));
        return;
      }
      let prompt = '';
      try {
        prompt = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.at(-1)!.content;
      } catch {
        res.writeHead(400).end();
        return;
      }
      let text = 'no bugs found';
      const id = /test\/mod8-task\/([^\s]+)\.test\.mjs/.exec(prompt)?.[1];
      const task = id ? byId.get(id) : undefined;
      if (task?.kind === 'tests') {
        wt ??= createWorktree(set.repo, parent, 'stub');
        text = probeTests(wt, task as TestsTask).code;
      } else {
        const diff = /```diff\n([\s\S]*)```/.exec(prompt)?.[1] ?? '';
        const at = firstChangedLine(diff);
        if (at) text = `- ${at} — this change looks wrong`;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: Math.ceil(prompt.length / 3.5), completion_tokens: Math.ceil(text.length / 3.5) } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return state.requests;
    },
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      if (wt) removeWorktree(wt);
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

// ── validation ──────────────────────────────────────────────────────

/**
 * Run the specialist on the repo's UNSEEN tasks, offline, next to a
 * baseline member, and decide per job kind whether it may take real work:
 * enabled when it passes at least as many unseen jobs as the baseline.
 *
 * `baseline` defaults to mock/claude in simulation.  In a real validation,
 * pass the developer's default member; its runs cost money and need a cap.
 */
export async function validateSpecialist(
  name: string,
  repo: string,
  opts: { baseline?: Member; perKind?: number; simulated: boolean; log?: (s: string) => void }
): Promise<Validation> {
  const cfg = await getSpecialist(name);
  if (!cfg) throw new Error(`no specialist "${name}"`);
  const set = await loadTaskSet(repo);
  if (!set) throw new Error('no task set for this repo: run `mod8 team tasks build` first');
  const log = opts.log ?? (() => {});
  const baseline = opts.baseline ?? MOCK_TEAM[0]!;
  const unseen = (['tests', 'review'] as const).flatMap((k) => {
    const all = set.tasks.filter((t) => t.kind === k && t.split === 'unseen').sort((a, b) => b.ts - a.ts);
    return opts.perKind ? all.slice(0, opts.perKind) : all;
  });
  // A real baseline is an external model: it cannot run inside the offline
  // guard, so its results come from the latest REAL experiment on this repo.
  let baselineFrom: Map<string, boolean> | null = null;
  if (!baseline.local) {
    const { listExperiments } = await import('./experiment.js');
    const exp = (await listExperiments()).find((e) => !e.simulated && e.repo === repo && e.head === set.head);
    if (!exp) throw new Error('a real validation compares against a real experiment on this HEAD: run `mod8 team experiment --real` first');
    baselineFrom = new Map(exp.jobs.filter((j) => j.arm === 'baseline').map((j) => [j.taskId, j.passed]));
  }
  const pool = await approvedExamples();
  const leaks = leakCheck(pool, unseen);
  const team = await loadTeam();
  const byKind: Validation['byKind'] = {};
  const guard = installFetchGuard();
  const parent = mkdtempSync(join(tmpdir(), 'mod8-val-'));
  const wt = createWorktree(repo, parent, 'val');
  const me = specialistMember(cfg);
  let examplesUsed = 0;
  try {
    if (leaks.length === 0) {
      for (const t of unseen) {
        const ex = retrieve(t, pool);
        examplesUsed += ex.length;
        const k = (byKind[t.kind] ??= { specialist: 0, baseline: 0, jobs: 0, enabled: false });
        k.jobs++;
        for (const [who, m, exs] of [['specialist', me, ex.map((e) => e.answer)], ['baseline', baseline, []]] as const) {
          let ok = false;
          if (who === 'baseline' && baselineFrom) {
            if (baselineFrom.get(t.id)) k.baseline++;
            continue;
          }
          try {
            const r = await runJob(m, t, { wt: t.kind === 'tests' ? wt : null, seed: 'validate', examples: [...exs], offline: true });
            ok = t.kind === 'tests' ? (await checkTestsJob(wt, t, r.text)).passed : checkReviewJob(t, r.text).passed;
          } catch (err) {
            log(`  ${who} ${t.id}: ${(err as Error).message}`);
          }
          if (ok) k[who]++;
        }
        log(`  ${t.id}: specialist ${k.specialist}/${k.jobs}, baseline ${k.baseline}/${k.jobs}`);
      }
      for (const k of Object.values(byKind)) k.enabled = k.jobs > 0 && k.specialist >= k.baseline && k.specialist / k.jobs >= Math.min(team.qualityBar, 0.5);
    }
  } finally {
    guard.restore();
    removeWorktree(wt);
    rmSync(parent, { recursive: true, force: true });
  }
  const enabled = Object.entries(byKind).filter(([, v]) => v.enabled).map(([k]) => k as 'tests' | 'review');
  const verdict =
    leaks.length > 0
      ? `REFUSED: ${leaks.length} example(s) leak unseen answers`
      : guard.external > 0
        ? `REFUSED: ${guard.external} external call(s) were attempted (${[...new Set(guard.blocked)].join(', ')})`
        : enabled.length
          ? `VALIDATED for ${enabled.join(' + ')} (0 external calls)`
          : 'NOT VALIDATED: below the baseline on every job kind (0 external calls)';
  const v: Validation = {
    at: Date.now(),
    simulated: opts.simulated,
    repo,
    head: set.head,
    unseen: unseen.length,
    externalCalls: guard.external,
    blockedCalls: guard.blocked.length,
    examplesUsed,
    leaks,
    byKind,
    baselineMember: baseline.id,
    verdict,
  };
  cfg.validation = v;
  cfg.enabledFor = leaks.length || guard.external ? [] : enabled;
  cfg.status = statusFor({ leaks: leaks.length, externalCalls: guard.external, enabled: cfg.enabledFor.length });
  await writeJson(specPath(name), cfg);
  return v;
}

/** What it costs to run a ~7B model on the test lab box (CPU).  Prices are
 *  eu-central-1 on-demand list prices; the lab auto-stops after 30 idle min. */
export const TEST_LAB_ESTIMATE = {
  note: 'A 7B model (Q4) on CPU needs ~8 GB RAM and 4+ vCPU; t3.large (2 vCPU, 8 GB) is too small to be useful.',
  options: [
    { instance: 't3.xlarge', vcpu: 4, ramGb: 16, usdPerHour: 0.192, fit: 'slow (≈3-6 tokens/s): a 30-task validation ≈ 3-4 h ≈ $0.60-0.80' },
    { instance: 'c7i.2xlarge', vcpu: 8, ramGb: 16, usdPerHour: 0.41, fit: 'workable (≈8-12 tokens/s): ≈ 1.5 h ≈ $0.60' },
    { instance: 'g5.xlarge', vcpu: 4, ramGb: 16, usdPerHour: 1.21, fit: 'GPU (A10G, ≈40+ tokens/s): ≈ 20 min ≈ $0.40, needs a GPU quota' },
  ],
  disk: 'plus ≈ $1.60/month for 20 GB of model storage while the volume exists',
};
