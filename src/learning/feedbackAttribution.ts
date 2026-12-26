/**
 * Feedback attribution: map a user signal onto exactly ONE attempt.
 *
 * Rules:
 * - a signal is attributed at most once (idempotent by feedbackId);
 * - an attempt id wins over the request id; otherwise the most recent attempt
 *   for that request is used;
 * - transport failures cannot be turned into task-quality evidence;
 * - a neutral signal ("none") is not evidence;
 * - one evaluation is never counted as both absolute and pairwise evidence.
 */

import { candidateIdentity } from '../identity/candidateIdentity';

export type FeedbackKind = 'positive' | 'negative' | 'correction' | 'none';

export interface FeedbackSignal {
  feedbackId: string;
  requestId: string;
  attemptId?: string;
  kind: FeedbackKind;
  /** Evaluator certainty in [0,1]. */
  confidence?: number;
  timestampMs?: number;
}

export interface AttemptRef {
  attemptId: string;
  requestId: string;
  candidateId: string;
  provider: string;
  model: string;
  modelVersion: string;
  niche: Record<string, number>;
  transportOutcome?: 'success' | 'provider_error' | 'timeout' | 'rate_limited' | 'cancelled' | 'unknown';
  timestampMs: number;
}

export interface Attribution {
  feedbackId: string;
  attemptId: string;
  candidateKey: string;
  taskOutcome: 'success' | 'partial' | 'failure' | 'unverified';
  /** Reliability weight for a posterior update, in (0,1]. */
  weight: number;
  reason: string;
}

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 1);

export class FeedbackAttributor {
  private attempts: AttemptRef[];
  private seen = new Set<string>();

  constructor(attempts: AttemptRef[]) {
    this.attempts = [...attempts];
  }

  addAttempt(a: AttemptRef): void {
    this.attempts.push(a);
  }

  attribute(signal: FeedbackSignal): Attribution | null {
    if (this.seen.has(signal.feedbackId)) return null;
    if (signal.kind === 'none') return null;

    const pool = this.attempts.filter((a) => a.requestId === signal.requestId);
    let target: AttemptRef | undefined;
    if (signal.attemptId) target = pool.find((a) => a.attemptId === signal.attemptId);
    else target = [...pool].sort((a, b) => b.timestampMs - a.timestampMs)[0];
    if (!target) return null;

    // Transport failure is an availability event, not task evidence.
    if (target.transportOutcome && target.transportOutcome !== 'success') {
      this.seen.add(signal.feedbackId);
      return {
        feedbackId: signal.feedbackId,
        attemptId: target.attemptId,
        candidateKey: candidateIdentity(target.provider, target.model, target.modelVersion),
        taskOutcome: 'unverified',
        weight: 0,
        reason: `transport_${target.transportOutcome}_is_not_task_quality`,
      };
    }

    const taskOutcome = signal.kind === 'positive' ? 'success' : signal.kind === 'negative' ? 'failure' : 'partial';
    this.seen.add(signal.feedbackId);
    return {
      feedbackId: signal.feedbackId,
      attemptId: target.attemptId,
      candidateKey: candidateIdentity(target.provider, target.model, target.modelVersion),
      taskOutcome,
      weight: clamp01(signal.confidence ?? 1),
      reason: 'user_feedback_mapped_to_attempt',
    };
  }

  /** Number of signals actually attributed. */
  get attributedCount(): number {
    return this.seen.size;
  }
}
