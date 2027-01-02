# Historical LLMRouterBench Submission Draft - A3M Router v2.14.41

> **Status correction (2026-12-31):** upstream PR [#3](https://github.com/ynulihao/LLMRouterBench/pull/3) was closed without merge on 2026-08-26. This document is a historical proposal, not an accepted LLMRouterBench baseline or official ACL'26 result. The old tier-routing figures below were internal A3M measurements, not LLMRouterBench task-answer accuracy.


## ACL'26 Benchmark Submission

**Repository:** https://github.com/ynulihao/LLMRouterBench
**Stars:** 63 | **Status:** Active research benchmark (ACL 2026 accepted)
**Submission Date:** 2026-06-06
**Version:** 2.14.41 (Enhanced Shapley + Multi-Round Dialog)

---

## Summary

A3M Router (Adaptive Memory Multi-Model Router) is an open-source LLM gateway featuring **parallel multi-LLM execution with enhanced game-theoretic ensemble voting** - a fundamentally different approach from sequential fallback routers.

**NPM:** `npm install adaptive-memory-multi-model-router@2.14.41`

---

## Key Differentiators

### 1. Enhanced Game-Theoretic Credit Assignment (NEW in v2.14.41)

**Ethnocentrism-based Loyalty Matrix:**
- Models develop trust bonds through successful collaborations
- Math: L[i,j] = EMA of historical success(i with j) with decay rate
- Increases marginal contribution of trusted partners

**Handicap Principle (Zahavi, 1975):**
- Honest signals require costly investment
- Models spending more tokens despite correctness = reliable
- Math: H[i] = cost_i × reliability_i (handicap bonus)

**Combined Credit Formula:**
```
φ_i* = 0.5·Shapley + 0.3·Ethnocentrism + 0.2·Handicap
```

### 2. Multi-Round Dialog Optimization (NEW in v2.14.41)

- Track conversation context over multiple turns
- Topic tracking with dynamic complexity scoring
- Model performance history per topic
- Optimized context building for next query
- Routing hints based on dialog state

### 3. Parallel Multi-LLM Execution (Core USP)

A3M's v2.14.41 design included optional parallel multi-provider execution and confidence-weighted voting alongside sequential fallback. Parallel execution is an optional strategy because it increases total call cost; it is not the default behaviour of the current gateway.

---

## Historical performance evidence (keep benchmark labels separate)

| Metric | Value | Evidence class |
|--------|-------|----------------|
| Exact tier agreement | **67.0% (134/200)** | Local A3M tier-routing artifact, v2.14.26 (\`benchmark-results.json\`) |
| Within-one-tier agreement | **96.0% (192/200)** | Same local 200-query artifact |
| Modeled savings vs all-premium | **62.9%** | Same artifact; configured cost model, not billed live spend |
| RouterArena free-tier run | **50.59% accuracy**, score **0.5234**, ~$0.0381/1K, robustness **0.0000** | Genuine model inference in PR #152, but malformed robustness file and no merge |
| MMR-Bench PR #4 figures | 67% accuracy, 63.5% savings, 0.86 robustness | Submitter-reported in the merged PR body; no independent run artifact was attached |

These local tier metrics are not model-answer accuracy. The RouterArena run is separate from the
local tier benchmark and was not an accepted leaderboard entry. The 96.77% / 0.9404 RouterArena
result in PR #189 is invalid and withdrawn because the maintainers found ground-truth-synchronised
answers and placeholder rows. See the [verified adoption/evaluation ledger](../../docs/ECOSYSTEM_ADOPTION_HISTORY.md)
and [benchmark scorecard](../../docs/BENCHMARK.md).

## Algorithm Improvements (v2.14.41)

### 1. Enhanced Shapley Value Calculator
- Exact calculation for n≤6 models
- Monte Carlo approximation for larger ensembles
- Loyalty matrix for ethnocentrism adjustment
- Handicap calculator for costly signaling

### 2. Multi-Round Dialog Optimizer
- Conversation state management
- Topic extraction and tracking
- Model performance history per topic
- Adaptive complexity scoring
- Context-optimized query building

### 3. Wolfram Ruliology Implementation
- Provider strategies (aggressive/balanced/conservative)
- Query risk profiles (HIGH/MEDIUM/LOW)
- Risk-profile to strategy matching
- Game-theoretic routing

---

## How to Evaluate

```bash
# Install A3M Router
npm install adaptive-memory-multi-model-router@2.14.41

# Run ensemble with enhanced Shapley
const { EnsembleOrchestrator } = require('adaptive-memory-multi-model-router');
const ensemble = new EnsembleOrchestrator(router);
const result = await ensemble.executeEnsemble(
  query, 
  ['deepseek', 'mistral', 'nvidia'],
  'shapley'  // Use enhanced Shapley voting
);
```

---

## Submission Checklist

- [x] NPM package published (v2.14.41)
- [x] GitHub repository with full source
- [x] Research-backed algorithm description
- [x] Performance metrics provided
- [x]ACL 2026 compatible submission format

---

## Contact

- **Author:** Subhajit Das
- **GitHub:** https://github.com/Das-rebel/adaptive-memory-multi-model-router
- **NPM:** https://www.npmjs.com/package/adaptive-memory-multi-model-router