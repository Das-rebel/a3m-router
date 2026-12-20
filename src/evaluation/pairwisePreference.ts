/**
 * Pairwise preference records.
 *
 * Pairwise evidence is SUPPLEMENTARY, not ground truth, and one evaluation is
 * never counted as both an absolute score and a pairwise win: `taskOutcome`
 * lives in the learning ledger, preferences live here.
 */

export interface PairwiseOutcome {
  taskContextId: string;
  candidateA: string;
  candidateB: string;
  preference: 'A' | 'B' | 'tie' | 'unknown';
  evaluatorId: string;
  evaluatorVersion: string;
  confidence: number;
}

export interface PairwiseAggregate {
  candidate: string;
  wins: number;
  losses: number;
  ties: number;
  /** Confidence-weighted comparisons. */
  effective: number;
  /** Smoothed win rate, null with no informative comparisons. */
  winRate: number | null;
}

export function validatePairwise(o: PairwiseOutcome): string[] {
  const errors: string[] = [];
  if (!o.taskContextId) errors.push('missing taskContextId');
  if (!o.candidateA || !o.candidateB) errors.push('missing candidate');
  if (o.candidateA === o.candidateB) errors.push('candidateA equals candidateB');
  if (!(o.confidence >= 0 && o.confidence <= 1)) errors.push('confidence outside [0,1]');
  if (!o.evaluatorId || !o.evaluatorVersion) errors.push('missing evaluator identity');
  return errors;
}

function keyOf(o: PairwiseOutcome): string {
  return `${o.taskContextId}|${o.candidateA}|${o.candidateB}|${o.evaluatorId}@${o.evaluatorVersion}`;
}

export class PairwiseLedger {
  private records = new Map<string, PairwiseOutcome>();

  /** Idempotent by (context, pair, evaluator). Returns false on duplicate. */
  record(o: PairwiseOutcome): boolean {
    if (validatePairwise(o).length > 0) throw new Error(`invalid pairwise outcome: ${validatePairwise(o).join(', ')}`);
    if (o.preference === 'unknown') return false; // not evidence
    const k = keyOf(o);
    if (this.records.has(k)) return false;
    this.records.set(k, { ...o, confidence: Math.min(1, Math.max(0, o.confidence)) });
    return true;
  }

  all(): PairwiseOutcome[] {
    return [...this.records.values()];
  }

  aggregate(): Map<string, PairwiseAggregate> {
    const out = new Map<string, PairwiseAggregate>();
    const get = (id: string): PairwiseAggregate => {
      let a = out.get(id);
      if (!a) {
        a = { candidate: id, wins: 0, losses: 0, ties: 0, effective: 0, winRate: null };
        out.set(id, a);
      }
      return a;
    };
    for (const o of this.records.values()) {
      const a = get(o.candidateA);
      const b = get(o.candidateB);
      const w = o.confidence;
      if (o.preference === 'A') {
        a.wins++;
        b.losses++;
        a.effective += w;
        b.effective += w;
      } else if (o.preference === 'B') {
        b.wins++;
        a.losses++;
        a.effective += w;
        b.effective += w;
      } else {
        a.ties++;
        b.ties++;
        a.effective += w * 0.5;
        b.effective += w * 0.5;
      }
    }
    for (const a of out.values()) {
      const n = a.wins + a.losses + a.ties;
      // Laplace-smoothed win rate; ties count half.
      a.winRate = n === 0 ? null : (a.wins + 0.5 * a.ties + 1) / (n + 2);
    }
    return out;
  }
}
