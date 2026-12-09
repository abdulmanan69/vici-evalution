/**
 * Transfer → closer-call matching. Pure functions, unit-tested.
 *
 * No single VICIdial identifier is globally unique across dialers, so matches
 * are scored from several signals. Low-confidence or ambiguous results are
 * flagged for human review instead of silently linked.
 */

export interface XferSide {
  dialerServerId: string;
  viciLeadId: number | null;
  phoneNumber: string | null;
  /** when the fronter left the call (end of the fronter leg) */
  xferTime: Date;
  /**
   * When the fronter leg started. A closer leg that begins while the fronter
   * is still on the line is a warm (3-way) handoff, however long the fronter
   * stayed on to introduce the customer.
   */
  fronterStart?: Date | null;
}

export interface CloserCandidate {
  callId: string;
  dialerServerId: string;
  viciLeadId: number | null;
  phoneNumber: string | null;
  callDate: Date;
  /** closer leg length; null while the call is still live */
  lengthSec?: number | null;
}

export interface MatchScore {
  callId: string;
  score: number;
  reasons: string[];
}

export interface MatchOptions {
  autoThreshold: number; // >= auto-match (default 70)
  flagThreshold: number; // >= flag for review, below = unmatched (default 40)
  /** max seconds the closer leg may start before the fronter's xfer timestamp */
  maxEarlySec: number;
  /** max seconds after xfer the closer leg may start */
  maxLateSec: number;
  /** points gap below which two top candidates are considered ambiguous */
  ambiguityGap: number;
  /**
   * A closer leg shorter than this never got a conversation going (dead air,
   * drop, abandoned ring). When it ties with a leg that did, the fronter
   * simply retried the handoff, and the connected leg is the real one.
   */
  minConnectedSec: number;
}

export const DEFAULT_MATCH_OPTIONS: MatchOptions = {
  autoThreshold: 70,
  flagThreshold: 40,
  maxEarlySec: 120,
  maxLateSec: 600,
  ambiguityGap: 10,
  minConnectedSec: 45,
};

/** Did this closer leg turn into a conversation? Unknown length (live call) counts as yes. */
export function isConnectedLeg(
  cand: Pick<CloserCandidate, 'lengthSec'>,
  opts: MatchOptions = DEFAULT_MATCH_OPTIONS,
): boolean {
  return cand.lengthSec == null || cand.lengthSec >= opts.minConnectedSec;
}

/** Last 10 digits — tolerates +1 / 1-prefix / formatting differences. */
export function normalizePhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return null;
  return digits.slice(-10);
}

export function scoreCandidate(
  xfer: XferSide,
  cand: CloserCandidate,
  opts: MatchOptions = DEFAULT_MATCH_OPTIONS,
): MatchScore {
  let score = 0;
  const reasons: string[] = [];
  const sameDialer = xfer.dialerServerId === cand.dialerServerId;

  // Lead id only means something within one dialer.
  if (sameDialer && xfer.viciLeadId != null && cand.viciLeadId != null) {
    if (xfer.viciLeadId === cand.viciLeadId) {
      score += 40;
      reasons.push('lead_id match (same dialer)');
    } else {
      score -= 20;
      reasons.push('lead_id mismatch on same dialer');
    }
  }

  const xp = normalizePhone(xfer.phoneNumber);
  const cp = normalizePhone(cand.phoneNumber);
  if (xp && cp) {
    if (xp === cp) {
      score += 40;
      reasons.push('phone number match');
    } else {
      score -= 30;
      reasons.push('phone number mismatch');
    }
  }

  const deltaSec = (cand.callDate.getTime() - xfer.xferTime.getTime()) / 1000;
  // Warm handoff: the closer leg began during the fronter's own call — the
  // fronter dialled the closer group and stayed on to introduce the customer.
  const duringFronter =
    xfer.fronterStart != null &&
    cand.callDate.getTime() >= xfer.fronterStart.getTime() &&
    cand.callDate.getTime() <= xfer.xferTime.getTime();
  if (!duringFronter && (deltaSec < -opts.maxEarlySec || deltaSec > opts.maxLateSec)) {
    reasons.push(`outside time window (${Math.round(deltaSec)}s)`);
    return { callId: cand.callId, score: 0, reasons };
  }
  const absDelta = Math.abs(deltaSec);
  if (duringFronter) {
    score += 30;
    reasons.push(`closer joined while the fronter was on the line (${Math.round(deltaSec)}s)`);
  } else if (absDelta <= 120) {
    score += 30;
    reasons.push(`closer started within 2 min (${Math.round(deltaSec)}s)`);
  } else if (absDelta <= 300) {
    score += 20;
    reasons.push(`closer started within 5 min (${Math.round(deltaSec)}s)`);
  } else {
    score += 10;
    reasons.push(`closer started within 10 min (${Math.round(deltaSec)}s)`);
  }

  if (!sameDialer) reasons.push('cross-dialer candidate');
  return { callId: cand.callId, score: Math.max(0, Math.min(100, score)), reasons };
}

export interface MatchDecision {
  outcome: 'matched' | 'flagged' | 'unmatched';
  best?: MatchScore;
  runnerUp?: MatchScore;
  notes: string;
}

export function decideMatch(
  xfer: XferSide,
  candidates: CloserCandidate[],
  opts: MatchOptions = DEFAULT_MATCH_OPTIONS,
): MatchDecision {
  if (candidates.length === 0) {
    return { outcome: 'unmatched', notes: 'no closer candidates in window' };
  }
  const scored = candidates
    .map((c) => scoreCandidate(xfer, c, opts))
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  const runnerUp = scored[1];

  if (best.score < opts.flagThreshold) {
    return { outcome: 'unmatched', best, notes: `best score ${best.score} below flag threshold` };
  }
  // Ambiguous: two distinct candidates too close together — a human decides.
  if (runnerUp && best.score - runnerUp.score < opts.ambiguityGap) {
    // ...unless all but one of them were handoff attempts that never connected
    // (dead air, drop, abandoned ring) and the fronter retried: the leg that
    // turned into a conversation is the transfer.
    const tied = scored.filter((s) => best.score - s.score < opts.ambiguityGap);
    const byId = new Map(candidates.map((c) => [c.callId, c]));
    const connected = tied.filter((s) => {
      const c = byId.get(s.callId);
      return c ? isConnectedLeg(c, opts) : true;
    });
    if (connected.length === 1 && connected.length < tied.length && connected[0].score >= opts.flagThreshold) {
      const pick = connected[0];
      const skipped = tied.length - 1;
      const notes = `${pick.reasons.join('; ')}; connected leg chosen over ${skipped} short handoff attempt${skipped === 1 ? '' : 's'}`;
      if (pick.score >= opts.autoThreshold) return { outcome: 'matched', best: pick, notes };
      return { outcome: 'flagged', best: pick, notes: `score ${pick.score} in review band; ${notes}` };
    }
    return {
      outcome: 'flagged',
      best,
      runnerUp,
      notes: `ambiguous: top candidates within ${opts.ambiguityGap} points (${best.score} vs ${runnerUp.score})`,
    };
  }
  if (best.score >= opts.autoThreshold) {
    return { outcome: 'matched', best, notes: best.reasons.join('; ') };
  }
  return {
    outcome: 'flagged',
    best,
    notes: `score ${best.score} in review band; ${best.reasons.join('; ')}`,
  };
}
