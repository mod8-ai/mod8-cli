// mod8 site / mod8 promote: demo → production. A fake sites service on localhost, no real network.
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createServer } from 'http';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const BIN = fileURLToPath(new URL('../bin/mod8.js', import.meta.url));
const sandbox = await fs.mkdtemp(join(tmpdir(), 'mod8-promote-test-'));
await fs.writeFile(join(sandbox, 'auth.json'), JSON.stringify({ mod8Key: 'mod8_test_key', proxyUrl: 'http://127.0.0.1:1' }));
const empty = await fs.mkdtemp(join(tmpdir(), 'mod8-promote-nologin-'));

let pass = 0, fail = 0;
const check = (cond, label, detail) => { if (cond) { pass++; console.log(`  ✓ ${label}`); } else { fail++; console.error(`  ✗ ${label} — ${detail ?? ''}`); } };

// The fake service keeps one site and counts what changed production.
const state = { published: true, domain: null, live: null, previous: null, demoUpdatedAt: 2000 };
const calls = [];
const info = () => ({
  slug: 'lajoya',
  demo: { url: 'https://lajoya.apps.mod8.ai', updatedAt: state.demoUpdatedAt, fileCount: state.published ? 3 : 0, totalBytes: 9, published: state.published },
  production: {
    domain: state.domain, url: state.domain ? `https://${state.domain}` : null, live: !!state.live,
    promotedAt: state.live ? 3000 : null, releaseId: state.live, fileCount: state.live ? 3 : null, canRollback: !!state.previous,
  },
  demoHasChanges: state.published && (!state.live || state.live !== `r${state.demoUpdatedAt}`),
});
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization });
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== 'Bearer mod8_test_key') return send(401, { error: 'unknown api key or sign-in' });
    const slug = body.slug ?? url.searchParams.get('slug');
    if (slug !== 'lajoya') return send(404, { error: `no site "${slug}"` });
    if (url.pathname === '/_site') return send(200, info());
    if (url.pathname === '/_promote') {
      if (body.domain) state.domain = body.domain;
      state.previous = state.live; state.live = `r${state.demoUpdatedAt}`;
      return send(200, info());
    }
    if (url.pathname === '/_rollback') { [state.live, state.previous] = [state.previous, state.live]; return send(200, info()); }
    send(404, { error: 'nope' });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const SITES = `http://127.0.0.1:${server.address().port}`;

function mod8(args, configDir = sandbox) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, MOD8_CONFIG_DIR: configDir, MOD8_SITES_URL: SITES }, cwd: sandbox });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
const changes = () => calls.filter((c) => c.method === 'POST').length;

let r = await mod8(['site', '--slug', 'lajoya'], empty);
check(r.code === 2 && /not logged in/.test(r.err) && calls.length === 0, 'site: not logged in → told to log in, no call', r.err);
r = await mod8(['promote', '--slug', 'lajoya', '--confirm'], empty);
check(r.code === 2 && /not logged in/.test(r.err) && calls.length === 0, 'promote: not logged in → nothing sent', r.err);

r = await mod8(['site', '--slug', 'lajoya']);
check(r.code === 0 && r.out.includes('https://lajoya.apps.mod8.ai') && r.out.includes('no domain set') && r.out.includes('production is not live yet'), 'site: shows demo link, no domain, not live', r.out + r.err);
r = await mod8(['site', '--slug', 'lajoya', '--json']);
check(r.code === 0 && JSON.parse(r.out).demo.url === 'https://lajoya.apps.mod8.ai', 'site --json: a builder can read the demo link', r.out);
r = await mod8(['site', '--slug', 'nosuch']);
check(r.code === 1 && /no site "nosuch"/.test(r.err), 'site: unknown slug → the server reason is shown', r.err);

r = await mod8(['promote', '--slug', 'lajoya', '--confirm']);
check(r.code === 2 && /no production domain yet/.test(r.err) && changes() === 0, 'promote: no domain yet → refused, production untouched', r.err);
r = await mod8(['promote', '--slug', 'lajoya', '--domain', 'lajoya.com']);
check(r.code === 0 && r.out.includes('dry run') && r.out.includes('to lajoya.com') && r.out.includes('production not changed') && changes() === 0, 'promote without --confirm: plan only, production untouched', r.out + r.err);
r = await mod8(['promote', '--slug', 'lajoya', '--rollback', '--confirm']);
check(r.code === 2 && /no earlier production version/.test(r.err) && changes() === 0, 'rollback with nothing before → refused', r.err);

r = await mod8(['promote', '--slug', 'lajoya', '--domain', 'lajoya.com', '--confirm']);
check(r.code === 0 && r.out.includes('✓ Live: https://lajoya.com') && state.live === 'r2000' && changes() === 1, 'promote --confirm: goes live once on the given domain', r.out + r.err);
check(calls.at(-1).path === '/_promote' && calls.at(-1).body.domain === 'lajoya.com', 'promote sends slug + domain, no files');
r = await mod8(['site', '--slug', 'lajoya']);
check(r.out.includes('production is the same as the demo'), 'site after go-live: same as demo', r.out);

state.demoUpdatedAt = 5000; // a new publish to the demo
r = await mod8(['site', '--slug', 'lajoya']);
check(r.out.includes('demo has changes that are NOT live yet') && state.live === 'r2000', 'publish to demo: production stays, site says demo is ahead', r.out);
r = await mod8(['promote', '--slug', 'lajoya', '--confirm']);
check(r.code === 0 && state.live === 'r5000' && r.out.includes('--rollback'), 'second go-live needs no domain and tells how to undo', r.out + r.err);
check(calls.at(-1).body.domain === undefined, 'second go-live does not resend a domain');

const before = changes();
r = await mod8(['promote', '--slug', 'lajoya', '--rollback']);
check(r.code === 0 && r.out.includes('dry run') && changes() === before && state.live === 'r5000', 'rollback without --confirm: plan only', r.out + r.err);
r = await mod8(['promote', '--slug', 'lajoya', '--rollback', '--confirm']);
check(r.code === 0 && state.live === 'r2000' && r.out.includes('back on the version before'), 'rollback --confirm: the version before is live again', r.out + r.err);

state.published = false;
r = await mod8(['promote', '--slug', 'lajoya', '--confirm']);
check(r.code === 2 && /nothing is on the demo link yet/.test(r.err), 'promote with an empty demo → refused', r.err);
r = await mod8(['promote', '--slug', 'WWW', '--confirm']);
check(r.code === 2, 'promote with a reserved slug → refused before any call', r.err);

server.close();
console.log(`\n  promote: ${pass} pass · ${fail} fail`);
process.exit(fail ? 1 : 0);
