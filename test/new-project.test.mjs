// mod8 new <website | description>: parsing, the request it sends, and what it prints. No network.
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const sandbox = await fs.mkdtemp(join(tmpdir(), 'mod8-new-test-'));
process.env.MOD8_CONFIG_DIR = sandbox;
process.env.MOD8_API_BASE = 'https://fn.test';
globalThis.fetch = async () => { throw new Error('no network in tests'); };

const { parseNewProjectArgs, createProjectOnWeb, renderNewProject } = await import('../dist/commands/newProject.js');

let pass = 0, fail = 0;
const check = (cond, label, detail) => { if (cond) { pass++; console.log(`  ✓ ${label}`); } else { fail++; console.error(`  ✗ ${label} — ${detail ?? ''}`); } };

let p = parseNewProjectArgs(['koorarentals.com']);
check(p.url === 'koorarentals.com' && p.about === '', 'one address-like word is the website', JSON.stringify(p));
p = parseNewProjectArgs(['https://www.koorarentals.com/es']);
check(p.url === 'https://www.koorarentals.com/es', 'full https address is the website', JSON.stringify(p));
p = parseNewProjectArgs(['We', 'bake', 'bread', 'in', 'Granada.']);
check(p.url === '' && p.about === 'We bake bread in Granada.', 'words are the description', JSON.stringify(p));
p = parseNewProjectArgs(['koorarentals.com'], { about: 'Villas with pools', name: ' Koora ' });
check(p.url === 'koorarentals.com' && p.about === 'Villas with pools' && p.name === 'Koora', 'website plus --about and --name', JSON.stringify(p));

// not logged in → clear message, nothing sent
let sent = 0;
try { await createProjectOnWeb({ url: 'x.com', about: '', name: '' }, async () => { sent++; return new Response('{}'); }); check(false, 'refuses when logged out'); }
catch (e) { check(/mod8 login/.test(e.message) && sent === 0, 'refuses when logged out, sends nothing', e.message); }

await fs.writeFile(join(sandbox, 'auth.json'), JSON.stringify({ mod8Key: 'sk-mod8-test', email: 't@example.com', uid: 'u1' }));
let req;
const ok = async (url, init) => { req = { url, init }; return new Response(JSON.stringify({ id: 'koora', name: 'Koora', siteUrl: 'https://koorarentals.com', brief: { brief: {} }, briefError: null }), { status: 200 }); };
let r;
try { r = await createProjectOnWeb({ url: 'koorarentals.com', about: '', name: '' }, ok); } catch (e) { check(false, 'create works when logged in', e.message); }
if (r) {
  check(req.url === 'https://fn.test/projects', 'posts to the projects function', req.url);
  check(req.init.headers.Authorization === 'Bearer sk-mod8-test', 'sends the mod8 key', req.init.headers.Authorization);
  check(JSON.parse(req.init.body).action === 'create', 'action is create', req.init.body);
  const out = renderNewProject(r);
  check(/Project started/.test(out) && /mod8\.ai\/projects\/koora/.test(out), 'prints the project and its link', out);
}
try { await createProjectOnWeb({ url: 'localhost', about: '', name: '' }, async () => new Response(JSON.stringify({ error: 'That address is not a public website.' }), { status: 400 })); check(false, 'shows the server reason'); }
catch (e) { check(e.message === 'That address is not a public website.', 'shows the server reason in plain words', e.message); }

console.log(`\n${pass} pass · ${fail} fail`);
await fs.rm(sandbox, { recursive: true, force: true });
if (fail) process.exit(1);
