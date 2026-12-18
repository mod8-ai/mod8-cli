/**
 * `mod8 team …` — the model team for this developer (and company).
 *
 *   team [show] [--json]                       who does what, waiting, experiments, ideas
 *   team pin <job> <member> | unpin <job>      pin a member for plan|code|tests|review
 *   team default <member> | bar <0..1> | role member|admin | company <id>
 *   team block-repo | unblock-repo             mark this repo as client data (never mined, never learned from)
 *
 *   team tasks build|list|dryrun               Stage 2: benchmark jobs from this repo's history
 *   team experiment --mock|--dry-run|--real --spend-cap <usd>
 *   team experiments [id]                      Stage 3: results
 *
 *   team examples list|from-task <taskId>|add --kind k --prompt-file f --answer-file f
 *   team examples learn|private|discard <id>   Stage 5: the developer decides
 *   team examples accept|refuse <id>           company scope, admin only
 *   team forget <project>                      remove every example from one project
 *
 *   team specialist add <name> --endpoint http://127.0.0.1:PORT/v1 --model m
 *   team specialist list | validate <name> | simulate | cost
 *
 *   team ideas [refresh] | ideas card <id> --product <slug> | ideas dismiss <id>
 */

import { mkdtempSync, rmSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildTaskSet, estimateCost, loadTaskSet, type TaskKind } from '../team/tasks.js';
import { dryRun, listExperiments, renderExperiment, runExperiment } from '../team/experiment.js';
import { loadTeam, repoRoot, saveTeam } from '../team/paths.js';
import { addExample, adminDecide, decideExample, forgetProject, listExamples, scrubThenCheck, type Scope } from '../team/examples.js';
import { addSpecialist, ensureModel, getSpecialist, passedJobs, removeSpecialist, swapSpecialist, upgradeWins, listSpecialists, specialistLine, startStubServer, TEST_LAB_ESTIMATE, validateSpecialist } from '../team/specialist.js';
import { cardIdea, loadIdeas, refreshIdeas, setIdeaState } from '../team/improve.js';
import { renderTeamView, resolveMember, teamView } from '../team/view.js';
import { consentFor, consentScreen, getLearning, learnFromRepo, NoConsentError, renderLearn, setConsent, setSources } from '../team/learning.js';
import { createInterface } from 'node:readline/promises';
import { checkTestsJob, createWorktree, removeWorktree } from '../team/checks.js';
import { probeTests } from '../team/probe.js';
import { parseMember } from '../team/members.js';

export interface TeamOpts {
  json?: boolean;
  mock?: boolean;
  real?: boolean;
  dryRun?: boolean;
  spendCap?: string;
  perKind?: string;
  calib?: string;
  members?: string;
  default?: string;
  seed?: string;
  kinds?: string;
  repo?: string;
  scope?: string;
  kind?: string;
  promptFile?: string;
  answerFile?: string;
  endpoint?: string;
  model?: string;
  product?: string;
  baseline?: string;
  since?: string;
  max?: string;
  sources?: string;
}

const JOBS = ['plan', 'code', 'tests', 'review'];

function fail(msg: string): void {
  process.stderr.write(msg + '\n');
  process.exitCode = 2;
}
const say = (s: string): void => void process.stdout.write(s + "\n");
const json = (v: unknown): void => void process.stdout.write(JSON.stringify(v, null, 2) + "\n");

function here(opts: TeamOpts): string | null {
  return repoRoot(opts.repo ? resolve(opts.repo) : process.cwd());
}

export async function teamCommand(action: string | undefined, args: string[], opts: TeamOpts): Promise<void> {
  const a = action ?? 'show';
  try {
    switch (a) {
      case 'show': {
        const v = await teamView();
        return opts.json ? json(v) : say(renderTeamView(v));
      }
      case 'learning': {
        // mod8 team learning               → show the permission screen, ask (when typed in a terminal)
        // mod8 team learning on|off [--scope personal|company]
        // mod8 team learning sources mod8,claude-code
        const [val] = args;
        const scope = (opts.scope ?? 'personal') as Scope;
        if (scope !== 'personal' && scope !== 'company') return fail('--scope personal | company');
        if (val === 'sources') {
          const list = (args[1] ?? opts.sources ?? '').split(',').map((x) => x.trim()).filter(Boolean);
          const bad = list.filter((x) => x !== 'mod8' && x !== 'claude-code' && x !== 'none');
          if (!list.length || bad.length) return fail('usage: mod8 team learning sources mod8,claude-code  (or none)');
          const l = await setSources({ mod8: list.includes('mod8'), claudeCode: list.includes('claude-code') });
          return say(`learning sources: mod8 work log ${l.sources.mod8 ? 'on' : 'off'} · Claude Code requests ${l.sources.claudeCode ? 'on' : 'off'}`);
        }
        if (val === 'on' || val === 'off') {
          const l = await setConsent(scope, val);
          return say(`${scope} learning: ${consentFor(l, scope)}${val === 'on' ? `\nnext: mod8 team learn${scope === 'company' ? ' --scope company' : ''}   (inside a repo)` : ''}`);
        }
        if (val) return fail('usage: mod8 team learning [on|off] [--scope personal|company]');
        const l = await getLearning();
        const t = await loadTeam();
        if (opts.json) return json({ personal: consentFor(l, 'personal'), company: consentFor(l, 'company'), sources: l.sources });
        say(consentScreen(scope, l, t.company));
        say('');
        const w = (c: string) => (c === 'unset' ? 'not asked yet' : c);
        say(`Right now: personal ${w(consentFor(l, 'personal'))} · company ${w(consentFor(l, 'company'))}`);
        if (!process.stdin.isTTY) return say(`Answer with: mod8 team learning on --scope ${scope}   (or off)`);
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const ans = (await rl.question(`\nLet mod8 learn from ${scope} work? [y/N] `)).trim().toLowerCase();
        rl.close();
        const yes = ans === 'y' || ans === 'yes';
        if (scope === 'company' && yes && !t.company) return fail('no company set: run `mod8 team company <name>` first');
        await setConsent(scope, yes ? 'on' : 'off');
        return say(yes ? `${scope} learning: on. Next, inside a repo: mod8 team learn${scope === 'company' ? ' --scope company' : ''}` : `${scope} learning: off. Nothing will be read.`);
      }
      case 'learn': {
        const root = here(opts);
        if (!root) return fail('not inside a git repo (or pass --repo <path>)');
        const scope = (opts.scope ?? 'personal') as Scope;
        if (scope !== 'personal' && scope !== 'company') return fail('--scope personal | company');
        const days = opts.since ? Number(String(opts.since).replace(/d$/, '')) : 30;
        if (!(days > 0)) return fail('--since <days>, e.g. --since 30');
        const max = opts.max ? Number(opts.max) : 20;
        if (!(max > 0)) return fail('--max <n>');
        try {
          const r = await learnFromRepo({ root, scope, sinceMs: Date.now() - days * 24 * 3600 * 1000, max });
          return opts.json ? json(r) : say(renderLearn(r));
        } catch (err) {
          if (err instanceof NoConsentError) return fail(err.message);
          throw err;
        }
      }
      case 'pin':
      case 'unpin': {
        const [job, member] = args;
        if (!job || !JOBS.includes(job)) return fail(`usage: mod8 team ${a} <${JOBS.join('|')}>${a === 'pin' ? ' <member>' : ''}`);
        const t = await loadTeam();
        if (a === 'pin') {
          if (!member) return fail('usage: mod8 team pin <job> <member>  (e.g. anthropic/claude-sonnet-4-6)');
          const m = await resolveMember(member);
          if ('error' in m) return fail(m.error);
          if (m.id === 'local/probe' && job !== 'tests') return fail('local/probe only writes tests: it cannot take ' + job + ' jobs');
          t.pins[job] = m.id;
          await saveTeam(t);
          return say(`${job} → ${m.id} (pinned)`);
        }
        delete t.pins[job];
        await saveTeam(t);
        return say(`${job}: pin removed`);
      }
      case 'default':
      case 'bar':
      case 'role':
      case 'company': {
        const [val] = args;
        const t = await loadTeam();
        if (!val) return fail(`usage: mod8 team ${a} <value>`);
        if (a === 'default') {
          const m = await resolveMember(val);
          if ('error' in m) return fail(m.error);
          t.defaultMember = m.id;
        }
        if (a === 'bar') {
          const n = Number(val);
          if (!(n >= 0 && n <= 1)) return fail('bar must be between 0 and 1');
          t.qualityBar = n;
        }
        if (a === 'role') {
          if (val !== 'member' && val !== 'admin') return fail('role: member | admin');
          t.role = val;
        }
        if (a === 'company') t.company = val;
        await saveTeam(t);
        return say(`${a} = ${val}`);
      }
      case 'block-repo':
      case 'unblock-repo': {
        const root = here(opts);
        if (!root) return fail('not inside a git repo');
        const t = await loadTeam();
        t.blockedRepos = t.blockedRepos.filter((r) => r !== root);
        if (a === 'block-repo') t.blockedRepos.push(root);
        await saveTeam(t);
        return say(a === 'block-repo' ? `${root} is client data: never mined, never learned from` : `${root}: unblocked`);
      }
      case 'tasks':
        return await tasks(args[0], opts);
      case 'experiment':
        return await experiment(opts);
      case 'experiments': {
        const all = await listExperiments();
        const one = args[0] ? all.find((e) => e.id === args[0]) : undefined;
        if (args[0] && !one) return fail(`no experiment ${args[0]}`);
        if (opts.json) return json(one ?? all.map((e) => ({ id: e.id, simulated: e.simulated, verdict: e.verdict, arms: e.arms })));
        if (one) return say(renderExperiment(one));
        if (!all.length) return say('no experiments yet: mod8 team experiment --mock');
        return say(all.map((e) => `${e.id}  ${e.simulated ? '[simulated]' : '[real]'}  ${e.verdict}`).join('\n'));
      }
      case 'examples':
        return await examples(args, opts);
      case 'forget': {
        if (!args[0]) return fail('usage: mod8 team forget <project>');
        const n = await forgetProject(args[0]);
        return say(`forgot ${n} example${n === 1 ? '' : 's'} from ${args[0]}`);
      }
      case 'specialist':
        return await specialist(args, opts);
      case 'ideas':
        return await ideas(args, opts);
      default:
        return fail(`unknown: mod8 team ${a}  (show | pin | tasks | experiment | experiments | examples | forget | specialist | ideas)`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

// ── tasks ───────────────────────────────────────────────────────────

async function tasks(sub: string | undefined, opts: TeamOpts): Promise<void> {
  const root = here(opts);
  if (!root) return fail('not inside a git repo');
  if (sub === 'build') {
    const set = await buildTaskSet(root);
    const n = (k: string, s: string) => set.tasks.filter((t) => t.kind === k && t.split === s).length;
    if (opts.json) return json({ repo: set.repo, head: set.head, tests: { seen: n('tests', 'seen'), unseen: n('tests', 'unseen') }, review: { seen: n('review', 'seen'), unseen: n('review', 'unseen') }, notes: set.notes });
    return say(
      [
        `${set.repo} @ ${set.head}`,
        `  tests jobs (write tests that catch a planted bug): ${n('tests', 'seen')} seen · ${n('tests', 'unseen')} unseen`,
        `  review jobs (find the bug a later commit fixed):    ${n('review', 'seen')} seen · ${n('review', 'unseen')} unseen`,
        ...set.notes.map((x) => `  note: ${x}`),
        'unseen = the newest 25% by date: never used for learning, only for judging.',
      ].join('\n')
    );
  }
  const set = await loadTaskSet(root);
  if (!set) return fail('no task set for this repo yet: mod8 team tasks build');
  if (sub === 'list' || sub === undefined) {
    if (opts.json) return json(set.tasks.map((t) => ({ id: t.id, kind: t.kind, split: t.split, ts: t.ts })));
    return say(set.tasks.map((t) => `${t.split.padEnd(6)} ${t.kind.padEnd(6)} ${t.id}${t.kind === 'tests' ? `  (${t.bug.op} at ${t.bug.file}:${t.bug.line})` : `  (fixed by ${t.fixCommit.slice(0, 7)}: ${t.fixSubject.slice(0, 60)})`}`).join('\n'));
  }
  if (sub === 'dryrun') {
    const models = (opts.members ?? 'claude-sonnet-4-6,deepseek-chat,gemini-2.5-flash').split(',');
    const lines = estimateCost(set.tasks, models);
    if (opts.json) return json(lines);
    return say(['every task once per model (list prices, estimated tokens):', ...lines.map((l) => `  ${l.model.padEnd(22)} ${l.tasks} tasks  ${l.inputTokens} in / ${l.outputTokens} out  ≈ $${l.usd.toFixed(3)}`)].join('\n'));
  }
  fail('usage: mod8 team tasks build | list | dryrun');
}

// ── experiment ──────────────────────────────────────────────────────

async function experiment(opts: TeamOpts): Promise<void> {
  const root = here(opts);
  if (!root) return fail('not inside a git repo');
  const mode = opts.real ? 'real' : opts.dryRun ? 'dry-run' : opts.mock ? 'mock' : null;
  if (!mode) return fail('pick one: --mock (free simulation) | --dry-run (price) | --real --spend-cap <usd>');
  const base = {
    repo: root,
    mode,
    members: opts.members?.split(','),
    defaultMember: opts.default,
    perKind: opts.perKind ? Number(opts.perKind) : undefined,
    calibPerKind: opts.calib ? Number(opts.calib) : undefined,
    spendCapUsd: opts.spendCap !== undefined ? Number(opts.spendCap) : undefined,
    seed: opts.seed,
    kinds: opts.kinds ? (opts.kinds.split(',') as TaskKind[]) : undefined,
  } as const;
  if (mode === 'dry-run') {
    const d = await dryRun({ ...base, mode: 'real' });
    if (opts.json) return json(d);
    return say(
      [
        `dry run: ${d.seen} seen tasks (calibration) + ${d.unseen} unseen tasks × 4 arms. Nothing was sent.`,
        ...d.lines.map((l) => `  ${l.member.padEnd(34)} ${String(l.calls).padStart(4)} calls  ${l.inputTokens} in / ${l.outputTokens} out  ≈ $${l.usd.toFixed(3)}`),
        `  expected ≈ $${d.totalUsd.toFixed(2)} · worst case (every fallback fires) ≈ $${d.worstCaseUsd.toFixed(2)}`,
        `  to run it: mod8 team experiment --real --spend-cap ${Math.ceil(d.worstCaseUsd * 1.2 * 100) / 100}`,
        `  ${d.note}`,
      ].join('\n')
    );
  }
  const r = await runExperiment(base, (s) => process.stderr.write(`· ${s}\n`));
  return opts.json ? json(r) : say(renderExperiment(r));
}

// ── examples ────────────────────────────────────────────────────────

function showExample(e: { id: string; scope: string; state: string; repo: string; jobKind: string; redactions: number; prompt: string; answer: string }, full = false): string {
  const cut = (s: string) => (full ? s : s.length > 240 ? s.slice(0, 240) + ' …' : s);
  return `${e.id}  ${e.scope}  ${e.state}  ${e.jobKind}  from ${e.repo}${e.redactions ? `  (${e.redactions} secret${e.redactions === 1 ? '' : 's'} removed)` : ''}\n  prompt: ${cut(e.prompt).replace(/\n/g, '\n          ')}\n  answer: ${cut(e.answer).replace(/\n/g, '\n          ')}`;
}

async function examples(args: string[], opts: TeamOpts): Promise<void> {
  const [sub, id] = args;
  const scope: Scope = opts.scope === 'company' ? 'company' : 'personal';
  if (!sub || sub === 'list') {
    const all = await listExamples();
    if (opts.json) return json(all);
    if (!all.length) return say('no examples yet. Add one: mod8 team examples from-task <taskId>  ·  /learn in the chat');
    return say(all.map((e) => showExample(e)).join('\n\n'));
  }
  if (sub === 'add') {
    const root = here(opts);
    if (!root) return fail('not inside a git repo');
    if (!opts.promptFile || !opts.answerFile) return fail('usage: mod8 team examples add --kind tests --prompt-file p.txt --answer-file a.txt [--scope company]');
    const e = await addExample({ root, scope, jobKind: (opts.kind ?? 'other') as never, prompt: await fs.readFile(opts.promptFile, 'utf8'), answer: await fs.readFile(opts.answerFile, 'utf8') });
    return opts.json ? json(e) : say(`saved as pending. This is exactly what was stored:\n${showExample(e, true)}\n\nNow: mod8 team examples learn|private|discard ${e.id}`);
  }
  if (sub === 'from-task') {
    const root = here(opts);
    if (!root || !id) return fail('usage: mod8 team examples from-task <taskId>');
    const set = await loadTaskSet(root);
    const task = set?.tasks.find((t) => t.id === id);
    if (!task || task.kind !== 'tests') return fail(`no tests task ${id} (mod8 team tasks list)`);
    if (task.split === 'unseen') return fail(`${id} is an unseen task: it judges members and can never become an example`);
    const parent = mkdtempSync(join(tmpdir(), 'mod8-ex-'));
    const wt = createWorktree(root, parent, 'ex');
    try {
      const p = probeTests(wt, task);
      const raw = await checkTestsJob(wt, task, p.code);
      if (!raw.passed) return fail(`not saved: the local test writer's answer did not pass (${raw.detail})`);
      // check the version that will be stored (after secrets are removed)
      const chk = await scrubThenCheck(p.code, (text) => checkTestsJob(wt, task, text));
      if (!chk.ok) return fail(`not saved: ${chk.why}`);
      const { promptFor } = await import('../team/tasks.js');
      const e = await addExample({ root, scope, jobKind: 'tests', prompt: promptFor(task), answer: chk.text, taskId: task.id, preRedactions: chk.redactions });
      return opts.json ? json(e) : say(`checked as stored (${chk.detail}) and saved as pending:\n${showExample(e)}\n\nNow: mod8 team examples learn|private|discard ${e.id}`);
    } finally {
      removeWorktree(wt);
      rmSync(parent, { recursive: true, force: true });
    }
  }
  if (sub === 'learn' || sub === 'private' || sub === 'discard') {
    if (!id) return fail(`usage: mod8 team examples ${sub} <id>`);
    const e = await decideExample(id, sub);
    if (opts.json) return json(e);
    return say(
      e.state === 'awaiting-admin'
        ? `${id}: waiting for a company admin to accept it`
        : e.state === 'learn'
          ? `${id}: approved for learning (${e.scope})`
          : e.state === 'private'
            ? `${id}: kept, never used for learning`
            : `${id}: discarded`
    );
  }
  if (sub === 'accept' || sub === 'refuse') {
    if (!id) return fail(`usage: mod8 team examples ${sub} <id>`);
    const e = await adminDecide(id, sub === 'accept');
    return say(`${id}: ${e.state === 'learn' ? `accepted by ${e.acceptedBy}` : 'refused and removed'}`);
  }
  fail('usage: mod8 team examples list | add | from-task <id> | learn|private|discard <id> | accept|refuse <id>');
}

// ── specialist ──────────────────────────────────────────────────────

async function specialist(args: string[], opts: TeamOpts): Promise<void> {
  const [sub, name] = args;
  if (sub === 'add') {
    if (!name || !opts.endpoint || !opts.model) return fail('usage: mod8 team specialist add <name> --endpoint http://127.0.0.1:11434/v1 --model qwen2.5-coder:7b');
    const c = await addSpecialist(name, opts.endpoint, opts.model);
    const got = await ensureModel(c.endpoint, c.model, (s) => process.stderr.write(s + '\n'));
    return say(`${c.name}: added as draft (${c.endpoint}, ${c.model}${got === 'pulled' ? ', downloaded' : ''}). It takes no real work until: mod8 team specialist validate ${c.name}`);
  }
  if (!sub || sub === 'list') {
    const all = await listSpecialists();
    if (opts.json) return json(all);
    if (!all.length) return say('no specialists. Try the free simulation: mod8 team specialist simulate');
    return say(all.map((s) => `${specialistLine({ ...s, verdict: s.validation?.verdict, simulated: s.validation?.simulated })}\n  ${s.endpoint}`).join('\n'));
  }
  if (sub === 'cost') {
    const e = TEST_LAB_ESTIMATE;
    return say([e.note, ...e.options.map((o) => `  ${o.instance.padEnd(12)} ${o.vcpu} vCPU ${o.ramGb} GB  $${o.usdPerHour}/h  ${o.fit}`), `  ${e.disk}`, 'Nothing is started without your yes.'].join('\n'));
  }
  const root = here(opts);
  if (!root) return fail('not inside a git repo');
  if (sub === 'validate') {
    if (!name) return fail('usage: mod8 team specialist validate <name> [--baseline <member>]');
    const c = await getSpecialist(name);
    if (!c) return fail(`no specialist ${name}`);
    const baseline = opts.baseline ? parseMember(opts.baseline) : undefined;
    const v = await validateSpecialist(name, root, { baseline, perKind: opts.perKind ? Number(opts.perKind) : undefined, simulated: !!baseline?.local || !baseline, log: (s) => process.stderr.write(s + '\n') });
    return opts.json ? json(v) : say(renderValidation(name, v));
  }
  if (sub === 'upgrade') {
    if (!name || !opts.model) return fail('usage: mod8 team specialist upgrade <name> --model <newer model> [--baseline <member>]');
    const cur = await getSpecialist(name);
    if (!cur) return fail(`no specialist ${name}`);
    if (cur.model === opts.model) return fail(`${name} already runs ${opts.model}`);
    const log = (s: string) => process.stderr.write(s + '\n');
    const cand = await addSpecialist(`${name}-next`, cur.endpoint, opts.model);
    try {
      await ensureModel(cand.endpoint, cand.model, log);
      const baseline = opts.baseline ? parseMember(opts.baseline) : undefined;
      log(`testing ${opts.model} on the same unseen tasks...`);
      await validateSpecialist(cand.name, root, { baseline, perKind: opts.perKind ? Number(opts.perKind) : undefined, simulated: !!baseline?.local || !baseline, log });
      const next = (await getSpecialist(cand.name))!;
      if (upgradeWins(cur, next)) {
        await swapSpecialist(name, cur, next);
        return say(`${name}: upgraded ${cur.model} -> ${next.model} (${passedJobs(next.validation)} vs ${passedJobs(cur.validation)} unseen jobs passed). Old model kept as ${name}-prev.`);
      }
      await removeSpecialist(cand.name);
      return say(`${name}: kept ${cur.model}. ${opts.model} was not better (${passedJobs(next.validation)} vs ${passedJobs(cur.validation)} unseen jobs passed; ${next.validation?.verdict ?? 'no result'}).`);
    } catch (e) {
      await removeSpecialist(cand.name);
      return fail(`${name}: upgrade stopped, ${cur.model} kept: ${(e as Error).message}`);
    }
  }
  if (sub === 'simulate') {
    const set = await loadTaskSet(root);
    if (!set) return fail('no task set for this repo yet: mod8 team tasks build');
    const stub = await startStubServer(set);
    try {
      await addSpecialist('sim', stub.url, 'stub-probe');
      const v = await validateSpecialist('sim', root, { perKind: opts.perKind ? Number(opts.perKind) : undefined, simulated: true, log: (s) => process.stderr.write(s + '\n') });
      const c = (await getSpecialist('sim'))!;
      // the stub dies with this process: leave the record, but never routable
      c.status = 'simulation';
      c.enabledFor = [];
      const { writeJson, teamDir } = await import('../team/paths.js');
      await writeJson(teamDir('specialists', 'sim.json'), c);
      if (opts.json) return json({ ...v, stubRequests: stub.requests });
      return say(`${renderValidation('sim', v)}\n  local server answered ${stub.requests} request(s) on ${stub.url}\n  SIMULATED: the stub server is the local test writer behind an OpenAI-compatible API; it is kept off real work.`);
    } finally {
      await stub.close();
    }
  }
  fail('usage: mod8 team specialist add | list | validate <name> | upgrade <name> --model <m> | simulate | cost');
}

function renderValidation(name: string, v: Awaited<ReturnType<typeof validateSpecialist>>): string {
  const rows = Object.entries(v.byKind).map(([k, x]) => `  ${k.padEnd(7)} specialist ${x.specialist}/${x.jobs}  baseline ${x.baseline}/${x.jobs}  ${x.enabled ? 'enabled' : 'kept off'}`);
  return [
    `${name}: ${v.simulated ? '[simulated] ' : ''}${v.verdict}`,
    `  unseen tasks ${v.unseen} · external calls ${v.externalCalls} · approved examples used ${v.examplesUsed} · baseline ${v.baselineMember}`,
    ...rows,
    ...v.leaks.map((l) => `  leak: ${l}`),
  ].join('\n');
}

// ── ideas ───────────────────────────────────────────────────────────

async function ideas(args: string[], opts: TeamOpts): Promise<void> {
  const [sub, id] = args;
  if (!sub || sub === 'refresh' || sub === 'list') {
    const root = here(opts);
    const set = root ? await loadTaskSet(root) : null;
    const all = sub === 'list' ? await loadIdeas() : await refreshIdeas(set ? [set] : []);
    const live = all.filter((i) => i.state !== 'dismissed');
    if (opts.json) return json(live);
    if (!live.length) return say('no ideas right now: they come from overrides, errors, fallbacks and experiment results in your ledger.');
    return say(live.map((i) => `${i.id}  [${i.area}] ${i.state}\n  ${i.title}\n  why: ${i.why}\n  proposal: ${i.proposal}`).join('\n\n') + '\n\nSend one to /approvals: mod8 team ideas card <id> --product <slug>  ·  or: mod8 team ideas dismiss <id>');
  }
  if (sub === 'dismiss') {
    if (!id) return fail('usage: mod8 team ideas dismiss <id>');
    await setIdeaState(id, 'dismissed');
    return say(`${id}: dismissed`);
  }
  if (sub === 'card') {
    if (!id || !opts.product) return fail('usage: mod8 team ideas card <id> --product <slug>');
    const root = here(opts) ?? process.cwd();
    const r = await cardIdea(id, opts.product, root);
    return say(`${id} → approval card ${r.cardId} (roadmap) in ${opts.product}. Review it in /approvals; nothing changes until a person approves.`);
  }
  fail('usage: mod8 team ideas [refresh|list] | card <id> --product <slug> | dismiss <id>');
}
