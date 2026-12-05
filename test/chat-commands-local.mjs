// Throwaway: exercise my /mode + /help handlers by driving real keystrokes
// through the App (ink-testing-library), same as chat-smoke.mjs.
import { render } from 'ink-testing-library';
import React from 'react';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const sandbox = await fs.mkdtemp(join(tmpdir(), 'mod8-cmd-'));
process.env.MOD8_CONFIG_DIR = sandbox;

const { App } = await import('../dist/commands/chat.js');
const { createSession } = await import('../dist/storage/sessions.js');
const session = await createSession();

let failures = 0;
const check = (hay, needle, label) => {
  const ok = hay.includes(needle);
  console.log(`  ${ok ? '✓' : '✗'} ${label}`);
  if (!ok) { console.error(`     wanted: ${JSON.stringify(needle)}\n     frame:\n${hay}`); failures++; }
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const { lastFrame, stdin, unmount } = render(React.createElement(App, { session }));
await sleep(120);

const typeAndEnter = async (text) => {
  stdin.write(text);
  await sleep(150);
  stdin.write('\r');
  await sleep(400);
};

// 1. /mode
console.log('=== /mode ===');
await typeAndEnter('/mode');
let frame = lastFrame();
check(frame, 'mod8 run state:', '/mode prints header');
check(frame, 'HOST mode', '/mode names host state (initial)');
check(frame, 'read-only', '/mode explains host = read-only');
check(frame, 'no "auto/manual/other"', '/mode says there are only two voices');
check(frame, '/status · full commands: /help', '/mode points at /status + /help');

// 2. /help
console.log('=== /help ===');
await typeAndEnter('/help');
frame = lastFrame();
check(frame, 'mod8 commands:', '/help header');
check(frame, 'workflow', '/help grouped: workflow');
check(frame, 'providers & routing', '/help grouped: providers & routing');
check(frame, 'company brain (your products)', '/help grouped: company brain');
check(frame, 'troubleshooting & diagnostics', '/help grouped: troubleshooting');
check(frame, '/mode', '/help lists /mode');

// 3. Footer still shows armed state after transcript grew (no crash)
console.log('=== footer ===');
check(lastFrame(), 'host · mod8 planning · read-only', 'footer labels host state');

unmount();
await fs.rm(sandbox, { recursive: true, force: true });
console.log('');
console.log(failures === 0 ? 'ALL ASSERTIONS PASS' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
