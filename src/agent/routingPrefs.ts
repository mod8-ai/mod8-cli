/**
 * Per-user routing preferences — the personalization layer.
 *
 * Preferences are DERIVED from the turn ledger (src/storage/turnLedger.ts):
 * every successful work turn there is one (topic, provider) pick.  There
 * is no separate counter file any more, so the panel's "your usual pick"
 * can always be traced back to real turns with `/why` or `mod8 dev:ledger`.
 *
 *   {
 *     "frontend-ui":  { "anthropic": 18, "openai":  3 },
 *     "backend-api":  { "openai":    7,  "anthropic": 1 }
 *   }
 *
 * The old routing-prefs.json (in ~/.mod8, or $MOD8_CONFIG_DIR) is still
 * READ, never written, so counts from earlier versions are not lost.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { appendRow, classifyJobKind, digest, pickCounts, readAll } from '../storage/turnLedger.js';

export type ProviderId = string;
export type TopicKey = string;

/** Per-topic provider tallies.  Higher = stronger preference. */
export type RoutingPrefs = Record<TopicKey, Record<ProviderId, number>>;

function legacyPrefsPath(): string {
  return join(process.env['MOD8_CONFIG_DIR'] ?? join(homedir(), '.mod8'), 'routing-prefs.json');
}

async function loadLegacyPrefs(): Promise<RoutingPrefs> {
  try {
    const parsed = JSON.parse(await fs.readFile(legacyPrefsPath(), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: RoutingPrefs = {};
    for (const [topic, counts] of Object.entries(parsed as Record<string, unknown>)) {
      if (!counts || typeof counts !== 'object' || Array.isArray(counts)) continue;
      const sane: Record<string, number> = {};
      for (const [prov, n] of Object.entries(counts as Record<string, unknown>)) {
        if (typeof n === 'number' && Number.isFinite(n) && n >= 0) sane[prov] = n;
      }
      if (Object.keys(sane).length > 0) out[topic] = sane;
    }
    return out;
  } catch {
    return {};
  }
}

export async function loadPrefs(): Promise<RoutingPrefs> {
  const out = await loadLegacyPrefs();
  const fromLedger = pickCounts(await readAll());
  for (const [topic, counts] of Object.entries(fromLedger)) {
    const merged = (out[topic] ??= {});
    for (const [prov, n] of Object.entries(counts)) merged[prov] = (merged[prov] ?? 0) + n;
  }
  return out;
}

/** Record a (topic, provider) pick without a real turn — writes a ledger
 *  row with source 'dev'.  The chat REPL does NOT call this: its turn
 *  rows already count.  Used by `mod8 dev:routing-prefs record`. */
export async function recordPick(
  topic: TopicKey | null | undefined,
  provider: ProviderId
): Promise<void> {
  if (!topic || !provider) return;
  await appendRow({
    kind: 'turn',
    ts: Date.now(),
    jobKind: classifyJobKind(''),
    topic,
    provider,
    model: '',
    durationMs: 0,
    outcome: 'ok',
    promptDigest: digest(''),
    source: 'dev',
  });
}

/** Returns the provider the user picks most often for this topic, or
 *  null when there's no signal yet (less than `minPicks` total picks
 *  for this topic).  The minimum threshold prevents a single accidental
 *  override from flipping mod8's recommendation permanently. */
export function preferredProviderFor(
  prefs: RoutingPrefs,
  topic: TopicKey,
  minPicks = 2
): ProviderId | null {
  const counts = prefs[topic];
  if (!counts) return null;
  let best: ProviderId | null = null;
  let bestN = 0;
  let total = 0;
  for (const [prov, n] of Object.entries(counts)) {
    total += n;
    if (n > bestN) {
      bestN = n;
      best = prov;
    }
  }
  if (total < minPicks) return null;
  return best;
}

/** True when the user's pick disagrees with mod8's static recommendation
 *  — used to label the comparison panel as personalized vs default. */
export function isPersonalized(
  prefs: RoutingPrefs,
  topic: TopicKey,
  staticRecommended: ProviderId,
  minPicks = 2
): boolean {
  const preferred = preferredProviderFor(prefs, topic, minPicks);
  return preferred !== null && preferred !== staticRecommended;
}
