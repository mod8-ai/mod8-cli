/**
 * The probe: a local, deterministic test writer.  No model, no network,
 * no cost.  It loads the function in a worktree, calls it with a fixed
 * pool of inputs, keeps the calls whose result is stable, and writes a
 * node:test file that pins those results (characterization tests).
 *
 * It is used three ways:
 *   1. as the "floor" member in simulations (what can be done for $0),
 *   2. as the stand-in private specialist when no local model server is
 *      running (Stage 6 simulation),
 *   3. to check that a kind-A task is fair: if even the probe cannot catch
 *      the planted bug, the task is marked "hard".
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tsxLoader, type Worktree } from './checks.js';
import type { TestsTask } from './tasks.js';

const POOL: unknown[] = [
  '', 'a', 'hello world', 'Write unit tests for the parser', 'review my changes', '/compare',
  'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', 'anthropic', 'deepseek', 'mod8.ai', 'x'.repeat(300),
  0, 1, -1, 2, 8, 12, 1024, 2048000, 3.5, true, false, null, undefined, [], [1, 2, 3], ['a', 'b'], {},
];

function combos(arity: number): unknown[][] {
  if (arity <= 0) return [[]];
  if (arity === 1) return POOL.map((v) => [v]);
  const small = [POOL[0], POOL[2], POOL[7], POOL[11], POOL[12], POOL[14], POOL[22], POOL[25]];
  if (arity === 2) {
    const out: unknown[][] = [];
    for (const a of POOL) for (const b of small) out.push([a, b]);
    return out.slice(0, 120);
  }
  const out: unknown[][] = [];
  for (const a of small) for (const b of small) for (const c of small.slice(0, 4)) out.push([a, b, c]);
  return out.slice(0, 120);
}

/** JS source for a value (JSON plus undefined). */
function lit(v: unknown): string {
  if (v === undefined) return 'undefined';
  return JSON.stringify(v);
}

const RUNNER = `
const [modPath, fn, callsJson] = process.argv.slice(1);
const m = await import(modPath);
const f = m[fn];
const calls = JSON.parse(callsJson, (k, v) => (v === '__undef__' ? undefined : v));
const out = [];
for (let i = 0; i < calls.length; i++) {
  const args = calls[i];
  const once = () => { try { const r = f(...args); if (r && typeof r.then === 'function') return { skip: true }; return { r: JSON.stringify(r) }; } catch (e) { return { threw: true }; } };
  const a = once(); const b = once();
  if (a.skip || JSON.stringify(a) !== JSON.stringify(b)) continue;
  out.push({ i, ...a });
}
process.stdout.write(JSON.stringify(out));
`;

export interface ProbeResult { code: string; calls: number }

/** Write characterization tests for task.fn by running it in the worktree. */
export function probeTests(wt: Worktree, task: TestsTask, maxCases = 24): ProbeResult {
  const sandbox = mkdtempSync(join(tmpdir(), 'mod8-probe-'));
  try {
    const calls = combos(Math.min(task.arity, 3)).map((c) => c.map((v) => (v === undefined ? '__undef__' : v)));
    const r = spawnSync(
      process.execPath,
      ['--import', tsxLoader(), '--input-type=module', '-e', RUNNER, join(wt.path, task.file), task.fn, JSON.stringify(calls)],
      { cwd: wt.path, encoding: 'utf8', timeout: 20_000, env: { ...process.env, HOME: sandbox, MOD8_CONFIG_DIR: sandbox } }
    );
    let rows: Array<{ i: number; args: unknown[]; r?: string; threw?: boolean }> = [];
    try {
      rows = (JSON.parse(r.stdout || '[]') as Array<{ i: number; r?: string; threw?: boolean }>).map((row) => ({ ...row, args: calls[row.i]! }));
    } catch {
      rows = [];
    }
    // prefer variety: distinct results first, then the rest
    const seen = new Set<string>();
    const picked: typeof rows = [];
    for (const row of rows) {
      const key = row.threw ? 'throw' : row.r ?? 'undefined';
      if (!seen.has(key)) { seen.add(key); picked.push(row); }
    }
    for (const row of rows) if (picked.length < maxCases && !picked.includes(row)) picked.push(row);
    const cases = picked.slice(0, maxCases);
    const imp = `../../${task.file.replace(/\.(ts|mts)$/, '.js')}`;
    const body = cases
      .map((c, i) => {
        const args = c.args.map((v) => lit(v === '__undef__' ? undefined : v)).join(', ');
        return c.threw
          ? `test('case ${i + 1}: throws', () => {\n  assert.throws(() => ${task.fn}(${args}));\n});`
          : `test('case ${i + 1}', () => {\n  assert.equal(JSON.stringify(${task.fn}(${args})), ${c.r === undefined ? 'undefined' : lit(c.r)});\n});`;
      })
      .join('\n\n');
    const code =
      `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${task.fn} } from '${imp}';\n\n` +
      (body || `test('loads', () => {\n  assert.equal(typeof ${task.fn}, 'function');\n});`) +
      '\n';
    return { code: '```js\n' + code + '```', calls: cases.length };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
