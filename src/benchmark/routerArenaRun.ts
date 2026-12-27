/**
 * RouterArena -> shared benchmark contract bridge.
 *
 * Turns a validated RouterArena manifest (src/benchmark/routerArenaAdapter.ts)
 * into the shared reproducibility envelope from
 * docs/BENCHMARK_STRATEGY_V1.md §4.4:
 * - BenchmarkSourceManifest (evaluation-only RouterArena source)
 * - CandidatePoolManifest (canonical candidate identities + pinned prices)
 * - BenchmarkRun (A3M commit, policy/adapter versions, seed, repeats, runtime…)
 *
 * The RouterArena manifest is the price/candidate source of truth; no price or
 * candidate is invented here.
 */

import { createHash } from 'node:crypto';
import { MODEL_PROFILES } from '../routing/advancedRouter';
import {
  validateRouterArenaManifest,
  type RouterArenaA3MProfile,
  type RouterArenaManifest,
} from './routerArenaAdapter';
import {
  createBenchmarkSourceManifest,
  createCandidatePoolManifest,
  validateBenchmarkRun,
  type BenchmarkRun,
  type BenchmarkRunRuntime,
  type BenchmarkSourceManifest,
  type CandidatePoolManifest,
} from './benchmarkContracts';
import { parseCandidateIdentity } from '../identity/candidateIdentity';

export const ROUTERARENA_ADAPTER_VERSION = 'routerarena-a3m-adapter-v1';
export const ROUTERARENA_BENCHMARK_ID = 'routerarena';
export const ROUTERARENA_DEFAULT_SOURCE_URL = 'https://github.com/RouteWorks/RouterArena';
export const ROUTERARENA_REPOSITORY_LICENSE = 'Apache-2.0';
export const ROUTERARENA_DATASET_LICENSE = 'CC-BY-4.0';

export interface BuildRouterArenaBenchmarkRunInput {
  manifest: RouterArenaManifest;
  /** A3M commit SHA of the adapter/code being evaluated. */
  a3mCommit: string;
  /** Commit of the A3M selector code that produced the routing decisions. */
  selectorCommit?: string;
  /** Commit that generated this metadata envelope (may differ from a3mCommit). */
  envelopeCommit?: string;
  /** RouterArena dataset split, e.g. sub_10 / full / robustness. */
  split: string;
  /** SHA-256 (or equivalent immutable hash) of the dataset/artifact used. */
  datasetHash: string;
  runId: string;
  createdAt: string;
  seed?: number;
  repeats?: number;
  status?: 'planned' | 'running' | 'completed' | 'failed';
  /** Explicit RouterArena commit; otherwise extracted from priceManifest.source URL. */
  sourceCommit?: string;
  sourceUrl?: string;
  benchmarkName?: string;
  release?: string;
  officialEvaluatorVersion?: string;
  systemPromptHash?: string | null;
  taskHarness?: string;
  toolDefinitions?: string[];
  contextLimits?: { maxContextTokens?: number; maxOutputTokens?: number } | null;
  runtime?: Partial<BenchmarkRunRuntime>;
  notes?: string;
  /**
   * A3M profile snapshot used to validate the RouterArena manifest.
   * Defaults to the live MODEL_PROFILES.
   */
  profiles?: Record<string, RouterArenaA3MProfile>;
}

export interface RouterArenaBenchmarkRunEnvelope {
  source: BenchmarkSourceManifest;
  candidatePool: CandidatePoolManifest;
  run: BenchmarkRun;
}

function extractCommitFromUrl(url: string): string | undefined {
  const m = /\/blob\/([0-9a-f]{7,40})\//i.exec(url);
  return m ? m[1] : undefined;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Build the shared reproducibility envelope for a RouterArena run.
 *
 * Throws on an invalid RouterArena manifest, missing/invalid input, or any
 * contract validation error.
 */
export function buildRouterArenaBenchmarkRun(
  input: BuildRouterArenaBenchmarkRunInput
): RouterArenaBenchmarkRunEnvelope {
  const profiles =
    input.profiles ?? (MODEL_PROFILES as unknown as Record<string, RouterArenaA3MProfile>);
  const validated = validateRouterArenaManifest(input.manifest, profiles);

  for (const [field, value] of Object.entries({
    a3mCommit: input.a3mCommit,
    split: input.split,
    datasetHash: input.datasetHash,
    runId: input.runId,
    createdAt: input.createdAt,
  })) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`RouterArena BenchmarkRun: ${field} must be a non-empty string`);
    }
  }

  const sourceUrl = input.sourceUrl ?? ROUTERARENA_DEFAULT_SOURCE_URL;
  const sourceCommit = input.sourceCommit ?? extractCommitFromUrl(validated.priceManifest.source);
  const priceSourceDateIso = `${validated.priceManifest.asOf}T00:00:00.000Z`;

  const source = createBenchmarkSourceManifest({
    benchmarkId: ROUTERARENA_BENCHMARK_ID,
    benchmarkName: input.benchmarkName ?? 'RouterArena',
    release: input.release,
    sourceUrl,
    sourceCommit,
    split: input.split,
    datasetHash: input.datasetHash,
    repositoryLicense: ROUTERARENA_REPOSITORY_LICENSE,
    datasetLicense: ROUTERARENA_DATASET_LICENSE,
    retrievedAt: input.createdAt,
    officialEvaluatorVersion: input.officialEvaluatorVersion,
    evaluationOnly: true,
    notes:
      'RouterArena is evaluation-only: no RouterArena data may be used to train, fit or calibrate A3M routing. ' +
      'Licences: RouterArena repository code is Apache-2.0; the RouterArena dataset is CC-BY-4.0. ' +
      'Individual questions may remain subject to their original source-dataset terms.',
  });

  const candidatePool = createCandidatePoolManifest({
    poolId: `routerarena:${sha256(validated.priceManifest.source + '|' + validated.priceManifest.sha256).slice(0, 16)}`,
    createdAt: input.createdAt,
    candidates: validated.candidates.map((c) => {
      const parsed = parseCandidateIdentity(c.candidateId)!;
      return {
        candidateId: c.candidateId,
        provider: parsed.provider,
        model: parsed.model,
        modelVersion: parsed.modelVersion,
        available: true,
        price: {
          inputPerMillionUsd: c.costPerMillionUsd.input,
          outputPerMillionUsd: c.costPerMillionUsd.output,
          currency: validated.priceManifest.currency,
          priceSource: `routerarena:${validated.priceManifest.source}`,
          retrievedAt: priceSourceDateIso,
        },
      };
    }),
  });

  const routerArenaShort = (sourceCommit ?? 'unknown').slice(0, 7);
  const run: BenchmarkRun = {
    schemaVersion: 'benchmark-run-v1',
    runId: input.runId,
    createdAt: input.createdAt,
    a3mCommit: input.a3mCommit,
    selectorCommit: input.selectorCommit,
    envelopeCommit: input.envelopeCommit,
    routerPolicyVersion: validated.decisionPolicy,
    adapterVersion: ROUTERARENA_ADAPTER_VERSION,
    benchmarkSource: source,
    candidatePool,
    priceManifest: {
      source: validated.priceManifest.source,
      currency: validated.priceManifest.currency,
      retrievedAt: priceSourceDateIso,
      sha256: validated.priceManifest.sha256,
    },
    seed: input.seed ?? 0,
    repeats: input.repeats ?? 1,
    systemPromptHash: input.systemPromptHash ?? null,
    taskHarness: input.taskHarness ?? `router_inference@${routerArenaShort}`,
    toolDefinitions: input.toolDefinitions ?? [],
    contextLimits: input.contextLimits ?? null,
    runtime: {
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      ...input.runtime,
    },
    verifier: {
      id: 'routerarena-official-scorer',
      version: `routerarena@${routerArenaShort}`,
      kind: 'deterministic',
    },
    status: input.status ?? 'planned',
    notes: input.notes,
  };

  const errors = validateBenchmarkRun(run);
  if (errors.length > 0) {
    throw new Error(`Invalid RouterArena BenchmarkRun: ${errors.join(', ')}`);
  }

  return { source, candidatePool, run };
}
