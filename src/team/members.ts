/**
 * Team members and how a job is sent to one.
 *
 *   external    a provider/model the developer has a key or credits for
 *               (goes through getProviderClient: the same path as `mod8 -c`)
 *   specialist  a private model on a LOCAL OpenAI-compatible server
 *               (Ollama, llama.cpp, vLLM) plus retrieval over approved examples
 *   probe       the local deterministic test writer (src/team/probe.ts)
 *   mock        simulation only: an AI SDK MockLanguageModelV3 with a fixed,
 *               seeded skill level.  Never used for real work.
 *
 * Member ids look like "anthropic/claude-sonnet-4-6", "local/probe",
 * "specialist/<name>", "mock/<name>".
 */

import { generateText } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { basename } from 'node:path';
import { priceFor } from '../providers/pricing.js';
import { getProviderClient } from '../providers/index.js';
import { estimateTokens, promptFor, type Task } from './tasks.js';
import { probeTests } from './probe.js';
import type { Worktree } from './checks.js';

export interface Member {
  id: string;
  kind: 'external' | 'specialist' | 'probe' | 'mock';
  provider: string;
  model: string;
  /** Runs on this machine or the test box: no external call. */
  local: boolean;
  /** specialist only: http://127.0.0.1:PORT/v1 */
  endpoint?: string;
  /** mock only: probability of a correct answer per job kind. */
  skill?: { tests: number; review: number };
  /** mock only: which model's list price to bill the simulated tokens at. */
  priceAs?: string;
}

export interface JobResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  external: boolean;
}

export function parseMember(id: string): Member {
  const [provider, ...rest] = id.split('/');
  const model = rest.join('/');
  if (provider === 'local' && model === 'probe') return { id, kind: 'probe', provider: 'local', model: 'probe', local: true };
  if (provider === 'mock') return MOCK_TEAM.find((m) => m.id === id) ?? { id, kind: 'mock', provider: 'mock', model, local: true, skill: { tests: 0.5, review: 0.3 }, priceAs: 'deepseek-chat' };
  return { id, kind: 'external', provider: provider!, model: model || '', local: false };
}

export function priceOf(m: Member, inTok: number, outTok: number): number {
  if (m.kind === 'mock') return priceFor(m.priceAs ?? '', inTok, outTok);
  if (m.local) return 0;
  return priceFor(m.model, inTok, outTok);
}

/** The simulation team.  Skill numbers are INVENTED to exercise the
 *  pipeline; nothing measured about a real model is implied. */
export const MOCK_TEAM: Member[] = [
  { id: 'mock/claude', kind: 'mock', provider: 'mock', model: 'claude', local: true, skill: { tests: 0.9, review: 0.7 }, priceAs: 'claude-sonnet-4-6' },
  { id: 'mock/deepseek', kind: 'mock', provider: 'mock', model: 'deepseek', local: true, skill: { tests: 0.85, review: 0.35 }, priceAs: 'deepseek-chat' },
  { id: 'mock/flash', kind: 'mock', provider: 'mock', model: 'flash', local: true, skill: { tests: 0.4, review: 0.2 }, priceAs: 'gemini-2.5-flash' },
  { id: 'local/probe', kind: 'probe', provider: 'local', model: 'probe', local: true },
];

/** Seeded [0,1) from a string. */
export function roll(seed: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) / 0x100000000;
}

/** What a mock member answers.  A "good" tests answer is the probe's real
 *  output (so it is checked for real); a "bad" one is a test that asserts
 *  nothing, or a file that does not load.  A good review names a fixed
 *  line; a bad one names a wrong place. */
function mockAnswer(m: Member, task: Task, wt: Worktree | null, seed: string): string {
  const r = roll(`${m.id}|${task.id}|${seed}`);
  const ok = r < (task.kind === 'tests' ? m.skill!.tests : m.skill!.review);
  if (task.kind === 'tests') {
    if (ok && wt) return probeTests(wt, task).code;
    return r > 0.92
      ? '```js\nimport { test } from "node:test";\ntest("broken", () => {\n```'
      : `\`\`\`js\nimport { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${task.fn} } from '../../${task.file.replace(/\.(ts|mts)$/, '.js')}';\ntest('exists', () => {\n  assert.equal(typeof ${task.fn}, 'function');\n});\n\`\`\``;
  }
  const key = task.answer[0]!;
  if (ok) return `- ${basename(key.file)}:${key.lines[0]} — this logic is wrong and is changed again later\n- ${basename(key.file)}:${key.lines[0]! + 200} — style nit`;
  return `- ${basename(key.file)}:${key.lines[0]! + 400} — possible null access\n- README.md:1 — wording`;
}

export interface RunOpts {
  wt: Worktree | null;
  seed: string;
  examples?: string[];
  maxTokens?: number;
  /** Stage 6: refuse anything that is not local. */
  offline?: boolean;
}

export class ExternalCallRefused extends Error {
  constructor(member: string) {
    super(`offline mode: refused external member ${member}`);
  }
}

/** Send one job to one member.  Mock members go through the AI SDK's
 *  MockLanguageModelV3 so the call path is the same one a real model uses. */
export async function runJob(m: Member, task: Task, opts: RunOpts): Promise<JobResult> {
  const prompt = promptFor(task, opts.examples ?? []);
  const t0 = Date.now();
  if (opts.offline && !m.local) throw new ExternalCallRefused(m.id);
  if (m.kind === 'probe') {
    if (task.kind !== 'tests' || !opts.wt) return { text: 'no bugs found', inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: Date.now() - t0, external: false };
    const p = probeTests(opts.wt, task);
    return { text: p.code, inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: Date.now() - t0, external: false };
  }
  if (m.kind === 'mock') {
    const est = estimateTokens(task);
    const text = mockAnswer(m, task, opts.wt, opts.seed);
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: 'text', text }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: est.input, noCache: est.input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: est.output, text: est.output, reasoning: 0 } },
        warnings: [],
      }) as never,
    });
    const r = await generateText({ model, prompt });
    const inTok = r.usage.inputTokens ?? est.input;
    const outTok = r.usage.outputTokens ?? est.output;
    return { text: r.text, inputTokens: inTok, outputTokens: outTok, costUsd: priceOf(m, inTok, outTok), durationMs: Date.now() - t0, external: false };
  }
  if (m.kind === 'specialist') {
    const { callLocalSpecialist } = await import('./specialist.js');
    const r = await callLocalSpecialist(m, prompt, opts.maxTokens ?? 2000);
    return { ...r, durationMs: Date.now() - t0, external: false };
  }
  const client = await getProviderClient(m.provider);
  const r = await client.call(prompt, { model: m.model || undefined, maxTokens: opts.maxTokens ?? 2500 });
  const cost = r.costUsd || priceFor(r.model || m.model, r.inputTokens, r.outputTokens);
  return { text: r.text, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costUsd: cost, durationMs: Date.now() - t0, external: true };
}
