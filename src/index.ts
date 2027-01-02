// A3M Router - Main Entry Point
// Version: 2.18.0 (single source of truth: package.json)

// ============================================================
// ROUTING ENGINE
// ============================================================
export {
  routeQuery,
  routeQueryLegacy,
  routeBatch,
  recommendForTask,
  extractQueryFeatures,
  MODEL_PROFILES,
  updateModelProfile,
  getProviderHealth,
} from './routing/advancedRouter';

export {
  DECISION_POLICY_SCHEMA_VERSION,
  decisionPolicyConfigHash,
  evaluateDecisionEligibility,
  createLegacyHeuristicPolicy,
  createMemoryChallengerPolicy,
  createCheapestEligiblePolicy,
  createRandomEligiblePolicy,
  createDefaultDecisionPolicyRegistry,
  DecisionPolicyRegistry,
} from './routing/decisionPolicy';
export type {
  DecisionCandidate,
  DecisionConstraints,
  DecisionSessionContext,
  DecisionInput,
  DecisionEligibility,
  DecisionContext,
  DecisionOutput,
  DecisionPolicy,
  DecisionPolicyDescriptor,
  LegacyHeuristicPolicyOptions,
  MemoryChallengerPolicyOptions,
  QueryNeighbourPolicyOptions,
  StageAwarePolicyOptions,
} from './routing/decisionPolicy';

export {
  DECISION_POLICY_SHADOW_SCHEMA_VERSION,
  InMemoryDecisionPolicyShadowSink,
  JsonlDecisionPolicyShadowSink,
  setDecisionPolicyShadowSink,
  resetDecisionPolicyShadowSinkForTests,
  getDecisionPolicyShadowSink,
  recordDecisionPolicyShadow,
  summarizeDecisionPolicyShadow,
} from './routing/decisionPolicyShadow';
export type {
  DecisionPolicyShadowRecord,
  DecisionPolicyShadowSink,
  DecisionPolicyShadowInput,
  DecisionPolicyShadowPolicySummary,
  DecisionPolicyShadowSummary,
} from './routing/decisionPolicyShadow';

export {
  EXECUTION_TOPOLOGY_SCHEMA_VERSION,
  EXECUTION_TOPOLOGIES,
  CODING_STAGES,
  EXECUTION_TOPOLOGY_DEFAULTS,
  decideExecutionTopology,
} from './routing/executionTopology';

export {
  SESSION_ECONOMICS_SCHEMA_VERSION,
  estimateSessionEconomics,
  costPerVerifiedCompletionUsd,
} from './routing/sessionEconomics';
export type {
  SessionModelPrice,
  SessionEconomicsInput,
  SessionEconomicsEstimate,
} from './routing/sessionEconomics';
export type {
  ExecutionTopology,
  CodingStage,
  ExecutionTopologyInput,
  ExecutionTopologyDecision,
} from './routing/executionTopology';

export {
  QUERY_NEIGHBOUR_SCHEMA_VERSION,
  DEFAULT_NEIGHBOUR_K,
  DEFAULT_MIN_SIMILARITY,
  DEFAULT_MIN_WEIGHT,
  selectWithQueryNeighbours,
  queryNeighbourTaskFromSignature,
} from './learning/queryNeighbourChallenger';
export type {
  QueryNeighbourOutcome,
  QueryNeighbourTask,
  QueryNeighbourNeighbour,
  QueryNeighbourCandidateScore,
  QueryNeighbourSelection,
  QueryNeighbourOptions,
} from './learning/queryNeighbourChallenger';

// ============================================================
// ROUTING
// ============================================================
export {
  ProviderRetryHandler,
  createRetryHandler,
  getDefaultRetryHandler,
  DEFAULT_RETRY_CONFIG,
  DEFAULT_PROVIDER_CONFIG,
  PROVIDER_CONTEXT_LIMITS,
} from './routing/providerRetry';
export type {
  RetryConfig,
  ProviderRetryConfig,
  RetryStats,
  ContextWindowValidation,
} from './routing/providerRetry';

// ============================================================
// PROVIDERS
// ============================================================
export {
  DEFAULT_PROVIDERS,
  getAvailableProviders,
  registerProvider,
  deregisterProvider,
  updateProvider,
  healthCheck,
  checkAllProviders,
  findCheapestAvailableProvider,
  findFastestAvailableProvider,
  loadConfig,
  saveConfig,
} from './providers/providerConfig';

export type {
  ProviderTier,
  ProviderFormat,
  ProviderType,
  ProviderCost,
  ProviderDefinition,
} from './providers/providerConfig';

// ============================================================
// COST TRACKING
// ============================================================
export { CostTracker } from './cost/costTracker';
export { BudgetEnforcer, BudgetExceededError, createBudgetEnforcer } from './cost/budgetEnforcer';
export type { BudgetConfig, SpendRecord, BudgetCheckResult } from './cost/budgetEnforcer';

// ============================================================
// MEMORY
// ============================================================
export { MemoryTree } from './memory/memoryTree';

// ReasoningBank — experience-based memory (semantic retrieval + learning)
export { ReasoningBank } from './memory/reasoningBank';
export type { ReasoningMemory, ReasoningBankConfig } from './memory/reasoningBank';

// Hybrid Memory — merges MemoryTree (keyword) + ReasoningBank (semantic)
export { HybridMemory } from './memory/hybridMemory';
export type { HybridMemoryConfig, HybridResult } from './memory/hybridMemory';
export type { MemoryChunk, TreeNode } from './memory/memoryTree';

// ============================================================
// UTILITIES
// ============================================================
export { countTokens, estimateTokens } from './utils/tokenUtils';

// ============================================================
// v2.0.0 FEATURES
// ============================================================
export { SemanticCache } from './cache/semanticCache';
export { GuardrailEngine } from './security/guardrails';
export { CostAnalytics } from './analytics/costAnalytics';
export { createProxyServer } from './server/proxyServer';

// ============================================================
// OBSERVABILITY
// ============================================================
export {
  Tracer,
  getTracer,
  createTracer,
  MetricsCollector,
  getMetrics,
  createMetricsCollector,
  observabilityMiddleware,
  observabilityPlugin,
  budgetAlertMiddleware,
} from './observability';
export type { Span, Metric, RouteTrace, ObservabilityEvent } from './observability';

// ============================================================
// ENSEMBLE ORCHESTRATION
// ============================================================
export { EnsembleOrchestrator, EnsembleStrategy, EnsembleResponse } from './ensemble';

// ============================================================
// ENHANCED SHAPLEY VALUE (Game Theory: Ethnocentrism + Handicap)
// ============================================================
export {
  LoyaltyMatrix,
  HandicapCalculator,
  calculateEnhancedShapley,
  createAccuracyFn,
  applyCredit,
  summarize,
  type ShapleyConfig,
  type ShapleySummary,
} from './ensemble/shapleyValue';

// ============================================================
// MULTI-ROUND DIALOG OPTIMIZATION
// ============================================================
export {
  MultiRoundDialogOptimizer,
  dialogOptimizer,
  type DialogTurn,
  type DialogState,
} from './ensemble/multiRoundDialog';

// ============================================================
// SCIENCE ADAPTER (Google DeepMind Skills)
// ============================================================
export {
  executeScienceQuery,
  routeScienceQuery,
  isScienceQuery,
  detectScienceDomain,
  scienceTools,
  RESEARCH_TEMPLATES,
  type ScienceQuery,
  type ScienceResult,
} from './integrations/scienceAdapter';

// ============================================================
// CONVENIENCE: Create a router instance
// ============================================================
import { routeQuery, routeBatch, recommendForTask } from './routing/advancedRouter';
import { getAvailableProviders, healthCheck } from './providers/providerConfig';
import { CostTracker } from './cost/costTracker';
import { MemoryTree } from './memory/memoryTree';
import { EnsembleOrchestrator } from './ensemble';

export interface A3MRouterOptions {
  defaultProvider?: string;
  enableCache?: boolean;
  enableGuardrails?: boolean;
  costLimit?: number;
}

export function createA3MRouter(options?: A3MRouterOptions) {
  const costTracker = new CostTracker();
  const memoryTree = new MemoryTree();
  const router = {
    route: routeQuery,
    routeBatch,
    recommendForTask,
    getAvailableProviders,
    healthCheck,
    costTracker,
    memoryTree,
    ensemble: new EnsembleOrchestrator(null as any), // Lazy initialization or pass router instance
    options: options || {},
  };

  // Properly link the orchestrator back to the router methods
  (router.ensemble as any).router = router;

  return router;
}

// Default export
export default createA3MRouter;

// Ecosystem routing (P1 — bio-inspired soft breaker + pheromone memory; flag-gated)
export {
  AlcBreaker,
  PheromoneField,
  EcosystemRouter,
  globalEcosystemRouter,
  DEFAULT_ECOSYSTEM,
  EFFORT_MAX,
} from './routing/ecosystemRouter';
export type { EcosystemConfig, Scored } from './routing/ecosystemRouter';

// ============================================================
// ROUTER MEMORY V4 (Phase 0-5: correctness, durable episodes, retrieval,
// memory-driven challenger, offline evaluation gates)
// ============================================================
export {
  CANDIDATE_IDENTITY_SCHEMA_VERSION,
  UNKNOWN_MODEL_VERSION,
  candidateIdentity,
  parseCandidateIdentity,
  isCandidateIdentity,
  sameCandidate,
  normalizeModelVersion,
} from './identity/candidateIdentity';
export type { CandidateIdentity } from './identity/candidateIdentity';
export {
  MODEL_VERSION_PROVENANCE_SCHEMA_VERSION,
  MODEL_VERSION_SOURCES,
  extractImmutableModelVersion,
  isMutableAliasModel,
  isModelVersionSource,
  resolveModelVersionProvenance,
  classifyExistingModelVersion,
  summarizeVersionProvenance,
} from './identity/modelVersionProvenance';
export type {
  ModelVersionSource,
  ModelVersionProvenance,
  ModelVersionInput,
  VersionProvenanceCounts,
} from './identity/modelVersionProvenance';

export {
  LEDGER_SCHEMA_VERSION,
  LEGACY_EVENT_SCHEMA_VERSION,
  LEARNING_EVENT_SCHEMA_VERSION,
  LEDGER_EVENT_TYPES,
  validateLearningEvent,
  eventSchemaVersionOf,
  migrateLearningEvent,
  exportLedger,
  importLedger,
  migrateLedgerPayload,
  InMemoryLedger,
  JsonlFileLedger,
} from './learning/eventLedger';
export type { LearningEvent, LedgerEventType, LedgerStore } from './learning/eventLedger';

export {
  EPISODE_SCHEMA_VERSION,
  REQUEST_RECORD_SCHEMA_VERSION,
  ATTEMPT_RECORD_SCHEMA_VERSION,
  InMemoryEpisodeStore,
  JsonlEpisodeStore,
  validateRequestRecord,
  validateAttemptRecord,
} from './learning/episodeStore';
export type { RequestRecord, AttemptRecord, Episode, EpisodeStore } from './learning/episodeStore';

export {
  createMemoryStore,
  GatewayMemory,
  SqliteMemoryStore,
  JsonlMemoryStore,
  InMemoryMemoryStore,
  getGatewayMemory,
  loadMemoryConfig,
} from './learning/durableMemory';
export type { MemoryStore, MemoryConfig } from './learning/durableMemory';

export { deriveTaskSignature, detectTaskIntent, detectTaskLanguage } from './learning/taskSignature';
export type { TaskSignature } from './learning/taskSignature';

export {
  retrieveEpisodes,
  aggregateScopedEvidence,
  evidenceForTask,
  signatureTerms,
  structuralKey,
  lexicalSimilarity,
  fuzzySimilarity,
} from './learning/retrieval';
export type {
  RetrievalQuery,
  RetrievalResult,
  CandidateEvidence,
  EvidenceAggregation,
} from './learning/retrieval';

export {
  selectWithMemoryChallenger,
  buildCapabilityProjection,
  betaEstimate,
  DEFAULT_CHALLENGER_CONSTRAINTS,
  CHALLENGER_CONSTRAINT_ENV_VARS,
  parseChallengerConstraintOverrides,
  MEMORY_CHALLENGER_SCHEMA_VERSION,
} from './learning/memoryChallenger';
export type {
  MemoryChallengerCandidate,
  MemoryChallengerDecision,
  ChallengerConstraints,
  ChallengerConstraintOverrides,
} from './learning/memoryChallenger';

export {
  verifyGatewayResponse,
  evaluateGatewayContracts,
  gatewayContractVerifier,
  extractRequestedToolNames,
  GATEWAY_CONTRACT_VERIFIER_ID,
  GATEWAY_CONTRACT_VERIFIER_VERSION,
} from './evaluation/gatewayVerifiers';

export {
  createMemoryBenchmarkWorld,
  splitHoldout,
  runMemoryBenchmark,
  runMemoryBenchmarkSuite,
  evaluateRolloutGates,
  evaluateObservedMemoryEpisodes,
  formatMemoryBenchmarkReport,
  formatObservedMemoryReport,
  DEFAULT_ROLLOUT_GATES,
  MEMORY_BENCHMARK_POLICIES,
} from './benchmark/memoryBenchmark';
export type {
  MemoryBenchmarkSuiteResult,
  RolloutGateResult,
  ObservedMemoryEvaluation,
} from './benchmark/memoryBenchmark';

export {
  ROUTERARENA_MANIFEST_SCHEMA_VERSION,
  validateRouterArenaManifest,
  selectRouterArenaModel,
} from './benchmark/routerArenaAdapter';
export type {
  RouterArenaPriceManifest,
  RouterArenaCandidateMapping,
  RouterArenaManifest,
  RouterArenaA3MProfile,
  ValidatedRouterArenaManifest,
  RouterArenaSelection,
  RouterArenaAdapterDependencies,
} from './benchmark/routerArenaAdapter';

export {
  TOURNAMENT_PLAN_SCHEMA_VERSION,
  TOURNAMENT_RESULT_SCHEMA_VERSION,
  TOURNAMENT_POLICIES,
  DEFAULT_TOURNAMENT_GATES,
  planModelTournament,
  splitTournamentHoldout,
  runModelTournament,
  evaluateTournamentGates,
  observationOutcome,
  formatTournamentReport,
} from './benchmark/modelTournament';
export type {
  TournamentCandidate,
  TournamentTask,
  TournamentObservation,
  TournamentExecutor,
  TournamentPlan,
  TournamentPolicyMetrics,
  TournamentGateResult,
  ModelTournamentResult,
} from './benchmark/modelTournament';

export {
  WORKLOAD_CONTRACT_SCHEMA_VERSION,
  WORKLOAD_VERIFICATION_SCHEMA_VERSION,
  WORKLOAD_PROFILE_VERSION,
  WORKLOAD_PROFILES,
  WORKLOAD_CRITERION_KINDS,
  CODING_WORKLOAD_CRITERIA,
  STRUCTURED_TOOL_WORKLOAD_CRITERIA,
  CODING_WORKLOAD_CONTRACT,
  STRUCTURED_TOOL_WORKLOAD_CONTRACT,
  defaultContractForProfile,
  validateTaskOutcomeContract,
  evaluateWorkloadContract,
  validateWorkloadVerification,
  describeTaskOutcomeContract,
} from './evaluation/workloadContract';
export type {
  WorkloadProfileId,
  WorkloadCriterionKind,
  TaskOutcomeCriterion,
  TaskVerifierIdentity,
  TaskOutcomeContract,
  WorkloadCriterionResult,
  WorkloadVerification,
} from './evaluation/workloadContract';

export {
  WORKLOAD_EVIDENCE_SCHEMA_VERSION,
  RAW_CONTENT_FIELDS,
  validateWorkloadEvidenceRecord,
  replayWorkloadRecord,
  auditWorkloadLedger,
  WorkloadEvidenceLedger,
} from './learning/workloadLedger';
export type {
  WorkloadEvidenceCost,
  WorkloadEvidenceRecord,
  WorkloadLedgerAudit,
  WorkloadEvidenceExport,
  WorkloadEvidenceLedgerOptions,
} from './learning/workloadLedger';

export {
  WORKLOAD_EVALUATION_SCHEMA_VERSION,
  WORKLOAD_BOOTSTRAP_SEED,
  WORKLOAD_BOOTSTRAP_SAMPLES,
  WORKLOAD_PREREGISTRATION_MIN_TIMESTAMP_MS,
  WORKLOAD_EVAL_POLICIES,
  computeWorkloadPreregistrationHash,
  createWorkloadPreregistration,
  validateWorkloadPreregistration,
  evaluateWorkload,
  evaluateWorkloadGates,
  estimateWorkloadCost,
} from './benchmark/workloadEvaluation';
export type {
  WorkloadTaskSpec,
  WorkloadPreregistration,
  WorkloadPreregistrationInput,
  WorkloadLiftComparison,
  WorkloadCacheTelemetry,
  WorkloadPolicyMetrics,
  WorkloadGateCriterion,
  WorkloadGateResult,
  WorkloadEvaluationResult,
  WorkloadEvaluationInput,
  WorkloadGateInput,
  WorkloadEvalPolicy,
} from './benchmark/workloadEvaluation';

export {
  WORKLOAD_REPORT_SCHEMA_VERSION,
  WORKLOAD_REPORT_BOOTSTRAP_SEED,
  WORKLOAD_REPORT_BOOTSTRAP_SAMPLES,
  WORKLOAD_REPORT_PREREGISTRATION_SCHEMA_VERSION,
  computeWorkloadReportPreregistrationHash,
  createWorkloadReportPreregistration,
  validateWorkloadReportPreregistration,
  requiredSharedTasksForPower,
  buildWorkloadReport,
  formatWorkloadReportMarkdown,
} from './benchmark/workloadReport';
export type {
  WorkloadReportPreregistration,
  WorkloadReportPreregistrationInput,
  WorkloadReportAttempt,
  WorkloadReportTrajectory,
  WorkloadReportTask,
  WorkloadReportCandidate,
  WorkloadMatchedComparison,
  WorkloadReportCostDrivers,
  WorkloadReportCheaperModelComparison,
  WorkloadReportRecommendation,
  WorkloadReport,
  BuildWorkloadReportInput,
} from './benchmark/workloadReport';

export {
  DECISION_POLICY_TOURNAMENT_SCHEMA_VERSION,
  DECISION_POLICY_TOURNAMENT_BOOTSTRAP_SEED,
  DECISION_POLICY_TOURNAMENT_BOOTSTRAP_SAMPLES,
  runDecisionPolicyTournament,
} from './benchmark/decisionPolicyTournament';
export type {
  PolicyTournamentCandidate,
  PolicyTournamentTask,
  PolicyTournamentLift,
  PolicyTournamentPolicyResult,
  PolicyTournamentResult,
  PolicyTournamentInput,
} from './benchmark/decisionPolicyTournament';

export {
  AUTHENTICATED_OUTCOME_SCHEMA_VERSION,
  learningEventsFromWorkloadEvidence,
  applyAuthenticatedOutcomeLearning,
  exportLearningProjectionState,
  restoreLearningProjectionState,
} from './learning/authenticatedOutcomeLearning';

export {
  EVIDENCE_CALIBRATION_SCHEMA_VERSION,
  EVIDENCE_CALIBRATION_DEFAULTS,
  retrievalRelevanceWeight,
  freshnessWeight,
  calibrateEvidence,
  applyEvidenceCalibration,
} from './learning/evidenceCalibration';
export type {
  CalibrationObservation,
  SimilarityBin,
  EvidenceCalibrationModel,
  EvidenceCalibrationOptions,
  AppliedEvidenceCalibration,
} from './learning/evidenceCalibration';
export type {
  AuthenticatedOutcomeLearningOptions,
  RejectedEvidence,
  AuthenticatedLearningExtraction,
  AuthenticatedLearningApplication,
} from './learning/authenticatedOutcomeLearning';

export {
  TASK_SUCCESS_ESTIMATOR_SCHEMA_VERSION,
  observationsFromWorkloadEvidence,
  estimateTaskSuccess,
  estimateCandidateSuccess,
  successEstimatesFromWorkloadEvidence,
} from './learning/taskSuccessEstimator';
export type {
  TaskSuccessObservation,
  TaskSuccessEvidenceLevel,
  TaskSuccessEstimate,
  TaskSuccessEstimatorOptions,
  TaskSuccessEvidenceExtraction,
  WorkloadSuccessEstimates,
} from './learning/taskSuccessEstimator';

export {
  VERIFIER_POLICY_SCHEMA_VERSION,
  computeVerifierPolicyDigest,
  createVerifierPolicyManifest,
  lockVerifierPolicyManifest,
  validateVerifierPolicyManifest,
  validateReceiptAgainstPolicy,
} from './evaluation/verifierPolicy';
export type {
  VerifierPolicyArtifactSpec,
  VerifierPolicySuiteIdentity,
  VerifierPolicyEnvironmentConstraints,
  VerifierPolicyManifest,
  VerifierPolicyInput,
} from './evaluation/verifierPolicy';

export {
  BENCHMARK_ATTESTATION_SCHEMA_VERSION,
  BENCHMARK_ATTESTATION_NAMES,
  BENCHMARK_ATTESTATION_OUTCOMES,
  benchmarkAttestationSigningPayload,
  signBenchmarkAttestation,
  verifyBenchmarkAttestationSignature,
  benchmarkAttestationDigest,
  summarizeBenchmarkCost,
  validateBenchmarkAttestation,
  summarizeBenchmarkAttestations,
  requiredSharedTasksForNonInferiority,
} from './evaluation/benchmarkAttestation';
export type {
  BenchmarkAttestationName,
  BenchmarkAttestationOutcome,
  BenchmarkRequestCostRecord,
  BenchmarkVerifierAttestation,
  UnsignedBenchmarkVerifierAttestation,
  ValidateBenchmarkAttestationOptions,
  BenchmarkAttestationCandidateSummary,
  BenchmarkAttestationSummary,
} from './evaluation/benchmarkAttestation';

export {
  VERIFIER_RECEIPT_SCHEMA_VERSION,
  VERIFIER_COMMAND_KINDS,
  signVerifierReceipt,
  verifyVerifierReceiptSignature,
  verifierReceiptDigest,
  validateVerifierReceipt,
  codingCriteriaFromReceipt,
} from './evaluation/verifierReceipt';
export type {
  VerifierCommandKind,
  VerifierCommandResult,
  VerifierArtifact,
  VerifierEnvironment,
  VerifierReceipt,
  UnsignedVerifierReceipt,
  ValidateVerifierReceiptOptions,
} from './evaluation/verifierReceipt';

export {
  CODING_VERIFIER_ID,
  CODING_VERIFIER_VERSION,
  VERIFIER_ENV_ALLOWLIST,
  VERIFIER_ENV_DENY_PATTERNS,
  buildVerifierCommandEnv,
  checkRepositoryState,
  hashVerifierArtifacts,
  runCodingVerifier,
  verificationFromReceipt,
  validateVerificationAgainstReceipt,
  verifierCommandsDigest,
} from './evaluation/codingVerifier';
export type {
  CodingCommandArgv,
  CodingVerifierInput,
  RepositoryState,
} from './evaluation/codingVerifier';

export {
  CORPUS_TOURNAMENT_SCHEMA_VERSION,
  bundleTournamentFromCorpus,
  parseCorpusModelKey,
} from './benchmark/corpusTournament';
export type {
  ReplayCorpusRecord,
  CorpusTournamentBundle,
  CorpusToTournamentOptions,
} from './benchmark/corpusTournament';

export {
  createTaskRunId,
  createStrategyRunId,
  createDecisionId,
  summarizeStrategyRun,
  strategyAttribution,
} from './learning/executionIdentity';
export type {
  ExecutionIdentity,
  CandidateTrajectoryOutcome,
  StrategyRunOutcome,
} from './learning/executionIdentity';
export {
  DEFAULT_SANDBOX_LIMITS,
  DEFAULT_SANDBOX_IMAGE,
  SandboxUnavailableError,
  createContainerSandboxBackend,
  normalizeSandboxLimits,
  resolveSandboxBackend,
  runSandboxedCommand,
} from './evaluation/verifierSandbox';
export type {
  SandboxLimits,
  VerifierIsolationProfile,
  VerifierSandboxBackend,
} from './evaluation/verifierSandbox';
export {
  buildPriceSnapshot,
  costUnderSnapshot,
  priceFor,
  priceSnapshotDigest,
} from './routing/priceSnapshot';
export type {
  PriceSnapshot,
  PriceSnapshotEntry,
  PriceSnapshotInput,
} from './routing/priceSnapshot';
export {
  DECISION_RECEIPT_SCHEMA_VERSION,
  InMemoryDecisionReceiptSink,
  JsonlDecisionReceiptSink,
  appendDecisionReceipt,
  getDecisionReceiptSink,
  linkDecisionOutcomes,
  resetDecisionReceiptSinkForTests,
  resolveDecisionReceiptOutcomes,
  setDecisionReceiptSink,
} from './routing/decisionReceipt';
export type {
  DecisionReceipt,
  DecisionReceiptOutcome,
  LinkableOutcome,
} from './routing/decisionReceipt';
export { LearningProjection } from './learning/learningProjection';
export type { LearningProjectionStats } from './learning/learningProjection';

export {
  BENCHMARK_SOURCE_MANIFEST_SCHEMA_VERSION,
  CANDIDATE_POOL_MANIFEST_SCHEMA_VERSION,
  BENCHMARK_RUN_SCHEMA_VERSION,
  TASK_OUTCOME_SCHEMA_VERSION,
  TASK_OUTCOME_STATUSES,
  canonicalJson,
  sha256Hex,
  hashBenchmarkSourceManifest,
  createBenchmarkSourceManifest,
  validateBenchmarkSourceManifest,
  hashCandidatePoolManifest,
  createCandidatePoolManifest,
  validateCandidatePoolManifest,
  validateBenchmarkRun,
  validateTaskOutcome,
  BestSingleModelPolicy,
  SeededRandomPolicy,
  chooseBestSingleModel,
} from './benchmark/benchmarkContracts';
export type {
  BenchmarkSourceManifest,
  BenchmarkSourceManifestInput,
  CandidatePoolManifest,
  CandidatePoolEntry,
  CandidatePrice,
  BenchmarkRun,
  BenchmarkRunInput,
  BenchmarkRunRuntime,
  TaskOutcome,
  TaskOutcomeStatus,
  TaskOutcomeVerifier,
  RoutingPolicy,
  RouteInput,
  RouteCandidate,
} from './benchmark/benchmarkContracts';

export {
  ROUTERARENA_ADAPTER_VERSION,
  ROUTERARENA_BENCHMARK_ID,
  ROUTERARENA_DEFAULT_SOURCE_URL,
  ROUTERARENA_REPOSITORY_LICENSE,
  ROUTERARENA_DATASET_LICENSE,
  buildRouterArenaBenchmarkRun,
} from './benchmark/routerArenaRun';
export type {
  BuildRouterArenaBenchmarkRunInput,
  RouterArenaBenchmarkRunEnvelope,
} from './benchmark/routerArenaRun';

export {
  LLMROUTERBENCH_BENCHMARK_ID,
  LLMROUTERBENCH_ADAPTER_VERSION,
  LLMROUTERBENCH_SOURCE_URL,
  LLMROUTERBENCH_REPOSITORY_LICENSE,
  LLMROUTERBENCH_DATASET_LICENSE,
  LLMROUTERBENCH_VERIFIER_ID,
  LLMROUTERBENCH_VERIFIER_VERSION,
  candidateIdForLlmRouterBenchModel,
  selectLlmRouterBenchSlice,
  scoreToVerification,
  outcomeRowToTaskOutcome,
  summarizeLlmRouterBenchSlice,
  buildLlmRouterBenchEnvelope,
  runLlmRouterBenchTournament,
  formatLlmRouterBenchSummary,
} from './benchmark/llmRouterBenchAdapter';
export type {
  LlmRouterBenchOutcomeRow,
  LlmRouterBenchTaskRow,
  LlmRouterBenchSliceSelection,
  LlmRouterBenchModelSummary,
  LlmRouterBenchSliceSummary,
  BuildLlmRouterBenchEnvelopeInput,
  LlmRouterBenchEnvelope,
  RunLlmRouterBenchTournamentInput,
  LlmRouterBenchTournamentResult,
} from './benchmark/llmRouterBenchAdapter';
