/**
 * `mod8 new <website or description>` — start a business project on mod8.ai.
 *
 *   mod8 new koorarentals.com
 *   mod8 new "We rent 6 villas with pools in Tamarindo, Costa Rica"
 *   mod8 new koorarentals.com --about "Villas with pools" --name Koora
 *
 * Plain `mod8 new` (no words) still starts a fresh chat session; cli.ts decides.
 * The web does the work: it checks the address, reads the site and writes the
 * brief. This only sends what you typed, with your mod8 key.
 */
import chalk from 'chalk';
import { readAuth } from '../storage/auth.js';
import { apiBase } from '../company/sync.js';

export const WEB_BASE = 'https://mod8.ai';

export interface NewProjectInput { url: string; about: string; name: string }
export interface NewProjectResult { id: string; name: string; siteUrl: string; brief: unknown | null; briefError: string | null }

/** One word that looks like an address is the website; anything else is the description. */
export function parseNewProjectArgs(words: string[], opts: { about?: string; name?: string; url?: string } = {}): NewProjectInput {
  const text = words.join(' ').trim();
  const looksLikeUrl = (s: string) => !/\s/.test(s) && /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(s);
  let url = (opts.url ?? '').trim();
  let about = (opts.about ?? '').trim();
  if (text) {
    if (!url && looksLikeUrl(text)) url = text;
    else about = about ? `${text}\n${about}` : text;
  }
  return { url, about, name: (opts.name ?? '').trim() };
}

export async function createProjectOnWeb(input: NewProjectInput, f: typeof fetch = fetch): Promise<NewProjectResult> {
  const auth = await readAuth();
  if (!auth?.mod8Key) throw new Error('not logged in — run `mod8 login` first');
  const url = `${apiBase()}/projects`;
  let resp: Response;
  try {
    resp = await f(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.mod8Key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', ...input }),
    });
  } catch (err) {
    throw new Error(`could not reach mod8 — ${err instanceof Error ? err.message : String(err)}`);
  }
  const body = (await resp.json().catch(() => ({}))) as Partial<NewProjectResult> & { error?: string };
  if (resp.status === 401) throw new Error('mod8 key not recognized — run `mod8 logout` then `mod8 login`');
  if (!resp.ok) throw new Error(body.error || `mod8 said ${resp.status}`);
  return body as NewProjectResult;
}

export function renderNewProject(r: NewProjectResult): string {
  const lines = [
    `${chalk.green('✓')} Project started: ${chalk.bold(r.name)}`,
    r.siteUrl ? `  Website: ${r.siteUrl}` : '  No website yet: mod8 works from your description.',
    r.brief ? '  mod8 wrote your business brief. Check it and fix anything wrong.' : r.briefError ? `  Brief not written yet: ${r.briefError}` : '',
    `  Open it: ${WEB_BASE}/projects/${encodeURIComponent(r.id)}`,
  ];
  return lines.filter(Boolean).join('\n');
}

export async function newProjectCommand(words: string[], opts: { about?: string; name?: string; url?: string }): Promise<void> {
  const input = parseNewProjectArgs(words, opts);
  if (!input.url && input.about.length < 10) {
    console.error(chalk.red('mod8: ') + 'give your website, or a few words about your business. Example: mod8 new yourbusiness.com');
    process.exitCode = 1;
    return;
  }
  console.log(chalk.dim(input.url ? `Reading ${input.url} …` : 'Starting your project …'));
  try {
    console.log(renderNewProject(await createProjectOnWeb(input)));
  } catch (err) {
    console.error(chalk.red('mod8: ') + (err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
}
