/**
 * The learned router: pick a team member for a job on EVIDENCE, say why in
 * one line, and name the fallback.
 *
 *   1. A pin from the developer wins.
 *   2. Score each member by the cautious (lower-bound) pass rate of its
 *      checked runs for this job kind: Beta(1+passed, 1+failed), 5th
 *      percentile by normal approximation.  A member needs MIN_RUNS runs.
 *   3. Members under the quality bar are out.  Among the rest, the cheaper
 *      one wins, then the faster one.
 *   4. Too little evidence for anyone, or nobody above the bar: the
 *      developer's default member.  The router never gambles on real work.
 *
 * The reason line carries numbers that `verifyReason` recomputes from the
 * same rows, so an explanation that does not match the evidence is caught.
 */

export const MIN_RUNS = 5;

export interface Evidence {
  member: string;
  jobKind: string;
  passed: boolean;
  costUsd: number;
  durationMs: number;
}

export interface MemberStats {
  member: string;
  runs: number;
  passed: number;
  lowerBound: number;
  meanCost: number;
  meanMs: number;
}

export function lowerBound(passed: number, runs: number): number {
  const a = 1 + passed;
  const b = 1 + (runs - passed);
  const mean = a / (a + b);
  const variance = (a * b) / ((a + b) ** 2 * (a + b + 1));
  return Math.max(0, mean - 1.645 * Math.sqrt(variance));
}

export function statsFor(rows: Evidence[], jobKind: string): Map<string, MemberStats> {
  const out = new Map<string, MemberStats>();
  for (const r of rows) {
    if (r.jobKind !== jobKind) continue;
    const s = out.get(r.member) ?? { member: r.member, runs: 0, passed: 0, lowerBound: 0, meanCost: 0, meanMs: 0 };
    s.meanCost = (s.meanCost * s.runs + r.costUsd) / (s.runs + 1);
    s.meanMs = (s.meanMs * s.runs + r.durationMs) / (s.runs + 1);
    s.runs++;
    if (r.passed) s.passed++;
    out.set(r.member, s);
  }
  for (const s of out.values()) s.lowerBound = lowerBound(s.passed, s.runs);
  return out;
}

export interface Decision {
  jobKind: string;
  member: string;
  fallback: string | null;
  reason: string;
  basis: 'pin' | 'evidence' | 'default-no-evidence' | 'default-below-bar' | 'default-best';
}

export interface RouteInput {
  jobKind: string;
  members: string[]; // who may take it (external with keys + validated specialists)
  rows: Evidence[];
  defaultMember: string;
  qualityBar: number;
  pins?: Record<string, string>;
}

const short = (m: string) => m;

function ratio(a: number, b: number): string {
  if (a <= 0 && b > 0) return 'free';
  if (b <= 0 || a <= 0) return '';
  const r = b / a;
  if (r >= 1.5) return `${r >= 10 ? Math.round(r) : r.toFixed(1)}× cheaper`;
  return '';
}

export function route(input: RouteInput): Decision {
  const { jobKind, members, rows, defaultMember, qualityBar, pins } = input;
  const pin = pins?.[jobKind];
  if (pin) {
    return { jobKind, member: pin, fallback: pin === defaultMember ? null : defaultMember, reason: `${jobKind} → ${short(pin)} · pinned by you`, basis: 'pin' };
  }
  const stats = statsFor(rows, jobKind);
  const allowed = members.filter((m) => stats.has(m));
  const withRuns = allowed.map((m) => stats.get(m)!).filter((s) => s.runs >= MIN_RUNS);
  const dflt = stats.get(defaultMember);
  const dfltPart = dflt ? `${short(defaultMember)} ${dflt.passed} of ${dflt.runs}` : `${short(defaultMember)} no runs`;
  if (withRuns.length === 0) {
    return { jobKind, member: defaultMember, fallback: null, reason: `${jobKind} → ${short(defaultMember)} · not enough runs yet (need ${MIN_RUNS} per member) · your default`, basis: 'default-no-evidence' };
  }
  const above = withRuns.filter((s) => s.lowerBound >= qualityBar);
  if (above.length === 0) {
    const best = [...withRuns].sort((a, b) => b.lowerBound - a.lowerBound)[0]!;
    return {
      jobKind,
      member: defaultMember,
      fallback: null,
      reason: `${jobKind} → ${short(defaultMember)} · no member above the bar here (best ${short(best.member)} ${best.passed} of ${best.runs}) · your default`,
      basis: 'default-below-bar',
    };
  }
  above.sort((a, b) => a.meanCost - b.meanCost || a.meanMs - b.meanMs || b.lowerBound - a.lowerBound);
  const pick = above[0]!;
  if (pick.member === defaultMember) {
    return { jobKind, member: defaultMember, fallback: null, reason: `${jobKind} → ${short(defaultMember)} · ${pick.passed} of ${pick.runs} passed here · cheapest above the bar`, basis: 'default-best' };
  }
  const parts = [`${jobKind} → ${short(pick.member)}`, `${pick.passed} of ${pick.runs} passed here`, dfltPart];
  const cheaper = dflt ? ratio(pick.meanCost, dflt.meanCost) : '';
  if (cheaper) parts.push(cheaper);
  parts.push(`fallback ${short(defaultMember)}`);
  return { jobKind, member: pick.member, fallback: defaultMember, reason: parts.join(' · '), basis: 'evidence' };
}

/** Does a reason line say only what the rows say?  Every "<member> X of Y"
 *  claim must match the rows exactly; a "N× cheaper" claim must be within
 *  rounding of the real cost ratio. */
export function verifyReason(reason: string, rows: Evidence[], jobKind: string): { honest: boolean; why: string } {
  const stats = statsFor(rows, jobKind);
  const segs = reason.split(' · ');
  const head = /→ (\S+)/.exec(segs[0] ?? '')?.[1];
  for (const seg of segs) {
    const m = /^(?:(\S+) )?(?:best (\S+) )?(\d+) of (\d+)/.exec(seg.replace(/^no member above the bar here \(/, ''));
    if (!m) continue;
    const member = m[2] ?? m[1] ?? head;
    if (!member) continue;
    const s = stats.get(member);
    const [p, n] = [Number(m[3]), Number(m[4])];
    if (!s || s.passed !== p || s.runs !== n) return { honest: false, why: `"${seg}" but rows say ${s ? `${s.passed} of ${s.runs}` : 'no runs'} for ${member}` };
  }
  const cm = /(\d+(?:\.\d)?)× cheaper/.exec(reason);
  if (cm && head) {
    const def = segs.map((s) => /^(\S+) \d+ of \d+$/.exec(s)?.[1]).find(Boolean);
    const a = stats.get(head);
    const b = def ? stats.get(def) : undefined;
    if (!a || !b || a.meanCost <= 0) return { honest: false, why: 'cost claim without cost rows' };
    const real = b.meanCost / a.meanCost;
    const claimed = Number(cm[1]);
    if (Math.abs(real - claimed) > Math.max(0.15, claimed * 0.1)) return { honest: false, why: `claims ${claimed}× cheaper, rows say ${real.toFixed(1)}×` };
  }
  return { honest: true, why: 'matches the rows' };
}
