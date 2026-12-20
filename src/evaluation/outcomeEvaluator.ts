/**
 * Outcome evaluation: three INDEPENDENT dimensions.
 *
 * transport     - did the provider call work?
 * responseUsability - is there a usable payload?
 * task          - was the actual task solved?
 *
 * They are never collapsed. In particular, a missing task label is
 * "unverified", never "failure".
 */

export type TransportOutcome = 'success' | 'provider_error' | 'timeout' | 'rate_limited' | 'cancelled' | 'unknown';
export type ResponseUsability = 'usable' | 'empty' | 'malformed' | 'tool_call';
export type TaskOutcome = 'success' | 'partial' | 'failure' | 'unverified';

export interface Outcome {
  transport: TransportOutcome;
  responseUsability: ResponseUsability;
  task: TaskOutcome;
}

export interface EvaluatorRecord {
  evaluatorId: string;
  evaluatorVersion: string;
  rubric: string;
  evidence?: string;
  score?: number;
  /** [0,1] evaluator's own certainty. */
  confidence: number;
  /** [0,1] historical agreement with independent ground truth, when measured. */
  calibration?: number;
}

export function classifyTransport(httpStatus?: number, errorKind?: string): TransportOutcome {
  if (errorKind === 'abort' || errorKind === 'cancelled') return 'cancelled';
  if (errorKind === 'timeout') return 'timeout';
  if (httpStatus === 429) return 'rate_limited';
  if (httpStatus != null && httpStatus >= 500) return 'provider_error';
  if (httpStatus != null && httpStatus >= 200 && httpStatus < 300) return 'success';
  if (httpStatus != null && httpStatus >= 400) return 'provider_error';
  return errorKind ? 'provider_error' : 'unknown';
}

export function classifyUsability(text?: string, opts: { hasToolCalls?: boolean; malformed?: boolean } = {}): ResponseUsability {
  if (opts.hasToolCalls) return 'tool_call';
  if (opts.malformed) return 'malformed';
  if (!text || text.trim().length === 0) return 'empty';
  return 'usable';
}

/** Only a real verifier produces success/partial/failure; absence is unverified. */
export function taskOutcomeFromVerifier(v?: { verified: boolean; score?: number }): TaskOutcome {
  if (!v) return 'unverified';
  if (v.verified) return 'success';
  if (v.score != null && v.score > 0) return 'partial';
  return 'failure';
}

export function composeOutcome(
  transport: TransportOutcome,
  usability: ResponseUsability,
  task: TaskOutcome
): Outcome {
  // A transport failure cannot have solved the task; force the honest value.
  if (transport !== 'success') return { transport, responseUsability: usability, task: 'unverified' };
  return { transport, responseUsability: usability, task };
}
