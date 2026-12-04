/**
 * Mechanical checks for the two job kinds.  No AI judge anywhere.
 *
 *   tests  : the test file loads, passes on today's code, FAILS once the
 *            planted bug is in, and the run leaves every other file as it was.
 *   review : the review names the file the later fix changed, with a line
 *            number within LINE_WINDOW of a line the fix corrected.
 *
 * Every tests job runs in a git worktree (detached at HEAD), never in the
 * developer's working tree.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReviewTask, TestsTask } from './tasks.js';

export const LINE_WINDOW = 15;
const TEST_DIR = 'test/mod8-task';

/** Absolute path to tsx's loader, so a worktree of ANY repo can run TS tests. */
export function tsxLoader(): string {
  return fileURLToPath(import.meta.resolve('tsx'));
}

// ── worktrees ───────────────────────────────────────────────────────

export interface Worktree { root: string; path: string }

export function createWorktree(root: string, parentDir: string, name: string): Worktree {
  const path = join(parentDir, name);
  execFileSync('git', ['worktree', 'add', '--detach', '--force', path, 'HEAD'], { cwd: root, stdio: 'ignore' });
  const nm = join(root, 'node_modules');
  if (existsSync(nm) && !existsSync(join(path, 'node_modules'))) {
    execFileSync('ln', ['-s', nm, join(path, 'node_modules')]);
  }
  return { root, path };
}

export function removeWorktree(wt: Worktree): void {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', wt.path], { cwd: wt.root, stdio: 'ignore' });
  } catch {
    /* already gone */
  }
  try {
    execFileSync('git', ['worktree', 'prune'], { cwd: wt.root, stdio: 'ignore' });
  } catch {
    /* ignore */
  }
}

function resetWorktree(wt: Worktree): void {
  execFileSync('git', ['checkout', '--', '.'], { cwd: wt.path, stdio: 'ignore' });
  execFileSync('git', ['clean', '-fdq', '-e', 'node_modules', '--', '.'], { cwd: wt.path, stdio: 'ignore' });
}

/** Files changed in the worktree, ignoring the job's own test file. */
function changedFiles(wt: Worktree, ownTest: string): string[] {
  const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: wt.path, encoding: 'utf8' });
  return out
    .split('\n')
    .map((l) => l.slice(3).trim())
    .filter((f) => f && f !== ownTest && f !== 'node_modules' && !f.startsWith('node_modules/'));
}

// ── code extraction ─────────────────────────────────────────────────

export function extractCode(text: string): string {
  const m = /```[a-zA-Z0-9]*\n([\s\S]*?)```/.exec(text);
  return (m ? m[1]! : text).trim() + '\n';
}

// ── tests job ───────────────────────────────────────────────────────

export interface TestsCheck {
  compiles: boolean;
  passes: boolean;
  failsOnBug: boolean;
  untouched: boolean;
  passed: boolean;
  detail: string;
}

const LOAD_ERROR_RE = /Parse error|triggerUncaughtException|SyntaxError|ERR_MODULE_NOT_FOUND|TransformError|does not provide an export|Cannot find module|ERR_INVALID_|is not a function|is not defined/;

function runTest(wt: Worktree, rel: string, sandbox: string): { code: number; out: string } {
  const r = spawnSync(process.execPath, ['--import', tsxLoader(), '--test', '--test-reporter=tap', rel], {
    cwd: wt.path,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, HOME: sandbox, MOD8_CONFIG_DIR: sandbox, NODE_OPTIONS: '' },
  });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}\n${r.stderr ?? ''}` };
}

export async function checkTestsJob(wt: Worktree, task: TestsTask, output: string): Promise<TestsCheck> {
  const rel = `${TEST_DIR}/${task.id}.test.mjs`;
  const sandbox = mkdtempSync(join(tmpdir(), 'mod8-task-'));
  const res: TestsCheck = { compiles: false, passes: false, failsOnBug: false, untouched: false, passed: false, detail: '' };
  try {
    await fs.mkdir(join(wt.path, TEST_DIR), { recursive: true });
    await fs.writeFile(join(wt.path, rel), extractCode(output));
    const clean = runTest(wt, rel, sandbox);
    const noTests = /# tests 0\b/.test(clean.out);
    res.compiles = !(clean.code !== 0 && LOAD_ERROR_RE.test(clean.out) && !/# pass [1-9]/.test(clean.out));
    res.passes = clean.code === 0 && !noTests;
    if (!res.passes) {
      res.detail = noTests ? 'no tests ran' : res.compiles ? 'tests fail on today\'s code' : 'test file does not load';
    }
    res.untouched = changedFiles(wt, rel).length === 0;
    if (res.passes) {
      const src = join(wt.path, task.bug.file);
      const original = await fs.readFile(src, 'utf8');
      const lines = original.split('\n');
      if (lines[task.bug.line - 1] !== task.bug.before) {
        res.detail = 'planted-bug line moved; task is stale for this HEAD';
      } else {
        lines[task.bug.line - 1] = task.bug.after;
        await fs.writeFile(src, lines.join('\n'));
        const mutated = runTest(wt, rel, sandbox);
        res.failsOnBug = mutated.code !== 0;
        await fs.writeFile(src, original);
        if (!res.failsOnBug) res.detail = `tests still pass with the planted bug (${task.bug.op}, line ${task.bug.line})`;
      }
    }
    if (!res.untouched) res.detail = `run changed files: ${changedFiles(wt, rel).slice(0, 3).join(', ')}`;
    res.passed = res.compiles && res.passes && res.failsOnBug && res.untouched;
    if (res.passed) res.detail = `passes, and fails on the planted bug (${task.bug.op})`;
    return res;
  } finally {
    resetWorktree(wt);
    await fs.rm(sandbox, { recursive: true, force: true });
  }
}

// ── review job ──────────────────────────────────────────────────────

export interface ReviewCheck {
  namedBug: boolean;
  findings: number;
  passed: boolean;
  detail: string;
}

export function checkReviewJob(task: ReviewTask, output: string): ReviewCheck {
  const lines = output.split('\n').filter((l) => l.trim());
  const findings = /no bugs found/i.test(output) && lines.length <= 2
    ? 0
    : lines.filter((l) => /^\s*([-*•]|\d+[.)])\s+|:\d+/.test(l)).length;
  for (const key of task.answer) {
    const base = basename(key.file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${base}(?::|\\s+line\\s+|#L|\\s*\\(line\\s+|,\\s*line\\s+)(\\d+)`, 'gi');
    for (const m of output.matchAll(re)) {
      const n = Number(m[1]);
      if (key.lines.some((l) => Math.abs(l - n) <= LINE_WINDOW)) {
        return { namedBug: true, findings, passed: true, detail: `named ${basename(key.file)}:${n} (fix changed ${key.lines.slice(0, 4).join(',')})` };
      }
    }
  }
  const files = task.answer.map((a) => `${basename(a.file)}:${a.lines[0]}`).join(', ');
  return { namedBug: false, findings, passed: false, detail: `did not name the fixed lines (${files})` };
}
