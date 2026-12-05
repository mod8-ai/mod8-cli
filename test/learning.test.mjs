// mod8 team learning: permission first, only kept commits, personal and company apart.
// Sandbox config + fake Claude Code dir, throwaway git repo, no network.
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';

const sandbox = await fs.mkdtemp(join(tmpdir(), 'mod8-learn-test-'));
const claude = await fs.mkdtemp(join(tmpdir(), 'mod8-learn-claude-'));
process.env.MOD8_CONFIG_DIR = sandbox;
process.env.MOD8_CLAUDE_DIR = claude;
globalThis.fetch = async () => { throw new Error('no network in tests'); };

const L = await import('../dist/team/learning.js');
const { listExamples } = await import('../dist/team/examples.js');
const { loadTeam, saveTeam } = await import('../dist/team/paths.js');
const { teamSummary, teamView, renderTeamView } = await import('../dist/team/view.js');

let pass = 0, fail = 0;
const check = (cond, label, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); } else { fail++; console.error(`  ✗ ${label} — ${detail}`); }
};
const throwsLike = async (fn, re, label) => {
  try { await fn(); check(false, label, 'did not throw'); } catch (e) { check(re.test(e.message), label, e.message); }
};

// ── repo: 5 commits, one by someone else, one lock-only, one tests-only, one with a secret
const repo = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'mod8-learn-repo-')));
const T0 = Date.now() - 5 * 24 * 3600 * 1000;
const at = (h) => T0 + h * 3600 * 1000;
const commit = (msg, hour, email = 'me@example.test') => execFileSync('git', ['-c', `user.email=${email}`, '-c', 'user.name=x', 'commit', '-qm', msg], {
  cwd: repo, stdio: 'ignore',
  env: { ...process.env, GIT_AUTHOR_DATE: new Date(at(hour)).toISOString(), GIT_COMMITTER_DATE: new Date(at(hour)).toISOString() },
});
const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
g('init', '-q'); g('config', 'user.email', 'me@example.test');
await fs.writeFile(join(repo, 'a.ts'), 'export const a = 1;\n'); g('add', '.'); commit('init', 0);
await fs.writeFile(join(repo, 'a.ts'), 'export const a = 2;\nexport function add(x: number, y: number) { return x + y; }\n'); g('add', '.'); commit('feat: add()', 2);
await fs.writeFile(join(repo, 'b.ts'), 'export const b = 1;\n'); g('add', '.'); commit('feat: b from a colleague', 3, 'other@example.test');
await fs.writeFile(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n'); g('add', '.'); commit('chore: lock', 4);
await fs.mkdir(join(repo, 'test')); await fs.writeFile(join(repo, 'test', 'a.test.ts'), "import { add } from '../a';\nif (add(1, 2) !== 3) throw new Error('x');\n"); g('add', '.'); commit('test: add()', 6);
await fs.writeFile(join(repo, 'c.ts'), "const apiKey = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';\nexport const c = apiKey.length;\n"); g('add', '.'); commit('feat: c', 8);

// Claude Code asked for add() between the init and that commit; someone else's project is ignored
await fs.writeFile(join(claude, 'history.jsonl'), [
  { display: 'write an add function in a.ts please', timestamp: at(1), project: repo, sessionId: 's1' },
  { display: 'unrelated question in another project', timestamp: at(1.5), project: '/somewhere/else', sessionId: 's2' },
  { display: 'now write a test for add() in test/a.test.ts', timestamp: at(5), project: repo, sessionId: 's1' },
  { display: 'add a c constant built from the api key', timestamp: at(7), project: repo, sessionId: 's1' },
].map((x) => JSON.stringify(x)).join('\n') + '\n');

// a mod8 work turn 30 min before the add() commit (kept), one with no commit after (not kept)
await fs.writeFile(join(sandbox, 'ledger.jsonl'), [
  { v: 1, kind: 'turn', ts: at(1.5), jobKind: 'code', topic: 't', provider: 'deepseek', model: 'deepseek-chat', durationMs: 1, outcome: 'ok', promptDigest: 'd', source: 'chat' },
  { v: 1, kind: 'turn', ts: at(9), jobKind: 'code', topic: 't', provider: 'deepseek', model: 'deepseek-chat', durationMs: 1, outcome: 'ok', promptDigest: 'd', source: 'chat' },
].map((x) => JSON.stringify(x)).join('\n') + '\n');

// ── 1. no permission, no reading
await throwsLike(() => L.learnFromRepo({ root: repo, scope: 'personal', sinceMs: T0 - 1 }), /has not asked you yet/, 'unset permission: learn refuses and points to the permission screen');
await L.setConsent('personal', 'off');
await throwsLike(() => L.learnFromRepo({ root: repo, scope: 'personal', sinceMs: T0 - 1 }), /learning is off for personal/, 'permission off: learn refuses');
check((await listExamples()).length === 0, 'nothing saved without permission', 'examples exist');
await throwsLike(() => L.setConsent('company', 'on'), /no company set/, 'company learning needs a company first');

// ── 2. the permission screen says what is read and what never leaves
const screen = L.consentScreen('personal', await L.getLearning());
check(/only your commits/.test(screen) && /Never sends code or examples to mod8\.ai/.test(screen) && /nothing is learned until you say "learn"/.test(screen), 'permission screen: what is read, what stays, second yes', screen);

// ── 3. permission on → learn
await L.setConsent('personal', 'on');
const r = await L.learnFromRepo({ root: repo, scope: 'personal', sinceMs: T0 - 1, now: at(12) });
const subjects = r.added.map((a) => a.subject);
check(!subjects.includes('feat: b from a colleague'), "someone else's commit is not taken", subjects.join(' | '));
check(!subjects.includes('chore: lock') && r.skipped.some((s) => /lock files/.test(s.why)), 'lock-file-only commit skipped', JSON.stringify(r.skipped));
check(r.added.find((a) => a.subject === 'test: add()')?.jobKind === 'tests', 'tests-only commit → tests job', JSON.stringify(r.added));
const addEx = r.added.find((a) => a.subject === 'feat: add()');
check(addEx?.from === 'claude-code' && addEx.jobKind === 'code', 'request comes from Claude Code when one was typed before the commit', JSON.stringify(addEx));
check(!subjects.includes('init') && r.skipped.some((s) => /no Claude Code request/.test(s.why)), 'no request typed → no example (commit message alone teaches nothing)', JSON.stringify(r.skipped));
const exs = await listExamples({ scope: 'personal' });
const ex = exs.find((e) => e.id === addEx?.id);
check(ex?.state === 'pending', 'examples wait for the developer (pending), nothing learned yet', ex?.state);
check(ex?.prompt.includes('write an add function') && !ex.prompt.includes('unrelated question'), "prompt = this project's request only", ex?.prompt);
check(ex?.answer.includes('export function add'), 'answer = the kept change', ex?.answer.slice(0, 120));
const cEx = exs.find((e) => e.answer.includes('feat: c'));
check(cEx && !cEx.answer.includes('sk-ant-api03-AAAA') && cEx.redactions > 0, 'secret in the commit is removed before saving', cEx?.answer);
check((await listExamples({ scope: 'company' })).length === 0, 'personal learning puts nothing in company', 'company examples exist');
check(r.kept['deepseek/deepseek-chat']?.checked === 2 && r.kept['deepseek/deepseek-chat']?.kept === 1, 'kept: 1 of 2 mod8 changes was followed by a commit', JSON.stringify(r.kept));

// ── 4. second run adds nothing, counts not doubled
const r2 = await L.learnFromRepo({ root: repo, scope: 'personal', sinceMs: T0 - 1, now: at(12) });
check(r2.added.length === 0, 'second run: same commits not taken twice', JSON.stringify(r2.added));
const totals = await L.keptTotals();
check(totals.checked === 2 && totals.kept === 1, 'kept totals not double counted', JSON.stringify(totals));

// ── 5. company scope stays apart
const t = await loadTeam(); t.company = 'acme'; await saveTeam(t);
await L.setConsent('company', 'on');
const repo2 = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'mod8-learn-co-')));
execFileSync('git', ['init', '-q'], { cwd: repo2 });
execFileSync('git', ['config', 'user.email', 'me@example.test'], { cwd: repo2 });
await fs.appendFile(join(claude, 'history.jsonl'), JSON.stringify({ display: 'add an x constant for the company app', timestamp: Date.now() - 60_000, project: repo2, sessionId: 'sc' }) + '\n');
await fs.writeFile(join(repo2, 'x.ts'), 'export const x = 1;\n');
execFileSync('git', ['add', '.'], { cwd: repo2 });
execFileSync('git', ['-c', 'user.name=x', 'commit', '-qm', 'feat: x'], { cwd: repo2 });
const rc = await L.learnFromRepo({ root: repo2, scope: 'company' });
const co = await listExamples({ scope: 'company' });
check(rc.added.length === 1 && co.length === 1 && co[0].scope === 'company', 'company work lands in the company scope only', JSON.stringify(co.map((e) => e.scope)));
check((await listExamples({ scope: 'personal' })).every((e) => e.repoKey !== co[0].repoKey), 'company repo never in personal', 'leak');

// ── 6. client-data repo is never read
await fs.writeFile(join(repo2, '.mod8-client-data'), '');
await throwsLike(() => L.learnFromRepo({ root: repo2, scope: 'company' }), /not reading this repo/, 'client-data marker: refused');

// ── 7. what the website gets: counts, no code, no requests
const s = await teamSummary();
const wire = JSON.stringify(s);
check(s.learning.personal === 'on' && s.learning.company === 'on', 'summary carries the permission state', JSON.stringify(s.learning));
check(s.examples.pending >= 4 && s.kept.kept === 1, 'summary carries counts', JSON.stringify({ e: s.examples, k: s.kept }));
check(!/add function|export function|sk-ant|feat: add|me@example/.test(wire), 'summary has no code, requests, commit text or email', wire.slice(0, 300));
check(Buffer.byteLength(wire) < 64 * 1024, 'summary fits the 64 KB limit', Buffer.byteLength(wire));

// ── 8. `mod8 team` shows the state
check(/Learning from your kept work: personal on · company on/.test(renderTeamView(await teamView())), 'mod8 team shows learning state', '');

// ── 10. the request comes from the conversation that made the commit, in any folder
{
  const S = await import('../dist/claudecode/sessions.js');
  const { addExample } = await import('../dist/team/examples.js');
  const { repoKey, teamDir } = await import('../dist/team/paths.js');
  const r4 = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'mod8-learn-r4-')));
  const T1 = Date.now() - 2 * 24 * 3600 * 1000;
  const h = (x) => T1 + x * 3600 * 1000;
  const g4 = (...a) => execFileSync('git', a, { cwd: r4, stdio: 'ignore' });
  const c4 = (msg, hour) => execFileSync('git', ['-c', 'user.email=me@example.test', '-c', 'user.name=x', 'commit', '-qm', msg], {
    cwd: r4, stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: new Date(h(hour)).toISOString(), GIT_COMMITTER_DATE: new Date(h(hour)).toISOString() } });
  g4('init', '-q'); g4('config', 'user.email', 'me@example.test');
  await fs.writeFile(join(r4, 'd.ts'), 'export const d = 1;\n'); g4('add', '.'); c4('feat: d made in a worktree', 1);
  await fs.writeFile(join(r4, 'e.ts'), 'export const e = 1;\n'); g4('add', '.'); c4('feat: e after only a go', 2);
  await fs.writeFile(join(r4, 'big.ts'), '// ' + 'x'.repeat(50_000) + '\n'); await fs.writeFile(join(r4, 'small.ts'), 'export const small = 1;\n'); g4('add', '.'); c4('feat: big and small', 3);
  await fs.writeFile(join(r4, 'old.ts'), 'export const old = 1;\n'); g4('add', '.'); c4('fix: old weak one', 0.5);
  const sha = (subj) => execFileSync('git', ['log', '--format=%H', `--grep=${subj}`], { cwd: r4, encoding: 'utf8' }).trim();

  const iso = (x) => new Date(h(x)).toISOString();
  const user = (x, text, extra = {}) => ({ type: 'user', timestamp: iso(x), message: { role: 'user', content: text }, ...extra });
  const commitCall = (x, subj) => ({ type: 'assistant', timestamp: iso(x), message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: `cd /elsewhere/wt && git add -A && git commit -qm "${subj}"` } }] } });
  const lines = [
    user(0.2, 'This session is being continued from a previous conversation. secret summary text'),
    user(0.3, '<pasted_content id="p1">\nPlease add a d constant to the project, exported, value 1.\n</pasted_content>'),
    user(0.4, [{ type: 'tool_result', tool_use_id: 't', content: 'tool output should never be a request' }]),
    user(0.5, 'go'),
    user(0.6, '<system-reminder>internal note</system-reminder>'),
    { type: 'assistant', timestamp: iso(0.7), message: { role: 'assistant', content: [{ type: 'text', text: 'Claude reply is not a request' }] } },
    commitCall(0.99, 'feat: d made in a worktree'),
    user(1.5, 'go'),
    commitCall(1.99, 'feat: e after only a go'),
    user(2.5, 'split the constants into big.ts and small.ts please'),
    commitCall(2.99, 'feat: big and small'),
    user(0.45, 'side agent text', { isSidechain: true }),
  ];
  await fs.mkdir(join(claude, 'projects', '-elsewhere-wt'), { recursive: true });
  await fs.writeFile(join(claude, 'projects', '-elsewhere-wt', 's9.jsonl'), lines.map((x) => JSON.stringify(x)).join('\n') + '\n');
  // a sub-agent file that also mentions the commit is never read
  await fs.mkdir(join(claude, 'projects', '-elsewhere-wt', 's9', 'subagents'), { recursive: true });
  await fs.writeFile(join(claude, 'projects', '-elsewhere-wt', 's9', 'subagents', 'a.jsonl'), JSON.stringify(commitCall(0.99, 'feat: d made in a worktree')) + '\n');

  // the old learner's weak example: request = commit message
  await L.setConsent('personal', 'on');
  const weakSha = sha('fix: old weak one');
  const weak = await addExample({ root: r4, scope: 'personal', jobKind: 'code', prompt: 'fix: old weak one', answer: 'fix: old weak one\n\n+old', taskId: `commit:${weakSha.slice(0, 12)}` });
  await fs.mkdir(teamDir('learned'), { recursive: true });
  await fs.writeFile(teamDir('learned', `${repoKey(r4)}.json`), JSON.stringify({ v: 1, shas: [weakSha, sha('feat: big and small')], kept: {}, turns: [] }));

  const rr = await L.learnFromRepo({ root: r4, scope: 'personal', sinceMs: T1 - 1, now: h(4) });
  const all = await listExamples({ scope: 'personal' });
  const bySubj = (subj) => all.find((e) => e.answer.startsWith(subj) && e.state === 'pending');
  const d = bySubj('feat: d made in a worktree');
  check(d && d.prompt.includes('Please add a d constant') && d.prompt.includes('go'), 'worktree commit: request found in the conversation that committed it (paste + go)', d?.prompt);
  check(d && !/secret summary|tool output|internal note|Claude reply|side agent|pasted_content/.test(d.prompt), 'request = typed text only (no summaries, tool output, notes, replies, sub-agents, tags)', d?.prompt);
  const e = bySubj('feat: e after only a go');
  check(e && e.prompt.includes('Please add a d constant') && e.prompt.trim().endsWith('go'), 'only "go" typed → nearest real request before it is taken too', e?.prompt);
  const b = bySubj('feat: big and small');
  check(b && b.answer.includes('export const small') && !b.answer.includes('x'.repeat(1000)) && /too big to show: big\.ts/.test(b.answer), 'big commit: files that fit kept, the big one named as left out', b?.answer.slice(-200));
  check(rr.added.find((a) => a.subject === 'feat: big and small')?.leftOut === 1, 'summary says 1 big file left out', JSON.stringify(rr.added));
  check(rr.discarded === 1 && !all.some((x) => x.id === weak.id), 'upgrade: old commit-message example deleted', `${rr.discarded} ${all.find((x) => x.id === weak.id)?.state}`);
  check(rr.skipped.some((s) => s.sha === weakSha), 'upgrade: its commit is read again (and skipped: no request)', JSON.stringify(rr.skipped));
  check(S.isSubstantive('go!') === false && S.isSubstantive('yes') === false && S.isSubstantive('add a login page with google') === true, 'short agreement is not a request', '');
  // thin request ("this what i meant") reaches back past the last commit to the real one
  const tl = [
    { type: 'user', timestamp: iso(0.1), message: { content: '<pasted_content id="x">\nBuild a learning loop that turns kept commits into training pairs for each developer, private by default.\n</pasted_content>' } },
    commitCall(0.2, 'something earlier'),
    { type: 'user', timestamp: iso(0.3), message: { content: 'this what i ment' } },
    commitCall(0.4, 'the real one'),
  ];
  const got = S.requestBefore(tl, 1, 3);
  check(got.length === 2 && got[0].startsWith('Build a learning loop') && !/pasted_content/.test(got.join(' ')), 'thin request reaches back to the real one; paste tags gone', JSON.stringify(got));
  const { scrub } = await import('../dist/team/examples.js');
  const code = 'fetch(`${API}?access_token=${creds.token}`)\nfunction f(c: { token: string }) {}\nconst body = { access_token: creds.accessToken };';
  check(scrub(code).text === code && scrub(code).redactions === 0, 'code that names a token is kept as it is', scrub(code).text);
  const real = 'API_KEY=a8f3k2m9q7x1z5w4\npassword: "correct-horse-battery-staple"';
  check(scrub(real).redactions === 2 && !/a8f3k2m9|correct-horse/.test(scrub(real).text), 'real literal keys still removed', scrub(real).text);
  await fs.rm(r4, { recursive: true, force: true });
}

// ── 9. turning it off stops the next run
await L.setConsent('personal', 'off');
await throwsLike(() => L.learnFromRepo({ root: repo, scope: 'personal' }), /learning is off/, 'off again: next run refused');

console.log(`\n${pass} passed, ${fail} failed`);
await fs.rm(sandbox, { recursive: true, force: true });
await fs.rm(claude, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
