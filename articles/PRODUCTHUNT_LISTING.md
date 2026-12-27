# Product Hunt Listing — evidence-led draft

**Status:** draft positioning only. Do not publish performance, savings or leaderboard
claims until a reproducible independent evaluation supports them.

## Tagline

Your AI workload. Your evidence. A smarter model router.

## One-liner

A self-hosted, OpenAI-compatible gateway building customer-owned evidence about which model
versions work for which tasks, under which constraints.

## Description

Teams increasingly use multiple providers and models. The cheapest model is not always the
one that completes the task, and a successful API response does not prove that the work was
done correctly.

A3M is an open-source, self-hosted LLM gateway. Its current production selector uses
heuristic routing, retries and provider fallback. Its V4 branch adds durable request/attempt
memory, evidence provenance and a memory-driven challenger that currently runs in shadow
mode.

The product direction is to connect task-specific success criteria to actual provider/model
attempts, independently verifiable outcomes, cost and latency, then make future routing
decisions explainable and customer-controlled.

## Current implementation

- OpenAI-compatible gateway and heuristic route selection.
- Provider retry and fallback.
- Request and attempt lifecycle memory on the V4 implementation branch.
- Version-aware identity where provider configuration supplies a version.
- Deterministic verification for supported structured response contracts.
- Memory challenger remains shadow-only; production routing is still legacy.

## What is not claimed

- No demonstrated real-workload advantage from memory routing yet.
- No verified percentage cost saving or universal quality equivalence.
- No accepted RouterArena leaderboard position.
- No claim that every provider, cache, ensemble or guardrail feature is active in the
  production request path.

## Links

- GitHub: https://github.com/Das-rebel/a3m-router
- Product vision: ../docs/PRODUCT_VISION.md
- Benchmark strategy: ../docs/BENCHMARK_STRATEGY_V1.md
- Benchmark status: ../docs/BENCHMARK.md
