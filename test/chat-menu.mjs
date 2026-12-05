// Programmatic test of the slash-command completion menu. No API key.
// Renders the App and drives keystrokes via stdin to check the menu opens,
// filters, and that Tab completes.
import { render } from 'ink-testing-library';
import React from 'react';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const sandbox = await fs.mkdtemp(join(tmpdir(), 'mod8-menu-'));
process.env.MOD8_CONFIG_DIR = sandbox;

const { App } = await import('../dist/commands/chat.js');
const { createSession } = await import('../dist/storage/sessions.js');
const session = await createSession();

let failures = 0;
const ok = (label) => console.log(`  ✓ ${label}`);
const bad = (label, frame) => {
  console.error(`  ✗ ${label}`);
  console.error(`    frame:\n${frame}`);
  failures++;
};

const key = (k, extra = {}) => {
  // ink-testing-library expects key names like 'tab', arrow names.
  return { key: k, ...extra };
};

console.log('mod8 chat — slash menu test\n');

const { lastFrame, stdin, unmount } = render(React.createElement(App, { session }));
await new Promise((r) => setTimeout(r, 100));

// Type "/he" character by character.
for (const ch of '/he') {
  stdin.write(ch);
  await new Promise((r) => setTimeout(r, 40));
}
await new Promise((r) => setTimeout(r, 100));
let frame = lastFrame();
console.log('Frame after typing /he:');
console.log(frame);
console.log('');
if (frame.includes('/help')) {
  ok('menu shows /help match');
} else {
  bad('menu should filter to /help', frame);
}

// Tab should complete to the full /help command and close the menu.
stdin.write('\t');
await new Promise((r) => setTimeout(r, 100));
frame = lastFrame();
console.log('Frame after Tab:');
console.log(frame);
console.log('');
if (frame.includes('│ ›  /help  │') || /›\s*\/help\s*/.test(frame)) {
  ok('Tab completed /he to /help in the input');
} else {
  bad('Tab should complete command into input', frame);
}

unmount();
await fs.rm(sandbox, { recursive: true, force: true });

console.log('');
if (failures === 0) {
  console.log('ALL ASSERTIONS PASS');
  process.exit(0);
} else {
  console.error(`${failures} assertion(s) failed`);
  process.exit(1);
}
