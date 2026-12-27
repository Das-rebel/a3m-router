/**
 * Bridge from the privacy-safe Pi replay corpus (scripts/pi_replay_corpus.mjs)
 * to the all-candidate model tournament (src/benchmark/modelTournament.ts).
 *
 * - Reconstructs full TaskSignature objects from the corpus's derived features.
- Derives a candidate fleet from the models observed in the corpus (all
 *   canonical `provider/model@unknown`), or uses an explicit candidate catalog
 *   (which may carry real model versions and pricing).
 * - Maps each task's historical model to its candidate id when possible.
- Passes only metadata that the corpus already contains: no prompt text, no
 *   command text, no shell output.
 *
 * The resulting bundle is ready for `planModelTournament` (no execution) or for
 * `runModelTournament` with an injected executor.
 */

import {
  planModelTournament,
  type TournamentCandidate,
  type TournamentPlan,
  type TournamentTask,
} from './modelTournament';
import type { TaskSignature } from '../learning/taskSignature';
import { candidateIdentity } from '../identity/candidateIdentity';

export const CORPUS_TOURNAMENT_SCHEMA_VERSION = 'corpus-tournament-bundle-v1';

export type CorpusGroup = 'reproducible' | 'partially_reproducible' | 'observational';

export interface ReplayCorpusRecord {
  schemaVersion: string;
  taskId: string;
  workflowId: string;
  group: CorpusGroup;
  project: string;
  repoRootBasename: string | null;
  repoCommit: string | null;
  taskSignature: {
    taskFingerprint: string;
    intent?: TaskSignature['intent'];
    language?: TaskSignature['language'];
    taskNiche: Record<string, number>;
    complexity: number;
    riskClass: TaskSignature['riskClass'];
    contextSizeTokens: number;
    outputContract: string;
    toolsRequired: string[];
    executionMode: TaskSignature['executionMode'];
  };
  assistantTurns: number;
  toolCalls: number;
  bashCommands: number;
  bashErrors: number;
  acceptanceKinds: string[];
  acceptanceCommands: number;
  lastAcceptanceErrored: boolean | null;
  stopReasons: Record<string, number>;
  models: Record<string, number>;
  timestamp: string;
}

export interface CorpusToTournamentOptions {
  /** Corpus groups to include (default: ['reproducible']). */
  groups?: CorpusGroup[];
  /** Explicit candidate catalog; when omitted, candidates are derived from corpus models. */
  candidates?: TournamentCandidate[];
  repeats?: number;
  maxTasks?: number;
  holdoutFraction?: number;
  splitSeed?: number;
}

export interface CorpusTournamentBundle {
  schemaVersion: typeof CORPUS_TOURNAMENT_SCHEMA_VERSION;
  source: 'pi_replay_corpus';
  groups: CorpusGroup[];
  tasks: TournamentTask[];
  candidates: TournamentCandidate[];
  plan: TournamentPlan;
  notes: string[];
}

function isoTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return "";
}

const PROVIDER_RE = /^[A-Za-z0-9_.:@-]{1,80}$/;
const MODEL_RE = /^[A-Za-z0-9_.:@/-]{1,120}$/;

export function parseCorpusModelKey(
  key: string
): { provider: string; model: string; candidateId: string } | null {
  if (typeof key !== 'string') return null;
  const slash = key.indexOf('/');
  if (slash <= 0 || slash === key.length - 1) return null;
  const provider = key.slice(0, slash);
  const model = key.slice(slash + 1);
  if (!PROVIDER_RE.test(provider) || !MODEL_RE.test(model)) return null;
  try {
    return { provider, model, candidateId: candidateIdentity(provider, model, 'unknown') };
  } catch {
    return null;
  }
}

function primaryModelKey(models: Record<string, number> | undefined): string | null {
  if (!models || typeof models !== 'object') return null;
  const entries = Object.entries(models)
    .filter(([k, n]) => typeof k === 'string' && typeof n === 'number' && n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.length > 0 ? entries[0][0] : null;
}

function deriveCandidates(records: ReplayCorpusRecord[]): TournamentCandidate[] {
  const seen = new Map<string, TournamentCandidate>();
  for (const r of records) {
    for (const key of Object.keys(r.models ?? {})) {
      const parsed = parseCorpusModelKey(key);
      if (!parsed || seen.has(parsed.candidateId)) continue;
      seen.set(parsed.candidateId, {
        candidateId: parsed.candidateId,
        provider: parsed.provider,
        model: parsed.model,
        modelVersion: 'unknown',
        available: true,
      });
    }
  }
  return [...seen.values()].sort((a, b) => a.candidateId.localeCompare(b.candidateId));
}

function fullSignature(rec: ReplayCorpusRecord): TaskSignature {
  const s = rec.taskSignature;
  return {
    schemaVersion: 'task-signature-v1',
    featureSchemaVersion: 'task-signature-v1',
    intent: s.intent ?? 'unknown',
    language: s.language ?? 'unknown',
    taskNiche: s.taskNiche ?? {},
    complexity: typeof s.complexity === 'number' ? s.complexity : 0,
    reasoningDepth: 0,
    riskClass: s.riskClass,
    contextSizeTokens: typeof s.contextSizeTokens === 'number' ? s.contextSizeTokens : 0,
    modality: 'text',
    outputContract: s.outputContract,
    toolsRequired: [...(s.toolsRequired ?? [])],
    executionMode: s.executionMode,
    taskFingerprint: s.taskFingerprint,
    promptChars: 0,
  };
}

/**
 * Convert replay-corpus records into a tournament bundle (tasks, candidate
 * fleet, plan). Deterministic; ships no content.
 */
export function bundleTournamentFromCorpus(
  records: ReplayCorpusRecord[],
  opts: CorpusToTournamentOptions = {}
): CorpusTournamentBundle {
  const groups = opts.groups && opts.groups.length > 0 ? [...opts.groups] : (['reproducible'] as CorpusGroup[]);
  const groupSet = new Set(groups);

  const filtered = (records || [])
    .filter((r) => r && typeof r.taskId === 'string' && groupSet.has(r.group))
    .map((r) => ({ ...r, timestamp: isoTimestamp(r.timestamp) }))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.taskId.localeCompare(b.taskId));
  const limited =
    opts.maxTasks && opts.maxTasks > 0 ? filtered.slice(0, opts.maxTasks) : filtered;

  // Explicit catalog wins; otherwise derive from observed corpus models.
  const candidates: TournamentCandidate[] =
    opts.candidates && opts.candidates.length > 0
      ? (() => {
          const seen = new Map<string, TournamentCandidate>();
          for (const c of opts.candidates) {
            if (c && typeof c.candidateId === 'string' && !seen.has(c.candidateId)) seen.set(c.candidateId, c);
          }
          return [...seen.values()].sort((a, b) => a.candidateId.localeCompare(b.candidateId));
        })()
      : deriveCandidates(limited);

  const tasks: TournamentTask[] = limited.map((r) => {
    const primary = primaryModelKey(r.models);
    const parsed = primary ? parseCorpusModelKey(primary) : null;
    const catalogMatch = parsed
      ? candidates.find((c) => c.provider === parsed.provider && c.model === parsed.model)
      : undefined;
    return {
      taskId: r.taskId,
      workflowId: r.workflowId,
      repoCommit: r.repoCommit ?? null,
      taskSignature: fullSignature(r),
      acceptanceKinds: [...(r.acceptanceKinds ?? [])],
      historicalCandidateId: catalogMatch?.candidateId ?? (parsed ? parsed.candidateId : null),
      timestamp: r.timestamp,
    };
  });

  const plan = planModelTournament({
    tasks,
    candidates,
    repeats: Math.max(1, opts.repeats ?? 1),
    holdoutFraction: opts.holdoutFraction ?? 0.4,
    splitSeed: opts.splitSeed ?? 13,
  });

  const notes: string[] = [
    'Tasks carry derived task signatures only; no prompt or repository content is included.',
    'Acceptance kinds were detected in memory from historical bash commands (they do not prove the command passed or the task succeeded).',
    'Candidates derived from the corpus use the honest unknown model version unless an explicit candidate catalog supplies versions.',
    'A live tournament still requires an injected executor and explicit approval for prompt/repository replay.',
  ];

  return {
    schemaVersion: CORPUS_TOURNAMENT_SCHEMA_VERSION,
    source: 'pi_replay_corpus',
    groups,
    tasks,
    candidates,
    plan,
    notes,
  };
}
