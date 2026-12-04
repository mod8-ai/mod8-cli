/**
 * `mod8 dev:ledger <action> [args]` — drives the turn ledger for the
 * behaviour specs (specs/behavior/ledger.yaml) through the same module
 * the chat REPL uses.
 *
 * Actions:
 *   path                         → print the ledger file path.
 *   classify <prompt...>         → print {"jobKind": ...} for a prompt.
 *   turn <jobKind> <topic> <provider> [outcome] [overrideOf]
 *                                → append a turn row (source dev).
 *   recommend <topic> <provider> → append a recommend row.
 *   override <topic> <from> <to> → append an override row.
 *   check <jobKind> <member> <1|0> [costUsd] [durationMs]
 *                                → append a checked-job row (router evidence).
 *   recent [n]                   → print the newest n rows as JSON lines.
 *   summary                      → print per-job-kind totals as JSON.
 *   why                          → print what /why shows (rows only).
 */

import {
  appendRow,
  classifyJobKind,
  digest,
  formatRow,
  JOB_KINDS,
  ledgerPath,
  readAll,
  readRecent,
  summarizeByJobKind,
  type JobKind,
  type TurnOutcome,
} from '../storage/turnLedger.js';

function fail(msg: string): void {
  process.stderr.write(msg + '\n');
  process.exitCode = 2;
}

export async function devLedger(action: string, args: string[]): Promise<void> {
  const out = (v: unknown) => process.stdout.write(JSON.stringify(v) + '\n');
  if (action === 'path') {
    process.stdout.write(ledgerPath() + '\n');
    return;
  }
  if (action === 'classify') {
    out({ jobKind: classifyJobKind(args.join(' ')) });
    return;
  }
  if (action === 'turn') {
    const [jobKind, topic, provider, outcome = 'ok', overrideOf] = args;
    if (!jobKind || !topic || !provider) return fail('usage: dev:ledger turn <jobKind> <topic> <provider> [outcome] [overrideOf]');
    if (!JOB_KINDS.includes(jobKind as JobKind)) return fail(`unknown job kind: ${jobKind}`);
    await appendRow({
      kind: 'turn',
      ts: Date.now(),
      jobKind: jobKind as JobKind,
      topic,
      provider,
      model: 'dev',
      durationMs: 0,
      outcome: outcome as TurnOutcome,
      promptDigest: digest(''),
      recommended: overrideOf,
      overrideOf,
      source: 'dev',
    });
    out((await readRecent(1))[0]);
    return;
  }
  if (action === 'recommend') {
    const [topic, provider] = args;
    if (!topic || !provider) return fail('usage: dev:ledger recommend <topic> <provider>');
    await appendRow({
      kind: 'recommend',
      ts: Date.now(),
      jobKind: 'other',
      topic,
      recommended: provider,
      candidates: [provider],
      reason: 'dev',
      personalized: false,
      promptDigest: digest(''),
    });
    out((await readRecent(1))[0]);
    return;
  }
  if (action === 'override') {
    const [topic, from, to] = args;
    if (!topic || !from || !to) return fail('usage: dev:ledger override <topic> <from> <to>');
    await appendRow({ kind: 'override', ts: Date.now(), topic, provider: to, overrideOf: from });
    out((await readRecent(1))[0]);
    return;
  }
  if (action === 'check') {
    const [jobKind, member, passed, cost = '0', ms = '1000'] = args;
    if (!jobKind || !member || (passed !== '1' && passed !== '0')) return fail('usage: dev:ledger check <jobKind> <member> <1|0> [costUsd] [durationMs]');
    if (!JOB_KINDS.includes(jobKind as JobKind)) return fail(`unknown job kind: ${jobKind}`);
    await appendRow({ kind: 'check', ts: Date.now(), jobKind: jobKind as JobKind, member, passed: passed === '1', costUsd: Number(cost), durationMs: Number(ms), taskId: 'dev', source: 'dev' });
    out((await readRecent(1))[0]);
    return;
  }
  if (action === 'recent') {
    const n = args[0] ? Number.parseInt(args[0], 10) : 10;
    for (const r of await readRecent(n)) out(r);
    return;
  }
  if (action === 'summary') {
    out(summarizeByJobKind(await readAll()).filter((s) => s.turns > 0));
    return;
  }
  if (action === 'why') {
    const rows = await readRecent(10);
    if (rows.length === 0) {
      process.stdout.write('ledger empty\n');
      return;
    }
    process.stdout.write(rows.map((r) => formatRow(r)).join('\n') + '\n');
    return;
  }
  fail(`unknown action: ${action}`);
}
