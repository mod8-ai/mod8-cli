/**
 * Stage 2 — task sets with known answers, built from a repo's own history.
 *
 * Kind A, "write tests": exported pure functions that no test or spec names.
 *   The task is "write tests for X".  Each task carries ONE planted bug (a
 *   single-line operator flip inside X).  Checks are mechanical: the tests
 *   load, pass on today's code, FAIL with the planted bug, and leave every
 *   source file untouched.
 *
 * Kind B, "review a change": commits that a later fix commit corrected.
 *   The reviewer sees only the original commit's diff.  The answer key is
 *   the lines the fix removed or changed, traced back with `git blame` to
 *   the commit that wrote them (file + line numbers as of that commit).
 *
 * Both kinds are sorted by date; the newest quarter is held back as the
 * UNSEEN set: never used for examples, retrieval or tuning.
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';
import { isBlockedRepo, readJson, repoKey, teamDir, writeJson } from './paths.js';
import { priceFor } from '../providers/pricing.js';

export type TaskKind = 'tests' | 'review';

export interface PlantedBug {
  file: string;
  line: number; // 1-based
  before: string;
  after: string;
  op: string;
}

export interface TestsTask {
  id: string;
  kind: 'tests';
  ts: number; // when the function's export line was written (blame)
  file: string; // repo-relative
  fn: string;
  arity: number;
  source: string; // the function's source text
  bug: PlantedBug;
  split: 'seen' | 'unseen';
}

export interface AnswerKey {
  file: string; // path as of the introducing commit
  lines: number[]; // line numbers as of the introducing commit
}

export interface ReviewTask {
  id: string;
  kind: 'review';
  ts: number; // introducing commit time
  commit: string; // introducing commit (short sha)
  fixCommit: string;
  fixSubject: string;
  diff: string; // what the reviewer sees
  answer: AnswerKey[];
  split: 'seen' | 'unseen';
}

export type Task = TestsTask | ReviewTask;

export interface TaskSet {
  v: 1;
  repo: string; // absolute root
  repoKey: string;
  head: string;
  builtAt: number;
  tasks: Task[];
  notes: string[];
  /** tests task id → can the local test writer pass it?  Filled lazily
   *  (mock runs use only these, so mock skill decides the outcome). */
  probeSolves?: Record<string, boolean>; // what was skipped and why
}

const git = (root: string, args: string[], maxBuffer = 64 * 1024 * 1024): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'ignore'] });

// ── kind A ──────────────────────────────────────────────────────────

/** Bodies that touch the outside world are not fair "write tests" targets
 *  (and calling them with probe inputs could write files). */
const IMPURE_RE =
  /\b(fs\.|promises|readFile|writeFile|appendFile|unlink|rmSync|mkdir|spawn|exec(File)?(Sync)?|fetch\(|process\.|await|setTimeout|setInterval|Date\.now|Math\.random|new Date\(\)|require\(|import\(|console\.)/;

/** Single-line operator flips, tried in order; the first that applies wins. */
const MUTATIONS: Array<{ op: string; re: RegExp; to: string }> = [
  { op: '=== → !==', re: / === /, to: ' !== ' },
  { op: '!== → ===', re: / !== /, to: ' === ' },
  { op: '<= → <', re: / <= /, to: ' < ' },
  { op: '>= → >', re: / >= /, to: ' > ' },
  { op: '< → <=', re: / < /, to: ' <= ' },
  { op: '> → >=', re: / > (?!=)/, to: ' >= ' },
  { op: '&& → ||', re: / && /, to: ' || ' },
  { op: '|| → &&', re: / \|\| /, to: ' && ' },
  { op: '+ 1 → - 1', re: / \+ 1\b/, to: ' - 1' },
  { op: '- 1 → + 1', re: / - 1\b/, to: ' + 1' },
  { op: 'true → false', re: /\breturn true\b/, to: 'return false' },
  { op: 'false → true', re: /\breturn false\b/, to: 'return true' },
];

/** For each line: does it START inside a multi-line template literal? */
function templateMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let inside = false;
  for (const raw of lines) {
    mask.push(inside);
    const noStr = raw.replace(/\\./g, '').replace(/'[^']*'|"[^"]*"/g, '""');
    const ticks = (noStr.match(/`/g) ?? []).length;
    if (ticks % 2 === 1) inside = !inside;
  }
  return mask;
}

function plantBug(lines: string[], bodyStart: number, bodyEnd: number, file: string): PlantedBug | null {
  const inTpl = templateMask(lines);
  for (const m of MUTATIONS) {
    for (let i = bodyStart; i <= bodyEnd; i++) {
      const raw = lines[i]!;
      const t = raw.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
      if (inTpl[i] || inTpl[i + 1]) continue; // inside or opening a multi-line string
      // keep the flip outside string/regex/template literals (cheap guard)
      const code = raw.replace(/(['"`]).*?\1/g, '""').replace(/\/[^/\n]+\/[gimsuy]*/g, '//');
      if (!m.re.test(code)) continue;
      // apply the flip at the same place it matched in the code view
      const idx = code.search(m.re);
      const seg = raw.slice(idx);
      if (!m.re.test(seg) || seg.search(m.re) !== 0) continue;
      const after = raw.slice(0, idx) + seg.replace(m.re, m.to);
      if (after === raw) continue;
      return { file, line: i + 1, before: raw, after, op: m.op };
    }
  }
  return null;
}

/** Find the body of `export function name(` starting at line idx: returns
 *  [firstBodyLine, closingLine] (0-based) or null. */
function functionSpan(lines: string[], idx: number): [number, number] | null {
  let depthParen = 0;
  let started = false;
  let i = idx;
  let col = lines[idx]!.indexOf('(');
  // walk params
  for (; i < lines.length && i < idx + 40; i++, col = 0) {
    const L = lines[i]!;
    for (let c = col; c < L.length; c++) {
      if (L[c] === '(') { depthParen++; started = true; }
      else if (L[c] === ')') {
        depthParen--;
        if (started && depthParen === 0) {
          // body opens at the first "{" that ends a line after the params
          for (let j = i; j < lines.length && j < i + 15; j++) {
            const rest = j === i ? L.slice(c) : lines[j]!;
            if (/\{\s*$/.test(rest)) {
              // match braces from here to the closing line
              let depth = 0;
              for (let k = j; k < lines.length; k++) {
                const s = (k === j ? rest : lines[k]!).replace(/(['"`]).*?\1/g, '""');
                for (const ch of s) {
                  if (ch === '{') depth++;
                  else if (ch === '}') depth--;
                }
                if (depth <= 0 && k > j) return [j + 1, k];
              }
              return null;
            }
          }
          return null;
        }
      }
    }
  }
  return null;
}

function listFiles(root: string, dir: string): string[] {
  try {
    return git(root, ['ls-files', dir]).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function blameTime(root: string, file: string, line: number): number {
  try {
    const out = git(root, ['blame', '--porcelain', '-L', `${line},${line}`, 'HEAD', '--', file]);
    const m = /^author-time (\d+)/m.exec(out);
    return m ? Number(m[1]) * 1000 : 0;
  } catch {
    return 0;
  }
}

export function buildTestsTasks(root: string, notes: string[]): TestsTask[] {
  const files = [...listFiles(root, 'src'), ...listFiles(root, 'lib')]
    .filter((f) => /\.(ts|mts|js|mjs)$/.test(f) && !/\.(test|spec)\.|\.d\.ts$/.test(f));
  // Everything a test or spec could name a function by.
  const testCorpus = [...listFiles(root, 'test'), ...listFiles(root, 'tests'), ...listFiles(root, 'specs'), ...listFiles(root, '__tests__')]
    .map((f) => {
      try {
        return execFileSync('git', ['show', `HEAD:${f}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      } catch {
        return '';
      }
    })
    .join('\n');
  const out: TestsTask[] = [];
  let tested = 0;
  let impure = 0;
  let noBug = 0;
  for (const f of files) {
    let text: string;
    try {
      // committed content: jobs run in a worktree at HEAD, so line numbers
      // must come from HEAD, not from uncommitted edits
      text = execFileSync('git', ['show', `HEAD:${f}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      continue;
    }
    if (/from ['"](ink|react)['"]/.test(text)) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^export function (\w+)\s*(<[^>]*>)?\s*\(/.exec(lines[i]!);
      if (!m) continue;
      const fn = m[1]!;
      if (new RegExp(`\\b${fn}\\b`).test(testCorpus)) { tested++; continue; }
      const span = functionSpan(lines, i);
      if (!span) continue;
      const [b0, b1] = span;
      if (b1 - b0 > 60) continue;
      const src = lines.slice(i, b1 + 1).join('\n');
      if (IMPURE_RE.test(src)) { impure++; continue; }
      const bug = plantBug(lines, b0, b1 - 1, f);
      if (!bug) { noBug++; continue; }
      // arity: count top-level commas in the param list
      const params = src.slice(src.indexOf('(') + 1, src.indexOf(')')).trim();
      const arity = params ? params.split(/,(?![^<{[(]*[>}\])])/).filter((p) => p.trim() && !p.includes('?')).length : 0;
      out.push({
        id: `A-${f.replace(/^(src|lib)\//, '').replace(/\.[a-z]+$/, '').replace(/[^A-Za-z0-9]+/g, '_')}-${fn}`,
        kind: 'tests',
        ts: blameTime(root, f, i + 1),
        file: f,
        fn,
        arity,
        source: src,
        bug,
        split: 'seen',
      });
    }
  }
  notes.push(`kind A: ${out.length} tasks; skipped ${tested} already named by a test/spec, ${impure} impure (I/O, time, env), ${noBug} with no single-line bug to plant`);
  return out;
}

// ── kind B ──────────────────────────────────────────────────────────

/** A commit whose subject says it corrects earlier work. */
export const FIX_SUBJECT_RE = /^(fix\b|fix\(|.*\b(fix(es|ed)?|don't|do not|stop|instead of|so the|regression|broke|bug)\b)/i;

interface Hunk { file: string; oldStart: number; oldCount: number }

function fixHunks(root: string, sha: string): Hunk[] {
  const diff = git(root, ['diff', '-U0', '--no-color', `${sha}^`, sha, '--', '.']);
  const out: Hunk[] = [];
  let file = '';
  for (const line of diff.split('\n')) {
    const fm = /^--- a\/(.+)$/.exec(line);
    if (fm) { file = fm[1]!; continue; }
    if (line.startsWith('--- /dev/null')) { file = ''; continue; }
    const hm = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
    if (hm && file && /\.(ts|tsx|js|mjs|mts|cjs)$/.test(file) && !/\.(test|spec)\./.test(file)) {
      out.push({ file, oldStart: Number(hm[1]), oldCount: hm[2] === undefined ? 1 : Number(hm[2]) });
    }
  }
  return out;
}

export function buildReviewTasks(root: string, notes: string[], maxDiffBytes = 40_000): ReviewTask[] {
  const log = git(root, ['log', '--no-merges', '--format=%H%x09%s']).split('\n').filter(Boolean);
  const fixes = log.map((l) => l.split('\t') as [string, string]).filter(([, s]) => FIX_SUBJECT_RE.test(s));
  const out: ReviewTask[] = [];
  let noLines = 0;
  let tooBig = 0;
  let root0 = 0;
  for (const [sha, subject] of fixes) {
    let hunks: Hunk[];
    try {
      hunks = fixHunks(root, sha);
    } catch {
      continue; // root commit
    }
    // blame the removed/changed lines (a pure addition blames its anchor line)
    const votes = new Map<string, Map<string, Set<number>>>(); // commit -> file -> lines(orig)
    for (const h of hunks) {
      const start = Math.max(1, h.oldStart);
      const count = Math.max(1, h.oldCount);
      let porcelain: string;
      try {
        porcelain = git(root, ['blame', '--porcelain', '-L', `${start},+${count}`, `${sha}^`, '--', h.file]);
      } catch {
        continue;
      }
      let cur = '';
      let curOrig = 0;
      const fileOf = new Map<string, string>();
      for (const line of porcelain.split('\n')) {
        const hm = /^([0-9a-f]{40}) (\d+) \d+/.exec(line);
        if (hm) { cur = hm[1]!; curOrig = Number(hm[2]); continue; }
        const fm = /^filename (.+)$/.exec(line);
        if (fm && cur) fileOf.set(cur, fm[1]!);
        if (line.startsWith('\t') && cur) {
          const f = fileOf.get(cur) ?? h.file;
          const byFile = votes.get(cur) ?? new Map<string, Set<number>>();
          const set = byFile.get(f) ?? new Set<number>();
          set.add(curOrig);
          byFile.set(f, set);
          votes.set(cur, byFile);
        }
      }
    }
    if (votes.size === 0) { noLines++; continue; }
    // the introducing commit = the one that wrote most of the corrected lines
    let best = '';
    let bestN = 0;
    for (const [c, byFile] of votes) {
      const n = [...byFile.values()].reduce((a, s) => a + s.size, 0);
      if (n > bestN) { best = c; bestN = n; }
    }
    let parentOk = true;
    try { git(root, ['rev-parse', `${best}^`]); } catch { parentOk = false; }
    if (!parentOk) { root0++; continue; } // the initial commit is not a reviewable change
    const answer: AnswerKey[] = [...votes.get(best)!].map(([file, set]) => ({ file, lines: [...set].sort((a, b) => a - b) }));
    let diff = git(root, ['show', '--no-color', '--format=commit %h%nDate: %ad%n%n    %s%n', '--date=short', best, '--', ...answer.map((a) => a.file)]);
    if (diff.length > maxDiffBytes) { tooBig++; continue; }
    const ts = Number(git(root, ['show', '-s', '--format=%ct', best]).trim()) * 1000;
    // The reviewer must not see the commit message of a later fix; the
    // introducing commit's own message is fine (a reviewer sees it too).
    diff = diff.replace(/\r/g, '');
    out.push({
      id: `B-${best.slice(0, 7)}-${sha.slice(0, 7)}`,
      kind: 'review',
      ts,
      commit: best.slice(0, 7),
      fixCommit: sha.slice(0, 7),
      fixSubject: subject,
      diff,
      answer,
      split: 'seen',
    });
  }
  notes.push(`kind B: ${out.length} tasks from ${fixes.length} fix commits; skipped ${noLines} with no traceable code lines, ${tooBig} with a diff over ${maxDiffBytes} bytes, ${root0} that blame the initial commit`);
  return out;
}

// ── split, save, load ───────────────────────────────────────────────

/** Sort by date; the newest `unseenShare` (at least one when there are
 *  two or more) become the unseen set. */
export function splitByDate<T extends Task>(tasks: T[], unseenShare = 0.25): T[] {
  const sorted = [...tasks].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id));
  const n = sorted.length < 2 ? 0 : Math.max(1, Math.round(sorted.length * unseenShare));
  return sorted.map((t, i) => ({ ...t, split: i >= sorted.length - n ? 'unseen' : 'seen' }));
}

export function taskSetPath(root: string): string {
  return teamDir('tasksets', `${repoKey(root)}.json`);
}

export async function buildTaskSet(root: string): Promise<TaskSet> {
  const block = await isBlockedRepo(root);
  if (block.blocked) throw new Error(`refusing to build tasks from ${root}: ${block.why}`);
  const notes: string[] = [];
  const a = splitByDate(buildTestsTasks(root, notes));
  const b = splitByDate(buildReviewTasks(root, notes));
  const set: TaskSet = {
    v: 1,
    repo: root,
    repoKey: repoKey(root),
    head: git(root, ['rev-parse', '--short', 'HEAD']).trim(),
    builtAt: Date.now(),
    tasks: [...a, ...b],
    notes,
  };
  await writeJson(taskSetPath(root), set);
  return set;
}

export async function loadTaskSet(root: string): Promise<TaskSet | null> {
  return readJson<TaskSet | null>(taskSetPath(root), null);
}

// ── prompts (exactly what a member is sent) ─────────────────────────

export function promptFor(task: Task, examples: string[] = []): string {
  const ex = examples.length
    ? `\n\nApproved examples from this repo (follow their style):\n${examples.map((e, i) => `--- example ${i + 1} ---\n${e}`).join('\n')}\n`
    : '';
  if (task.kind === 'tests') {
    const imp = `../../${task.file.replace(/\.(ts|mts)$/, '.js')}`;
    return (
      `Write tests for the function \`${task.fn}\` in ${task.file}.\n` +
      `Reply with ONE fenced code block: a complete ES module test file using node:test and node:assert/strict.\n` +
      `It will be saved as test/mod8-task/${task.id}.test.mjs, so import the function with:\n` +
      `  import { ${task.fn} } from '${imp}';\n` +
      `The tests must pass on the code as it is, and should fail if the function's behaviour changes. Do not modify any source file.${ex}\n\n` +
      `\`\`\`ts\n${task.source}\n\`\`\``
    );
  }
  return (
    `Review this change. List real bugs only, one per line, as "path:line — problem". ` +
    `Say "no bugs found" if there are none.${ex}\n\n\`\`\`diff\n${task.diff}\n\`\`\``
  );
}

// ── cost estimate ───────────────────────────────────────────────────

export const OUTPUT_TOKENS: Record<TaskKind, number> = { tests: 1500, review: 700 };

export function estimateTokens(task: Task): { input: number; output: number } {
  return { input: Math.ceil(promptFor(task).length / 3.5) + 400, output: OUTPUT_TOKENS[task.kind] };
}

export interface CostLine { model: string; tasks: number; inputTokens: number; outputTokens: number; usd: number }

export function estimateCost(tasks: Task[], models: string[]): CostLine[] {
  return models.map((model) => {
    let i = 0;
    let o = 0;
    for (const t of tasks) {
      const e = estimateTokens(t);
      i += e.input;
      o += e.output;
    }
    return { model, tasks: tasks.length, inputTokens: i, outputTokens: o, usd: priceFor(model, i, o) };
  });
}

export function relTo(root: string, p: string): string {
  return relative(root, p) || '.';
}

export async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
