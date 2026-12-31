# A3M Router + Browser Use integration prototype

<badge>Prototype</badge>

This directory contains an A3M-maintained integration prototype for using A3M's multi-provider
routing gateway in browser-automation workflows.

**Upstream status:** this is not an officially supported Browser Use integration. The proposals
to the official [Browser Use repository](https://github.com/browser-use/browser-use/pulls?q=is%3Apr+author%3ADas-rebel)
(#5378, #5474 and #5587) were closed without merge. A related implementation PR
[merged into the A3M-maintained fork](https://github.com/Das-rebel/browser-use/pull/1), which is
not the same as upstream adoption.

## Intended value

A3M can sit between a browser agent and its model providers. It gives the application one
OpenAI-compatible endpoint and can apply the configured A3M route, retry and failover behaviour.
The browser agent remains responsible for navigation, page interaction, tool execution and
verifying the resulting page state.

The integration prototype contains:
- `getBrowserUseLLM()` — a browser-agent-facing LLM wrapper;
- `createBrowserAutomationRouter()` — helper methods for browser tasks, extraction and form data;
- optional configuration fields for candidate parallelism and browser-specific context.

These helpers are experimental. They are not a supported anti-bot, proxy-rotation or stealth
system. Browser-agent success must be measured by the completed browser task and its postcondition,
not by a successful LLM response.

## Repository layout

- `index.ts` — prototype wrapper and helper functions.
- `examples/form-filling.ts` — illustrative form-filling flow.
- `package.json` — prototype package metadata.

## Integration validation still required

Before treating this as production-ready or resubmitting upstream, add and pass:

1. A compatibility test against a pinned, current Browser Use release and its actual LLM interface.
2. End-to-end browser tests for a small deterministic task set, with an independent check of page state.
3. Matched comparisons against the framework's fixed-model baseline and the cheapest eligible model.
4. Full-trajectory accounting for model calls, retries, browser actions, elapsed time and billed cost.
5. A clear security review for credentials, page content, tool permissions and any retained task data.

Do not quote old cost-saving, model-selection or stealth figures from archived drafts as measured
results. No independently measured Browser Use workload improvement is currently established by
this prototype.

## General A3M gateway use

The most stable integration boundary is A3M's OpenAI-compatible HTTP API. Run the self-hosted A3M
gateway, configure the desired provider credentials and point a compatible browser-agent model
client at the A3M base URL. Use `model="auto"` for the existing deterministic selector. Check
the exact configuration shape supported by the pinned Browser Use release before wiring it in.

See:
- [A3M API reference](../../docs/API.md)
- [A3M product vision](../../docs/PRODUCT_VISION.md)
- [Ecosystem adoption history](../../docs/ECOSYSTEM_ADOPTION_HISTORY.md)
