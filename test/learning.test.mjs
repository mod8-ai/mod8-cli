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
check(r.added.find((a) => a.subject === 'test: add()')?.from === 'commit-message', 'no request typed → commit message is the request', JSON.stringify(r.added));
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

// ── 9. turning it off stops the next run
await L.setConsent('personal', 'off');
await throwsLike(() => L.learnFromRepo({ root: repo, scope: 'personal' }), /learning is off/, 'off again: next run refused');

console.log(`\n${pass} passed, ${fail} failed`);
await fs.rm(sandbox, { recursive: true, force: true });
await fs.rm(claude, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
