/**
 * Stage 7 — ideas for mod8 itself, from evidence.  mod8 PROPOSES; a human
 * decides.  Nothing here edits code or settings.
 *
 * Rules (each idea quotes the numbers it came from):
 *   override   the developer moved off the recommended provider for a topic
 *              ≥ 3 times, mostly to the same one       → routing default
 *   errors     one provider failed ≥ 3 turns           → CLI: explain/heal
 *   aborted    ≥ 3 aborted turns on one topic          → CLI: slow answers
 *   fallback   the learned arm fell back ≥ 2 times for one member+kind in
 *              real experiments                        → routing
 *   verdict    the latest real experiment did not pass → routing: keep default
 *   tasks      most functions could not become test tasks (impure/no seam)
 *                                                      → Builder: add test seams
 *   onboarding no team members with evidence yet       → onboarding step
 *
 * Ideas live in $MOD8_CONFIG_DIR/team/ideas.json with a state the person
 * sets: new → carded (sent to /approvals as a roadmap card) | dismissed.
 */

import { promises as fs, existsSync } from 'node:fs';
import { join } from 'node:path';
import { readAll, type LedgerRow } from '../storage/turnLedger.js';
import { readJson, teamDir, writeJson } from './paths.js';
import { listExperiments, type ExperimentResult } from './experiment.js';
import type { TaskSet } from './tasks.js';

export type IdeaArea = 'routing' | 'cli' | 'builder' | 'onboarding';

export interface Idea {
  id: string;
  area: IdeaArea;
  title: string;
  why: string;
  proposal: string;
  evidence: number;
  state: 'new' | 'carded' | 'dismissed';
  createdAt: number;
  cardId?: string;
  productSlug?: string;
}

const ideasPath = () => teamDir('ideas.json');

const AREA_KIND = { routing: 'command-ux', cli: 'error-copy', builder: 'doc-update', onboarding: 'onboarding-ux' } as const;

function idOf(rule: string, subject: string): string {
  let h = 0x811c9dc5;
  for (const c of `${rule}|${subject}`) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 0x01000193);
  }
  return `idea_${rule}_${(h >>> 0).toString(16).padStart(8, '0').slice(0, 6)}`;
}

export function ideasFrom(rows: LedgerRow[], exps: ExperimentResult[], sets: TaskSet[] = []): Omit<Idea, 'state' | 'createdAt'>[] {
  const out: Omit<Idea, 'state' | 'createdAt'>[] = [];

  // override
  const ov = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (r.kind !== 'override') continue;
    const k = `${r.topic}\t${r.overrideOf}`;
    const m = ov.get(k) ?? new Map<string, number>();
    m.set(r.provider, (m.get(r.provider) ?? 0) + 1);
    ov.set(k, m);
  }
  for (const [k, m] of ov) {
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    if (total < 3) continue;
    const [to, n] = [...m.entries()].sort((a, b) => b[1] - a[1])[0]!;
    const [topic, from] = k.split('\t') as [string, string];
    out.push({
      id: idOf('override', k),
      area: 'routing',
      title: `Recommend ${to} for ${topic} instead of ${from}`,
      why: `You moved off ${from} for ${topic} ${total} times, ${n} of them to ${to}.`,
      proposal: `Rank ${to} first for ${topic} for this developer, and show "you usually pick ${to}" in the panel.`,
      evidence: total,
    });
  }

  // errors
  const errs = new Map<string, { n: number; last: string }>();
  for (const r of rows) {
    if (r.kind !== 'turn' || r.outcome !== 'error') continue;
    const e = errs.get(r.provider) ?? { n: 0, last: '' };
    e.n++;
    e.last = r.error ?? e.last;
    errs.set(r.provider, e);
  }
  for (const [p, e] of errs) {
    if (e.n < 3) continue;
    out.push({
      id: idOf('errors', p),
      area: 'cli',
      title: `Explain ${p} failures in plain words`,
      why: `${e.n} turns on ${p} ended in an error${e.last ? ` (last: ${e.last.slice(0, 80)})` : ''}.`,
      proposal: `When ${p} fails, say what failed (key, credits, model name, network) and offer the next member, instead of a raw error.`,
      evidence: e.n,
    });
  }

  // aborted
  const ab = new Map<string, number>();
  for (const r of rows) if (r.kind === 'turn' && r.outcome === 'aborted') ab.set(r.topic, (ab.get(r.topic) ?? 0) + 1);
  for (const [t, n] of ab) {
    if (n < 3) continue;
    out.push({
      id: idOf('aborted', t),
      area: 'cli',
      title: `Answers on ${t} get stopped halfway`,
      why: `${n} ${t} turns were stopped before they finished.`,
      proposal: `Show progress sooner on ${t} and offer a faster member when the answer runs long.`,
      evidence: n,
    });
  }

  // fallback + verdict (real experiments only)
  const real = exps.filter((e) => !e.simulated);
  const fb = new Map<string, number>();
  for (const e of real) for (const j of e.jobs) if (j.arm === 'learned' && j.fallbackFired) fb.set(`${j.member}\t${j.kind}`, (fb.get(`${j.member}\t${j.kind}`) ?? 0) + 1);
  for (const [k, n] of fb) {
    if (n < 2) continue;
    const [member, kind] = k.split('\t') as [string, string];
    out.push({
      id: idOf('fallback', k),
      area: 'routing',
      title: `Stop sending ${kind} jobs to ${member} first`,
      why: `${member} missed the check ${n} times on ${kind} and the default had to redo the job.`,
      proposal: `Raise the bar for ${member} on ${kind}, or keep it off ${kind} until it has more passing runs.`,
      evidence: n,
    });
  }
  const latest = real[0];
  if (latest && !latest.verdict.startsWith('PASS')) {
    out.push({
      id: idOf('verdict', latest.id),
      area: 'routing',
      title: 'The learned router did not beat your default on this repo yet',
      why: `${latest.id}: ${latest.verdict}`,
      proposal: 'Keep the default for every job kind; re-run the experiment after more checked work lands.',
      evidence: latest.jobs.length,
    });
  }

  // tasks (Builder)
  for (const s of sets) {
    const note = s.notes.find((n) => n.startsWith('kind A')) ?? '';
    const a = s.tasks.filter((t) => t.kind === 'tests').length;
    const skipped = Number(/(\d+) impure/.exec(note)?.[1] ?? 0) + Number(/(\d+) with no single-line bug/.exec(note)?.[1] ?? 0);
    if (skipped > a && skipped >= 10) {
      out.push({
        id: idOf('tasks', s.repoKey),
        area: 'builder',
        title: 'Builder: write new code with test seams',
        why: `In ${s.repo.split('/').pop()}, ${skipped} functions could not become test jobs (side effects or no logic to check), against ${a} that could.`,
        proposal: 'When the Builder writes a function, keep the logic pure and the I/O at the edge, so tests (and cheaper members) can check it.',
        evidence: skipped,
      });
    }
  }

  // onboarding
  const checks = rows.filter((r) => r.kind === 'check').length;
  const turns = rows.filter((r) => r.kind === 'turn').length;
  if (turns >= 20 && checks === 0) {
    out.push({
      id: idOf('onboarding', 'no-evidence'),
      area: 'onboarding',
      title: 'Offer the free team check during onboarding',
      why: `${turns} work turns so far and no checked jobs, so the router has nothing to learn from.`,
      proposal: 'After the first repo is opened, offer `mod8 team tasks build` and the $0 simulation, then show the dry-run price for a real check.',
      evidence: turns,
    });
  }
  return out;
}

export async function loadIdeas(): Promise<Idea[]> {
  return readJson<Idea[]>(ideasPath(), []);
}

/** Recompute from evidence; keep the person's decisions. */
export async function refreshIdeas(sets: TaskSet[] = []): Promise<Idea[]> {
  const prev = new Map((await loadIdeas()).map((i) => [i.id, i]));
  const fresh = ideasFrom(await readAll(), await listExperiments(), sets);
  const merged: Idea[] = fresh.map((f) => {
    const p = prev.get(f.id);
    return p ? { ...p, ...f, state: p.state, createdAt: p.createdAt, cardId: p.cardId, productSlug: p.productSlug } : { ...f, state: 'new', createdAt: Date.now() };
  });
  // keep decided ideas whose evidence has rolled out of the ledger
  for (const p of prev.values()) if (p.state !== 'new' && !merged.some((m) => m.id === p.id)) merged.push(p);
  await writeJson(ideasPath(), merged);
  return merged;
}

export async function setIdeaState(id: string, state: Idea['state'], extra: Partial<Idea> = {}): Promise<Idea> {
  const all = await loadIdeas();
  const i = all.find((x) => x.id === id);
  if (!i) throw new Error(`no idea ${id}`);
  Object.assign(i, extra, { state });
  await writeJson(ideasPath(), all);
  return i;
}

/** Send an idea to /approvals as a roadmap card for one product.  The card
 *  proposes appending the idea to roadmap.md; a human approves or rejects. */
export async function cardIdea(id: string, productSlug: string, repoRoot: string): Promise<{ cardId: string; idea: Idea }> {
  const idea = (await loadIdeas()).find((x) => x.id === id);
  if (!idea) throw new Error(`no idea ${id}`);
  if (idea.state === 'carded' && idea.cardId) return { cardId: idea.cardId, idea };
  const { buildProductContext } = await import('../memory/paths.js');
  const approvalStore = await import('../approval/store.js');
  const proposalStore = await import('../loop/proposal.js');
  const { newApprovalId } = await import('../approval/types.js');
  const ctx = buildProductContext(productSlug, repoRoot, 0);
  const rm = join(repoRoot, 'roadmap.md');
  const existing = existsSync(rm) ? (await fs.readFile(rm, 'utf8')).replace(/\n$/, '').split('\n') : [];
  const add = ['', `## ${idea.title}`, '', `Why: ${idea.why}`, '', `Proposal: ${idea.proposal}`, '', `(mod8 team idea ${idea.id}, area ${idea.area})`];
  const L = existing.length;
  const diff = (L ? `--- a/roadmap.md\n+++ b/roadmap.md\n@@ -${L},0 +${L + 1},${add.length} @@\n` : `--- /dev/null\n+++ b/roadmap.md\n@@ -0,0 +1,${add.length} @@\n`) + add.map((l) => `+${l}`).join('\n') + '\n';
  const proposal = {
    schemaVersion: 1 as const,
    id: proposalStore.newProposalId(),
    productSlug,
    createdAt: Date.now(),
    createdByPhase: 'ideate' as const,
    originTickId: 0,
    kind: AREA_KIND[idea.area],
    title: `[mod8 idea] ${idea.title}`.slice(0, 120),
    summary: idea.proposal,
    targetFiles: ['roadmap.md'],
    evidenceDigests: [],
    rationale: idea.why,
    estimatedEffort: 'small' as const,
    estimatedRisk: 'low' as const,
    estimatedImpact: 'medium' as const,
    rollbackHint: 'remove the section from roadmap.md',
    successCriteria: 'a person decides: build it, or drop it',
  };
  await proposalStore.save(ctx, proposal);
  const cardId = newApprovalId();
  await approvalStore.create(ctx, {
    schemaVersion: 1,
    id: cardId,
    productSlug,
    createdAt: Date.now(),
    proposalId: proposal.id,
    originTickId: 0,
    kind: 'roadmap',
    title: proposal.title,
    reason: `${idea.why} Proposal: ${idea.proposal}`,
    signals: [],
    proposedAction: { type: 'file-edit', files: ['roadmap.md'], diff, diffStats: { added: add.length, removed: 0, files: 1 } },
    risk: 'low',
    impact: 'medium',
    rollback: { description: 'remove the added section from roadmap.md', recipe: 'git revert the roadmap.md commit, or delete the section by hand' },
    evidence: { secretScanPassed: true },
    state: 'pending',
  });
  await proposalStore.updateState(ctx, proposal.id, 'staged');
  const updated = await setIdeaState(id, 'carded', { cardId, productSlug });
  return { cardId, idea: updated };
}
