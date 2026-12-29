---
title: A3M Router Demo
emoji: 🎯
colorFrom: blue
colorTo: purple
sdk: gradio
sdk_version: 4.44.0
app_file: app.py
pinned: false
---

# A3M Router Demo

[A3M Router](https://github.com/Das-rebel/a3m-router) — a self-hosted, OpenAI-compatible LLM gateway routing across 83 configured providers, recording verifiable per-request execution evidence in customer-owned storage.

## Features

- **80+ Providers**: OpenAI, Anthropic, Groq, Cerebras, DeepSeek, Gemini, Mistral, NVIDIA NIM...
- **Cost position**: routes to the cheapest healthy provider that fits the request tier. No representative customer-workload saving has been established; measured results are published rather than asserted (see `docs/LLMROUTERBENCH_MULTI_SLICE_RESULTS.md`)
- **Self-hosted**: full control, no vendor lock-in

## How It Works

1. Enter your query
2. the heuristic router scores all providers in one pass
3. Routes to optimal provider based on query complexity + cost
4. Get fast, cost-effective responses

## Disclaimer

Deploy your own router via `npm install adaptive-memory-multi-model-router` for production use.

> Repo note: older HF Space demo variant (Gradio SDK 4.44.0), kept for reference; the refreshed variant lives in [`../hf-space/`](../hf-space/).
