/**
 * Find what the developer actually asked for a commit, from Claude Code's own
 * conversation files (~/.claude/projects/<dir>/<session>.jsonl).
 *
 * A commit is matched to the conversation whose `git commit` command carries
 * the commit's subject line, made around the commit time.  That works in any
 * folder: worktrees, a session started in the home folder, another checkout.
 *
 * The request is what the developer TYPED in that conversation since the
 * previous commit there (pasted text included).  Not taken: Claude's replies,
 * tool output, system notes, "session continued" summaries, sub-agent traffic.
 * When only short replies were typed ("go", "yes"), the nearest earlier real
 * message in the same conversation is taken too, because that is what "go"
 * agreed to.
 */

import { promises as fs, existsSync } from 'node:fs';
import { join } from 'node:path';
import { claudeDir } from './reader.js';

export interface FoundRequest {
  session: string;
  /** The typed messages, oldest first. */
  messages: string[];
  /** When the matching `git commit` ran. */
  at: number;
}

const MAX_REQUEST_CHARS = 6000;
const MAX_MESSAGES = 8;
/** Typed replies that only agree; alone they say nothing about the work. */
const ACK = /^(go|go!+|yes|yep|ok|okay|do it|ship it|continue|next|sure|y|good|great|thanks|merge|push|deploy|done|fix|fix it|fix them|all|both)[\s!.?]*$/i;

/** Enough typed to say what was wanted: one message of 80+ characters, or 120 in all. */
const rich = (msgs: string[]) => msgs.some((m) => m.trim().length >= 80) || msgs.filter(isSubstantive).join(' ').length >= 120;

export function isSubstantive(text: string): boolean {
  const t = text.trim();
  return t.length >= 12 && !ACK.test(t);
}

type Line = { type?: string; timestamp?: string; isSidechain?: boolean; isMeta?: boolean; isCompactSummary?: boolean; message?: { content?: unknown } };

/** Text the person typed in a user line, or '' when the line is not typed text. */
export function typedText(d: Line): string {
  if (d.type !== 'user' || d.isSidechain || d.isMeta || d.isCompactSummary) return '';
  const c = d.message?.content;
  let t = '';
  if (typeof c === 'string') t = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'tool_result')) return '';
    t = c.map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
  }
  if (/^\s*This session is being continued from a previous conversation/.test(t)) return '';
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  t = t.replace(/<\/?pasted_content[^>]*>/g, '');
  // Command echoes, task notices, shell input/output: not a request.
  if (/^\s*<(bash-input|bash-stdout|bash-stderr|command-name|command-message|command-args|local-command-stdout|task-notification)/.test(t)) return '';
  t = t.replace(/<\/?[a-z][a-z0-9_-]*(?:\s[^>]*)?>/gi, '').trim();
  return t;
}

/** The `git commit` command text inside an assistant line, if any. */
function commitCommand(d: Line): string {
  if (d.type !== 'assistant' || d.isSidechain) return '';
  const c = d.message?.content;
  if (!Array.isArray(c)) return '';
  for (const b of c) {
    const blk = b as { type?: string; name?: string; input?: { command?: unknown } };
    if (blk?.type === 'tool_use' && blk.name === 'Bash' && typeof blk.input?.command === 'string' && /\bgit\b[\s\S]*\bcommit\b/.test(blk.input.command)) return blk.input.command;
  }
  return '';
}

async function sessionFiles(since: number): Promise<string[]> {
  const root = join(claudeDir(), 'projects');
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const dir of await fs.readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const p = join(root, dir.name);
    let names: string[] = [];
    try { names = await fs.readdir(p); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue; // sub-agent files live in sub-folders: never read
      const f = join(p, n);
      try { if ((await fs.stat(f)).mtimeMs >= since) out.push(f); } catch { /* gone */ }
    }
  }
  return out;
}

/**
 * For each commit (subject + time), the request typed for it.  Reads each
 * conversation file once.  Commits with no match are absent from the map.
 */
export async function findRequests(commits: Array<{ sha: string; subject: string; ts: number }>): Promise<Map<string, FoundRequest>> {
  const found = new Map<string, FoundRequest>();
  if (!commits.length) return found;
  const oldest = Math.min(...commits.map((c) => c.ts));
  const keyOf = (s: string) => s.trim().slice(0, 60);
  const wanted = commits.filter((c) => keyOf(c.subject).length >= 8);
  for (const file of await sessionFiles(oldest - 3600_000)) {
    let raw: string;
    try { raw = await fs.readFile(file, 'utf8'); } catch { continue; }
    const here = wanted.filter((c) => !found.has(c.sha) && raw.includes(keyOf(c.subject)));
    if (!here.length) continue;
    const lines: Line[] = [];
    for (const l of raw.split('\n')) { if (l) try { lines.push(JSON.parse(l) as Line); } catch { /* torn line */ } }
    let lastCommitIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const cmd = commitCommand(lines[i]!);
      if (!cmd) continue;
      const at = Date.parse(lines[i]!.timestamp ?? '') || 0;
      const cm = here.find((c) => !found.has(c.sha) && cmd.includes(keyOf(c.subject)) && at >= c.ts - 2 * 3600_000 && at <= c.ts + 15 * 60_000);
      if (cm) {
        const messages = requestBefore(lines, lastCommitIdx, i);
        if (messages.length) found.set(cm.sha, { session: file.split('/').pop()!.replace(/\.jsonl$/, ''), messages, at });
      }
      lastCommitIdx = i;
    }
  }
  return found;
}

/** Typed messages after the previous commit and before this one; reaches back
 *  past it for the nearest real message when only "go"-type replies were typed. */
export function requestBefore(lines: Line[], prevCommit: number, commitIdx: number): string[] {
  const typed: Array<{ i: number; t: string }> = [];
  for (let i = commitIdx - 1; i >= 0; i--) {
    const t = typedText(lines[i]!);
    if (!t) continue;
    if (i > prevCommit) { typed.push({ i, t }); continue; }
    // Before the previous commit: only when what was typed since is too thin
    // to say what was wanted ("go", "this what i meant").
    if (rich(typed.map((x) => x.t))) break;
    if (isSubstantive(t)) typed.push({ i, t });
    if (typed.length >= MAX_MESSAGES) break;
  }
  typed.reverse();
  let msgs = typed.slice(-MAX_MESSAGES).map((x) => x.t);
  if (!msgs.some(isSubstantive)) return [];
  // Newest first wins the space; a long paste is cut from its end.
  let total = 0;
  const kept: string[] = [];
  for (let k = msgs.length - 1; k >= 0; k--) {
    const room = MAX_REQUEST_CHARS - total;
    if (room <= 40) break;
    const m = msgs[k]!.length > room ? msgs[k]!.slice(0, room - 1) + '…' : msgs[k]!;
    kept.unshift(m);
    total += m.length;
  }
  msgs = kept;
  return msgs;
}
