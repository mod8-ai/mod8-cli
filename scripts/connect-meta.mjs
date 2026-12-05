#!/usr/bin/env node
// One-time Meta (Facebook Pages + Instagram) OAuth for mod8's own brand pages.
// Usage: META_APP_SECRET=... node scripts/connect-meta.mjs   → opens http://localhost:8765/
// Saves per-Page tokens to ~/.config/mod8/meta-pages.json, then run:
//   mod8 connect add-adapter <slug> meta   (paste Page token + Page id)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';

const APP_ID = process.env.META_APP_ID || '1596201198788731';
const APP_SECRET = process.env.META_APP_SECRET;
// Token-paste mode.  "mod8 Social" is a Facebook Login FOR BUSINESS app, and
// that flavour rejects the plain scope= OAuth dialog below with "This page
// isn't available" — it wants a config_id from a saved login configuration.
// Rather than make the user build one, let them mint a user token in the
// Graph API Explorer (where they are already logged in) and paste it here:
//   META_USER_TOKEN=EAA... META_APP_SECRET=... node scripts/connect-meta.mjs
// The exchange to a long-lived token still needs the secret; without it we
// keep the short-lived token and say so, because a Page token derived from a
// short-lived user token expires in about an hour.
const USER_TOKEN = process.env.META_USER_TOKEN;
// "mod8 Social" is a Facebook Login FOR BUSINESS app.  That app type rejects
// the classic scope= dialog with "This page isn't available" — it takes its
// permissions from a saved Login Configuration instead, addressed by id.
// Create one at: App -> Facebook Login for Business -> Configurations, then
//   META_CONFIG_ID=<id> META_APP_SECRET=<secret> node scripts/connect-meta.mjs
const CONFIG_ID = process.env.META_CONFIG_ID;
if (!USER_TOKEN && !APP_SECRET) {
  console.error('Set META_APP_SECRET (Meta app "mod8 Social" → Settings → Basic),');
  console.error('or META_USER_TOKEN=<token from the Graph API Explorer> to skip the OAuth dialog.');
  process.exit(1);
}
const PORT = 8765;
const REDIRECT = `http://localhost:${PORT}/callback`;
const SCOPES = ['pages_show_list','pages_read_engagement','pages_manage_posts','pages_manage_engagement','instagram_basic','instagram_content_publish','business_management'].join(',');
const OUT = path.join(os.homedir(), '.config', 'mod8', 'meta-pages.json');
const G = 'https://graph.facebook.com/v21.0';

async function gj(url) { const r = await fetch(url); const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j; }

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  if (u.pathname === '/') {
    // Business-login apps take permissions from config_id and REJECT scope=;
    // classic apps take scope= and know nothing about configurations.
    const auth = CONFIG_ID
      ? `https://www.facebook.com/v21.0/dialog/oauth?client_id=${APP_ID}&redirect_uri=${encodeURIComponent(REDIRECT)}&config_id=${CONFIG_ID}&response_type=code`
      : `https://www.facebook.com/v21.0/dialog/oauth?client_id=${APP_ID}&redirect_uri=${encodeURIComponent(REDIRECT)}&scope=${SCOPES}&response_type=code`;
    res.writeHead(302, { Location: auth }); return res.end();
  }
  if (u.pathname === '/callback') {
    try {
      const code = u.searchParams.get('code');
      if (!code) throw new Error(`no code: ${u.search}`);
      const short = await gj(`${G}/oauth/access_token?client_id=${APP_ID}&client_secret=${APP_SECRET}&redirect_uri=${encodeURIComponent(REDIRECT)}&code=${code}`);
      const long = await gj(`${G}/oauth/access_token?grant_type=fb_exchange_token&client_id=${APP_ID}&client_secret=${APP_SECRET}&fb_exchange_token=${short.access_token}`);
      const acc = await gj(`${G}/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=${long.access_token}`);
      const pages = (acc.data || []).map(p => ({ pageId: p.id, pageName: p.name, accessToken: p.access_token, igUserId: p.instagram_business_account?.id ?? null }));
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT, JSON.stringify({ userToken: long.access_token, savedAt: new Date().toISOString(), pages }, null, 2), { mode: 0o600 });
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<h2>mod8 Social connected ✅</h2><p>Saved ${pages.length} page(s) to ${OUT}:</p><ul>${pages.map(p => `<li>${p.pageName} (${p.pageId})${p.igUserId ? ' + Instagram' : ''}</li>`).join('')}</ul><p>You can close this tab.</p>`);
      console.log(`\nSaved ${pages.length} page(s) → ${OUT}`);
      for (const p of pages) console.log(`  • ${p.pageName}  page=${p.pageId}${p.igUserId ? `  ig=${p.igUserId}` : ''}`);
      setTimeout(() => process.exit(0), 500);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end(`Error: ${e.message}`); console.error(e.message);
    }
  }
});
async function fromUserToken(token) {
  let userToken = token;
  if (APP_SECRET) {
    try {
      const long = await gj(`${G}/oauth/access_token?grant_type=fb_exchange_token&client_id=${APP_ID}&client_secret=${APP_SECRET}&fb_exchange_token=${token}`);
      userToken = long.access_token;
      console.log('Exchanged for a long-lived user token (~60 days).');
    } catch (e) {
      console.error(`Long-lived exchange failed, keeping the pasted token: ${e.message}`);
    }
  } else {
    console.log('No META_APP_SECRET — keeping the SHORT-LIVED token (expires in ~1h).');
  }
  const acc = await gj(`${G}/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=${userToken}`);
  const pages = (acc.data || []).map(p => ({ pageId: p.id, pageName: p.name, accessToken: p.access_token, igUserId: p.instagram_business_account?.id ?? null }));
  if (pages.length === 0) {
    console.error('No Pages came back. The token needs pages_show_list, and you must be an admin of the Page.');
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ userToken, savedAt: new Date().toISOString(), pages }, null, 2), { mode: 0o600 });
  console.log(`\nSaved ${pages.length} page(s) → ${OUT}`);
  for (const p of pages) console.log(`  • ${p.pageName}  page=${p.pageId}${p.igUserId ? `  ig=${p.igUserId}` : '  (no Instagram linked)'}`);
}

if (USER_TOKEN) {
  fromUserToken(USER_TOKEN).catch((e) => { console.error(`Failed: ${e.message}`); process.exit(1); });
} else {
server.listen(PORT, () => {
  console.log(
    CONFIG_ID
      ? `Business login, config_id=${CONFIG_ID}. Open http://localhost:${PORT}/ and approve…`
      : `Open http://localhost:${PORT}/ and approve the Facebook dialog… (if it says "page isn't available", this app needs META_CONFIG_ID)`
  );
  exec(`open http://localhost:${PORT}/`);
});
}
