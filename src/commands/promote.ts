/**
 * `mod8 site` and `mod8 promote` — the road from demo to production.
 *
 *   mod8 publish            → always the demo link, <slug>.apps.mod8.ai
 *   mod8 site               → shows the demo link, the production domain,
 *                             and whether the demo is ahead of production
 *   mod8 promote --confirm  → copies the demo, exactly as it is now, to the
 *                             production domain
 *   mod8 promote --rollback --confirm → the version before goes back live
 *
 * Like publish, promote is a dry run until --confirm.  Nothing here builds
 * or uploads files: production can only ever receive what is on the demo.
 */

import { getProjectInfo } from '../agent/projectInfo.js';
import { readAuth } from '../storage/auth.js';
import { slugify, validateSlug } from './publish.js';

export interface SiteInfo {
  slug: string;
  demo: { url: string; updatedAt: number; fileCount: number; totalBytes: number; published: boolean };
  production: {
    domain: string | null;
    url: string | null;
    live: boolean;
    promotedAt: number | null;
    releaseId: string | null;
    fileCount: number | null;
    canRollback: boolean;
  };
  demoHasChanges: boolean;
}

function sitesUrl(): string {
  return process.env['MOD8_SITES_URL'] ?? 'https://mod8-sites-1093407296867.us-central1.run.app';
}

async function resolveSlug(slug?: string): Promise<string> {
  if (slug) return validateSlug(slugify(slug));
  const info = await getProjectInfo(process.cwd());
  return validateSlug(slugify(info.projectName));
}

async function call(path: string, bearer: string, body?: Record<string, unknown>): Promise<SiteInfo> {
  const res = await fetch(`${sitesUrl()}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${bearer}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  if (!res.ok) {
    const msg = json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string'
      ? (json as { error: string }).error
      : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return json as SiteInfo;
}

function when(ts: number | null): string {
  return ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '-';
}

export function formatSite(info: SiteInfo): string {
  const p = info.production;
  const state = !info.demo.published
    ? 'nothing published to the demo yet'
    : !p.live
      ? 'demo is ready, production is not live yet'
      : info.demoHasChanges
        ? 'demo has changes that are NOT live yet'
        : 'production is the same as the demo';
  return (
    `  slug        ${info.slug}\n` +
    `  demo        ${info.demo.url}` + (info.demo.published ? `  (updated ${when(info.demo.updatedAt)}, ${info.demo.fileCount} files)\n` : `  (empty)\n`) +
    `  production  ${p.url ?? 'no domain set'}` + (p.live ? `  (live since ${when(p.promotedAt)})\n` : `  (not live)\n`) +
    `  state       ${state}\n`
  );
}

async function needAuth(cmd: string): Promise<string | null> {
  const auth = await readAuth();
  if (!auth) {
    process.stderr.write(`mod8 ${cmd}: not logged in.  Run \`mod8 login\` first.\n`);
    process.exitCode = 2;
    return null;
  }
  return auth.mod8Key;
}

export async function site(opts: { slug?: string; json?: boolean }): Promise<void> {
  let slug: string;
  try { slug = await resolveSlug(opts.slug); } catch (err) {
    process.stderr.write(`mod8 site: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
    return;
  }
  const key = await needAuth('site');
  if (!key) return;
  try {
    const info = await call(`/_site?slug=${encodeURIComponent(slug)}`, key);
    process.stdout.write(opts.json ? JSON.stringify(info, null, 2) + '\n' : formatSite(info));
  } catch (err) {
    process.stderr.write(`mod8 site: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

export interface PromoteOptions {
  slug?: string;
  /** The real domain.  Needed the first time; remembered after. */
  domain?: string;
  /** Put the version before back live, instead of the demo. */
  rollback?: boolean;
  confirm: boolean;
}

export async function promote(opts: PromoteOptions): Promise<void> {
  let slug: string;
  try { slug = await resolveSlug(opts.slug); } catch (err) {
    process.stderr.write(`mod8 promote: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
    return;
  }
  const key = await needAuth('promote');
  if (!key) return;

  try {
    const now = await call(`/_site?slug=${encodeURIComponent(slug)}`, key);
    const target = opts.domain ?? now.production.domain;

    if (opts.rollback) {
      if (!now.production.canRollback) {
        process.stderr.write(`mod8 promote: there is no earlier production version to go back to.\n`);
        process.exitCode = 2;
        return;
      }
      process.stdout.write(`→ Go back plan${opts.confirm ? '' : ' (dry run)'}\n` + formatSite(now) +
        `  will do     ${now.production.url} shows the version that was live before this one\n`);
      if (!opts.confirm) {
        process.stdout.write(`\nDry run — production not changed.\nRun again with --confirm to go back.\n`);
        return;
      }
      const after = await call('/_rollback', key, { slug });
      process.stdout.write(`\n✓ ${after.production.url} is back on the version before.\n`);
      return;
    }

    if (!now.demo.published) {
      process.stderr.write(`mod8 promote: nothing is on the demo link yet.  Run \`mod8 publish --confirm\` first.\n`);
      process.exitCode = 2;
      return;
    }
    if (!target) {
      process.stderr.write(
        `mod8 promote: this site has no production domain yet.\n` +
        `  Give it once:  mod8 promote --slug ${slug} --domain example.com\n`);
      process.exitCode = 2;
      return;
    }
    process.stdout.write(`→ Go-live plan${opts.confirm ? '' : ' (dry run)'}\n` + formatSite(now) +
      `  will do     copy the demo, exactly as it is now, to ${target}\n`);
    if (!opts.confirm) {
      process.stdout.write(`\nDry run — production not changed.\nRun again with --confirm to go live.\n`);
      return;
    }
    const after = await call('/_promote', key, { slug, ...(opts.domain ? { domain: opts.domain } : {}) });
    process.stdout.write(
      `\n✓ Live: ${after.production.url} now shows what is on ${after.demo.url}\n` +
      (after.production.canRollback ? `  To undo: mod8 promote --slug ${slug} --rollback --confirm\n` : ''));
  } catch (err) {
    process.stderr.write(`mod8 promote: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
