/**
 * Where the model-team data lives.  Everything sits under
 * $MOD8_CONFIG_DIR/team/ (default ~/.config/mod8/team/), resolved at call
 * time so the verify sandbox can point it elsewhere per process.
 *
 *   team/team.json                 pins, role, quality bar, blocked repos
 *   team/tasksets/<repo>.json      task sets built from a repo's history
 *   team/experiments/<id>.json     experiment results (one file each)
 *   team/examples/<scope>/...      approved examples (Stage 5)
 *   team/specialists.json          private specialists and their status
 */

import { promises as fs, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

export function configDir(): string {
  return process.env['MOD8_CONFIG_DIR'] ?? join(homedir(), '.config', 'mod8');
}
export function teamDir(...seg: string[]): string {
  return join(configDir(), 'team', ...seg);
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
export async function writeJson(path: string, value: unknown): Promise<void> {
  await fs.mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(tmp, path);
}

// ── team.json ───────────────────────────────────────────────────────

export interface TeamConfig {
  /** jobKind -> member id the developer pinned (router obeys a pin). */
  pins: Record<string, string>;
  /** 'admin' may accept company-scope examples. */
  role: 'member' | 'admin';
  /** Company id when the developer works inside a company scope. */
  company?: string;
  /** Lower bound a member must clear to be picked for real work. */
  qualityBar: number;
  /** Absolute repo roots that hold client data: never mined, never learned from. */
  blockedRepos: string[];
  /** Developer default member (the fallback). */
  defaultMember?: string;
  /** Permission to learn from kept work, per scope (see team/learning.ts). */
  learning?: { personal?: 'on' | 'off'; company?: 'on' | 'off'; sources?: { mod8?: boolean; claudeCode?: boolean }; decidedAt?: number };
}

export const DEFAULT_TEAM: TeamConfig = { pins: {}, role: 'member', qualityBar: 0.6, blockedRepos: [] };

export async function loadTeam(): Promise<TeamConfig> {
  const t = await readJson<Partial<TeamConfig>>(teamDir('team.json'), {});
  return { ...DEFAULT_TEAM, ...t, pins: { ...(t.pins ?? {}) }, blockedRepos: [...(t.blockedRepos ?? [])] };
}
export async function saveTeam(t: TeamConfig): Promise<void> {
  await writeJson(teamDir('team.json'), t);
}

// ── repos ───────────────────────────────────────────────────────────

/** Top-level of the git repo containing `dir`, or null. */
export function repoRoot(dir: string = process.cwd()): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** Stable short name for a repo: folder name + digest of the full path. */
export function repoKey(root: string): string {
  let h = 0x811c9dc5;
  const s = resolve(root);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const name = basename(s).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40) || 'repo';
  return `${name}-${(h >>> 0).toString(16).padStart(8, '0').slice(0, 6)}`;
}

/** The marker file a repo owner drops to say "this repo holds client data". */
export const CLIENT_DATA_MARKER = '.mod8-client-data';

export interface BlockCheck { blocked: boolean; why?: string }

/** Client-data repos are never mined for tasks and never feed examples. */
export async function isBlockedRepo(root: string): Promise<BlockCheck> {
  const abs = resolve(root);
  if (existsSync(join(abs, CLIENT_DATA_MARKER))) {
    return { blocked: true, why: `${CLIENT_DATA_MARKER} marker in the repo` };
  }
  const t = await loadTeam();
  for (const b of t.blockedRepos) {
    const rb = resolve(b);
    if (abs === rb || abs.startsWith(rb + '/')) return { blocked: true, why: `listed as a client-data repo (${rb})` };
  }
  return { blocked: false };
}
