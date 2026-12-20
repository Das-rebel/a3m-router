import type { Candidate } from '../../src/decision/candidateEligibility';

/** Deterministic candidate used across decision tests. */
export const CANDIDATE: Candidate = {
  id: 'prov/model@1',
  provider: 'prov',
  model: 'model',
  modelVersion: '1',
  costPer1kInputUsd: 0.1,
  costPer1kOutputUsd: 0.2,
  maxContextTokens: 128_000,
  available: true,
  supportsTools: true,
  supportsStreaming: true,
};
