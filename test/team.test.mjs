// mod8 team: mock spend, member pins, scrub-then-check, specialist status, /learn pair.
// Sandbox config, throwaway git repo, no network.
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';

const sandbox = await fs.mkdtemp(join(tmpdir(), 'mod8-team-test-'));
process.env.MOD8_CONFIG_DIR = sandbox;
globalThis.fetch = async () => { throw new Error('no network in tests'); };

const { runExperiment, renderExperiment } = await import('../dist/team/experiment.js');
const { taskSetPath } = await import('../dist/team/tasks.js');
const { writeJson } = await import('../dist/team/paths.js');
const { matchMember } = await import('../dist/team/view.js');
const { scrubThenCheck, lastTurnPair } = await import('../dist/team/examples.js');
const { statusFor, specialistLine } = await import('../dist/team/specialist.js');
const { parseLearnCommand, isTeamCommand } = await import('../dist/commands/intentRouting.js');

let pass = 0, fail = 0;
const ok = (label) => { pass++; console.log(`  ✓ ${label}`); };
const bad = (label, err) => { fail++; console.error(`  ✗ ${label} — ${err}`); };
const check = (cond, label, detail) => (cond ? ok(label) : bad(label, detail));

// ── 1. mock spend never counts against --spend-cap ──────────────────
const repo = await fs.mkdtemp(join(tmpdir(), 'mod8-team-repo-'));
const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
git('init', '-q');
await fs.writeFile(join(repo, 'a.ts'), 'export const a = 1;\n');
git('add', '.');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
const review = (id, split, ts) => ({
  id, kind: 'review', ts, commit: 'abc1234', fixCommit: 'def5678', fixSubject: 'fix',
  diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-export const a = 0;\n+export const a = 1;\n',
  answer: [{ file: 'a.ts', lines: [1] }], split,
});
await writeJson(taskSetPath(repo), {
  v: 1, repo, repoKey: 'x', head: 'abc1234', builtAt: Date.now(), notes: [], probeSolves: {},
  tasks: [review('B-1', 'seen', 1), review('B-2', 'seen', 2), review('B-3', 'unseen', 3), review('B-4', 'unseen', 4)],
});
try {
  const r = await runExperiment({ repo, mode: 'mock', spendCapUsd: 0, kinds: ['review'] });
  check(!r.stoppedAtCap, 'mock run with --spend-cap 0 is not stopped', 'stopped at cap');
  check(r.spentUsd === 0, 'mock run spends $0 of real money', `spentUsd=${r.spentUsd}`);
  check(r.simulatedCostUsd > 0, 'mock run reports a simulated cost', `simulatedCostUsd=${r.simulatedCostUsd}`);
  const text = renderExperiment(r);
  check(/simulated cost \$[0-9.]+, not charged/.test(text), 'render labels the simulated cost', text.split('\n')[1]);
  check(r.thinKinds?.includes('review') && /only 2 unseen review jobs/.test(text), 'too few unseen jobs are flagged as luck', text);
} catch (err) {
  bad('mock run with --spend-cap 0', err.message);
}

// ── 2. pin / default refuse unknown members ─────────────────────────
const ids = ['deepseek/deepseek-chat', 'local/probe'];
const provs = { deepseek: { defaultModel: 'deepseek-chat' } };
check(matchMember('local/probe', ids, provs).id === 'local/probe', 'exact member id accepted');
check(matchMember('deepseek', ids, provs).id === 'deepseek/deepseek-chat', 'bare provider id → its default model');
check(matchMember('deepseek/deepseek-reasoner', ids, provs).id === 'deepseek/deepseek-reasoner', 'configured provider with another model accepted');
const unknown = matchMember('anthropic/claude-sonnet-4-6', ids, provs);
check('error' in unknown && unknown.error.includes('local/probe'), 'unknown member refused, error lists the known ones', JSON.stringify(unknown));
check('error' in matchMember('gpt', ids, {}), 'unknown bare name refused');

// ── 3. examples: scrub first, check what is stored ─────────────────
const fakeKey = 'sk-' + 'ant-' + 'api03-' + 'x'.repeat(40) + '6789';
const answerWithKey = `assert.equal(levenshtein("${fakeKey}", ""), ${fakeKey.length});`;
const seen = [];
const r3 = await scrubThenCheck(answerWithKey, async (text) => {
  seen.push(text);
  return text.includes(fakeKey) ? { passed: true, detail: 'ok' } : { passed: false, detail: 'expected 54, got 12' };
});
check(!seen.some((t) => t.includes(fakeKey)), 'the check sees the scrubbed text, never the raw key');
check(!r3.ok && /secret-looking/.test(r3.why), 'answer broken by scrubbing is refused, with the reason', JSON.stringify(r3));
const r3b = await scrubThenCheck('assert.equal(add(1, 2), 3);', async () => ({ passed: true, detail: 'passes' }));
check(r3b.ok && r3b.redactions === 0 && r3b.text.includes('add(1, 2)'), 'clean answer passes unchanged');

// ── 4. specialist status matches the verdict ───────────────────────
check(statusFor({ leaks: 0, externalCalls: 0, enabled: 1 }) === 'validated', 'enabled → validated');
check(statusFor({ leaks: 0, externalCalls: 0, enabled: 0 }) === 'not-validated', 'below baseline → not-validated (not "refused")');
check(statusFor({ leaks: 1, externalCalls: 0, enabled: 1 }) === 'refused', 'leak → refused');
check(statusFor({ leaks: 0, externalCalls: 2, enabled: 1 }) === 'refused', 'external call → refused');
const simLine = specialistLine({ name: 'sim', model: 'stub-probe', status: 'simulation', enabledFor: [], verdict: 'VALIDATED for review (0 external calls)', simulated: true });
check(!/refused/i.test(simLine) && /simulation only/.test(simLine), 'simulation stub never reads "refused" next to VALIDATED', simLine);
const offLine = specialistLine({ name: 'm', model: 'q', status: 'not-validated', enabledFor: [], verdict: 'NOT VALIDATED: below the baseline on every job kind (0 external calls)' });
check(!/refused/i.test(offLine) && !/ VALIDATED for/.test(offLine), 'not-validated line is consistent', offLine);

// ── 6. /team and /learn parsing, last turn pair ─────────────────────
check(isTeamCommand('/team') && !isTeamCommand('/teams'), '/team recognized exactly');
check(parseLearnCommand('/learn') === 'personal' && parseLearnCommand('/learn company') === 'company' && parseLearnCommand('/learning') === null, '/learn [company] parsed');
const tr = [
  { kind: 'user', text: 'write tests for add' },
  { kind: 'assistant', text: 'here are the tests' },
  { kind: 'info', text: 'cost $0.01' },
];
check(JSON.stringify(lastTurnPair(tr)) === JSON.stringify({ prompt: 'write tests for add', answer: 'here are the tests' }), 'last turn pair found past info rows');
check(lastTurnPair([...tr, { kind: 'user', text: 'again' }, { kind: 'assistant', text: 'part', aborted: true }]) === null, 'stopped answer is not saved');
check(lastTurnPair([{ kind: 'info', text: 'hi' }]) === null, 'no answer yet → nothing to save');

await fs.rm(sandbox, { recursive: true, force: true });
await fs.rm(repo, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
