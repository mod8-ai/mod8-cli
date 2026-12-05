/**
 * Stage 5 — approved examples.  The ONLY thing a private specialist may
 * learn from.
 *
 *   scope      personal (this developer, this machine) or company (shared;
 *              an admin must accept before it is used)
 *   state      pending → learn | private | discarded
 *              company + learn → awaiting-admin until an admin accepts
 *
 * Every example is scrubbed on the way in: API keys, tokens, private keys,
 * passwords in assignments, connection strings, emails.  The scrubbed text
 * is what is stored and what the developer is shown; the raw text is never
 * written.
 *
 * Repos marked as client data (a .mod8-client-data file, or listed in
 * team.json blockedRepos) can never add examples.  `forget` removes every
 * example from one project.
 *
 * Files: $MOD8_CONFIG_DIR/team/examples/<scope>/<id>.json
 */

import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sanitizeKeys } from '../util/secrets.js';
import { isBlockedRepo, loadTeam, readJson, repoKey, teamDir, writeJson } from './paths.js';

export type Scope = 'personal' | 'company';
export type ExampleState = 'pending' | 'learn' | 'private' | 'discarded' | 'awaiting-admin';

export interface Example {
  v: 1;
  id: string;
  scope: Scope;
  state: ExampleState;
  repo: string; // folder name, for people
  repoKey: string; // stable id, for forget
  jobKind: 'tests' | 'review' | 'code' | 'plan' | 'other';
  prompt: string; // scrubbed
  answer: string; // scrubbed
  redactions: number;
  taskId?: string; // set when the example came from a benchmark task
  createdAt: number;
  decidedAt?: number;
  acceptedBy?: string; // company scope: who accepted it
}

// ── scrub ───────────────────────────────────────────────────────────

const SCRUB_RES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key removed]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[aws key removed]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, '[github token removed]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[slack token removed]'],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '[stripe key removed]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[jwt removed]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g, 'Bearer [token removed]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, '$1[credentials removed]@'],
  [/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*[=:]\s*["']?[^\s"'`]{6,}["']?/gi, '$1=[removed]'],
  [/\b(password|passwd|secret|token)\s*[:=]\s*["'][^"'\n]{4,}["']/gi, "$1: '[removed]'"],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email removed]'],
];

/** The "NAME=value" rules: only a literal that looks like a key is removed,
 *  never code such as `access_token=${creds.token}` or `token: string`. */
const NAMED_VALUE = new Set([SCRUB_RES[8]![0], SCRUB_RES[9]![0]]);
export function looksSecret(value: string): boolean {
  const v = value.trim().replace(/^["'`]|["'`;,)]+$/g, '');
  if (/^[$({[<]|\$\{|^(process|import|req|env|creds|config|this|args|opts|options)\b/.test(v)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_.]*(\(\))?$/.test(v) && !/\d/.test(v)) return false; // a name, a type, a call
  return v.length >= 8 && /\d/.test(v) && /[A-Za-z]/.test(v) || /^["'][^"']{12,}["']/.test(value.trim());
}

export function scrub(text: string): { text: string; redactions: number } {
  let n = 0;
  let out = sanitizeKeys(text);
  n += (out.match(/…/g)?.length ?? 0) - (text.match(/…/g)?.length ?? 0);
  for (const [re, rep] of SCRUB_RES) {
    out = out.replace(re, (...args) => {
      const m = args[0] as string;
      if (NAMED_VALUE.has(re) && !looksSecret(m.replace(/^[^=:]*[=:]\s*/, ''))) return m;
      n++;
      return m.replace(re, rep);
    });
  }
  return { text: out, redactions: n };
}

// ── store ───────────────────────────────────────────────────────────

const dirFor = (scope: Scope) => teamDir('examples', scope);
const pathFor = (scope: Scope, id: string) => join(dirFor(scope), `${id}.json`);

export class BlockedRepoError extends Error {
  constructor(repo: string) {
    super(`${basename(repo)} is marked as client data: nothing from it can become an example`);
  }
}

/** The last finished turn in a chat transcript: the newest assistant
 *  answer (not stopped halfway) and the user message just before it. */
export function lastTurnPair(items: ReadonlyArray<{ kind: string; text?: string; aborted?: boolean }>): { prompt: string; answer: string } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const a = items[i]!;
    if (a.kind !== 'assistant') continue;
    if (a.aborted || !a.text?.trim()) return null;
    for (let j = i - 1; j >= 0; j--) {
      const u = items[j]!;
      if (u.kind === 'user') return u.text?.trim() ? { prompt: u.text, answer: a.text } : null;
    }
    return null;
  }
  return null;
}

/** Scrub FIRST, then check what will actually be stored.  Removing a
 *  secret-looking value can change what a test asserts, so the raw answer
 *  passing proves nothing about the stored one. */
export async function scrubThenCheck(
  raw: string,
  check: (text: string) => Promise<{ passed: boolean; detail: string }>,
): Promise<{ ok: true; text: string; redactions: number; detail: string } | { ok: false; why: string }> {
  const s = scrub(raw);
  const chk = await check(s.text);
  if (chk.passed) return { ok: true, text: s.text, redactions: s.redactions, detail: chk.detail };
  if (s.redactions > 0) {
    return { ok: false, why: `removing ${s.redactions} secret-looking value${s.redactions === 1 ? '' : 's'} changed the answer and it no longer passes (${chk.detail})` };
  }
  return { ok: false, why: `the answer did not pass (${chk.detail})` };
}

export async function addExample(input: {
  root: string;
  scope: Scope;
  jobKind: Example['jobKind'];
  prompt: string;
  answer: string;
  taskId?: string;
  /** Secrets already removed before the caller checked the answer. */
  preRedactions?: number;
}): Promise<Example> {
  if ((await isBlockedRepo(input.root)).blocked) throw new BlockedRepoError(input.root);
  const p = scrub(input.prompt);
  const a = scrub(input.answer);
  const ex: Example = {
    v: 1,
    id: `ex_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`,
    scope: input.scope,
    state: 'pending',
    repo: basename(input.root),
    repoKey: repoKey(input.root),
    jobKind: input.jobKind,
    prompt: p.text,
    answer: a.text,
    redactions: (input.preRedactions ?? 0) + p.redactions + a.redactions,
    taskId: input.taskId,
    createdAt: Date.now(),
  };
  await writeJson(pathFor(ex.scope, ex.id), ex);
  return ex;
}

export async function listExamples(filter: { scope?: Scope; state?: ExampleState; repoKey?: string } = {}): Promise<Example[]> {
  const scopes: Scope[] = filter.scope ? [filter.scope] : ['personal', 'company'];
  const out: Example[] = [];
  for (const s of scopes) {
    let names: string[] = [];
    try {
      names = (await fs.readdir(dirFor(s))).filter((n) => n.endsWith('.json'));
    } catch {
      continue;
    }
    for (const n of names) {
      const ex = await readJson<Example | null>(join(dirFor(s), n), null);
      if (!ex) continue;
      if (filter.state && ex.state !== filter.state) continue;
      if (filter.repoKey && ex.repoKey !== filter.repoKey) continue;
      out.push(ex);
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export async function getExample(id: string): Promise<Example | null> {
  for (const s of ['personal', 'company'] as Scope[]) {
    const ex = await readJson<Example | null>(pathFor(s, id), null);
    if (ex) return ex;
  }
  return null;
}

/** The developer's call on a pending example. */
export async function decideExample(id: string, choice: 'learn' | 'private' | 'discard'): Promise<Example> {
  const ex = await getExample(id);
  if (!ex) throw new Error(`no example ${id}`);
  if (choice === 'discard') {
    await fs.rm(pathFor(ex.scope, ex.id), { force: true });
    return { ...ex, state: 'discarded', decidedAt: Date.now() };
  }
  const team = await loadTeam();
  ex.decidedAt = Date.now();
  if (choice === 'private') ex.state = 'private';
  else if (ex.scope === 'company' && team.role !== 'admin') ex.state = 'awaiting-admin';
  else {
    ex.state = 'learn';
    if (ex.scope === 'company') ex.acceptedBy = team.company ? `admin@${team.company}` : 'admin';
  }
  await writeJson(pathFor(ex.scope, ex.id), ex);
  return ex;
}

/** Company scope only: an admin accepts (or refuses) an example. */
export async function adminDecide(id: string, accept: boolean): Promise<Example> {
  const team = await loadTeam();
  if (team.role !== 'admin') throw new Error('only a company admin can accept company examples (team.json role: admin)');
  const ex = await getExample(id);
  if (!ex) throw new Error(`no example ${id}`);
  if (ex.scope !== 'company') throw new Error('personal examples need no admin');
  if (!accept) {
    await fs.rm(pathFor(ex.scope, ex.id), { force: true });
    return { ...ex, state: 'discarded', decidedAt: Date.now() };
  }
  ex.state = 'learn';
  ex.acceptedBy = team.company ? `admin@${team.company}` : 'admin';
  ex.decidedAt = Date.now();
  await writeJson(pathFor(ex.scope, ex.id), ex);
  return ex;
}

/** Remove every example from one project (by folder name or repo key). */
export async function forgetProject(project: string): Promise<number> {
  let n = 0;
  for (const ex of await listExamples()) {
    if (ex.repo === project || ex.repoKey === project) {
      await fs.rm(pathFor(ex.scope, ex.id), { force: true });
      n++;
    }
  }
  return n;
}

/** What a specialist may use: state learn (company ones carry acceptedBy). */
export async function approvedExamples(jobKind?: Example['jobKind']): Promise<Example[]> {
  return (await listExamples({ state: 'learn' })).filter(
    (e) => (!jobKind || e.jobKind === jobKind) && (e.scope === 'personal' || !!e.acceptedBy)
  );
}
