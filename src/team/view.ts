/**
 * One view of the team, used by `mod8 team`, `/team` in the chat, and the
 * Team tab on mod8.ai (through the sync payload).
 *
 *   Who does what       per job kind: member, one-line reason, fallback
 *   Waiting for your OK examples to decide, company examples for an admin,
 *                       new ideas
 *   Experiments         latest results, simulated ones labelled
 *   Ideas for mod8      from Stage 7
 *
 * Evidence = real `check` rows in the ledger.  Simulated runs never count.
 */

import { getConfig } from '../storage/config.js';
import { listProviders } from '../storage/providers.js';
import { readAll, type CheckRow, type JobKind } from '../storage/turnLedger.js';
import { listExamples } from './examples.js';
import { listExperiments } from './experiment.js';
import { loadIdeas, type Idea } from './improve.js';
import { loadTeam } from './paths.js';
import { route, type Decision, type Evidence } from './router.js';
import { listSpecialists, specialistLine, type SpecialistConfig } from './specialist.js';

export const TEAM_JOB_KINDS: JobKind[] = ['plan', 'code', 'tests', 'review'];

export interface TeamView {
  defaultMember: string;
  qualityBar: number;
  role: 'member' | 'admin';
  members: Array<{ id: string; where: 'external' | 'local'; runs: number; passed: number }>;
  jobs: Decision[];
  pins: Record<string, string>;
  waiting: { examples: number; awaitingAdmin: number; ideas: number };
  experiments: Array<{ id: string; simulated: boolean; verdict: string; finishedAt: number; arms: Array<{ arm: string; passed: number; jobs: number; costUsd: number }> }>;
  specialists: Array<Pick<SpecialistConfig, 'name' | 'model' | 'status' | 'enabledFor'> & { verdict?: string; simulated?: boolean }>;
  ideas: Idea[];
}

export async function memberIds(): Promise<{ ids: string[]; defaultMember: string }> {
  const [provs, cfg, team, specs] = await Promise.all([listProviders(), getConfig(), loadTeam(), listSpecialists()]);
  const ids = Object.entries(provs).map(([id, e]) => `${id}/${e.defaultModel}`);
  for (const s of specs) if (s.status === 'validated') ids.push(`specialist/${s.name}`);
  ids.push('local/probe');
  const dflt = team.defaultMember ?? (cfg.default && provs[cfg.default] ? `${cfg.default}/${provs[cfg.default]!.defaultModel}` : ids[0]!);
  return { ids, defaultMember: dflt };
}

/** Turn what the developer typed into a known member id, or say why not.
 *  Accepts an exact member id, "<provider>/<any model>" for a provider that
 *  is set up, or a bare provider id ("deepseek" → its default model). */
export function matchMember(
  input: string,
  ids: string[],
  providers: Record<string, { defaultModel: string }>,
): { id: string } | { error: string } {
  const v = input.trim();
  if (ids.includes(v)) return { id: v };
  const [p, ...rest] = v.split('/');
  const model = rest.join('/');
  if (p && providers[p]) return { id: model ? `${p}/${model}` : `${p}/${providers[p]!.defaultModel}` };
  return { error: `unknown member "${v}". Known: ${ids.join(', ')}${Object.keys(providers).length ? ` (or <provider>/<model> for ${Object.keys(providers).join(', ')})` : ''}` };
}

export async function resolveMember(input: string): Promise<{ id: string } | { error: string }> {
  const [{ ids }, provs] = await Promise.all([memberIds(), listProviders()]);
  return matchMember(input, ids, provs);
}

export async function teamView(): Promise<TeamView> {
  const [team, rows, exps, specs, ideas, pending, awaiting] = await Promise.all([
    loadTeam(),
    readAll(),
    listExperiments(),
    listSpecialists(),
    loadIdeas(),
    listExamples({ state: 'pending' }),
    listExamples({ state: 'awaiting-admin' }),
  ]);
  const { ids, defaultMember } = await memberIds();
  const checks = rows.filter((r): r is CheckRow => r.kind === 'check');
  const evidence: Evidence[] = checks.map((c) => ({ member: c.member, jobKind: c.jobKind, passed: c.passed, costUsd: c.costUsd, durationMs: c.durationMs }));
  const specFor = new Map(specs.map((s) => [`specialist/${s.name}`, s]));
  const jobs = TEAM_JOB_KINDS.map((k) => {
    const able = ids.filter((m) => {
      if (m === 'local/probe') return k === 'tests';
      const s = specFor.get(m);
      return s ? s.enabledFor.includes(k as 'tests' | 'review') : true;
    });
    return route({ jobKind: k, members: able, rows: evidence, defaultMember, qualityBar: team.qualityBar, pins: team.pins });
  });
  const members = [...new Set([...ids, ...checks.map((c) => c.member)])].map((id) => {
    const mine = checks.filter((c) => c.member === id);
    return { id, where: (id.startsWith('local/') || id.startsWith('specialist/') ? 'local' : 'external') as 'local' | 'external', runs: mine.length, passed: mine.filter((c) => c.passed).length };
  });
  return {
    defaultMember,
    qualityBar: team.qualityBar,
    role: team.role,
    members,
    jobs,
    pins: team.pins,
    waiting: { examples: pending.length, awaitingAdmin: team.role === 'admin' ? awaiting.length : 0, ideas: ideas.filter((i) => i.state === 'new').length },
    experiments: exps.slice(0, 5).map((e) => ({
      id: e.id,
      simulated: e.simulated,
      verdict: e.verdict,
      finishedAt: e.finishedAt,
      arms: e.arms.map((a) => ({ arm: a.arm, passed: a.passed, jobs: a.jobs, costUsd: a.costUsd })),
    })),
    specialists: specs.map((s) => ({ name: s.name, model: s.model, status: s.status, enabledFor: s.enabledFor, verdict: s.validation?.verdict, simulated: s.validation?.simulated })),
    ideas: ideas.filter((i) => i.state !== 'dismissed'),
  };
}

export function renderTeamView(v: TeamView): string {
  const L: string[] = [];
  L.push('Who does what');
  for (const j of v.jobs) L.push(`  ${j.reason}`);
  L.push(`  default ${v.defaultMember} · quality bar ${v.qualityBar} · pin with: mod8 team pin <job> <member>`);
  L.push('');
  L.push('Members');
  for (const m of v.members) L.push(`  ${m.id.padEnd(40)} ${m.where.padEnd(8)} ${m.runs ? `${m.passed} of ${m.runs} checked jobs passed` : 'no checked jobs yet'}`);
  L.push('');
  const w = v.waiting;
  L.push(`Waiting for your OK: ${w.examples} example${w.examples === 1 ? '' : 's'}${v.role === 'admin' ? ` · ${w.awaitingAdmin} company example(s) for admin` : ''} · ${w.ideas} new idea${w.ideas === 1 ? '' : 's'}`);
  if (w.examples) L.push('  mod8 team examples list   (then: learn | private | discard <id>)');
  L.push('');
  L.push('Experiments');
  if (!v.experiments.length) L.push('  none yet · mod8 team experiment --mock  (free)  ·  --dry-run  (price of a real one)');
  for (const e of v.experiments) L.push(`  ${e.id} ${e.simulated ? '[simulated]' : '[real]'}  ${e.verdict}`);
  if (v.specialists.length) {
    L.push('');
    L.push('Private specialists');
    for (const s of v.specialists) L.push(`  ${specialistLine(s)}`);
  }
  L.push('');
  L.push('Ideas for mod8');
  const live = v.ideas.filter((i) => i.state === 'new');
  if (!live.length) L.push('  none right now');
  for (const i of live.slice(0, 5)) L.push(`  [${i.area}] ${i.title}\n    ${i.why}`);
  return L.join('\n');
}
