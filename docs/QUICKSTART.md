# A3M Router - Quick Start Guide

All examples below use only exports that exist in `src/index.ts` and commands that
exist in `src/cli.ts`. Full reference: [API.md](API.md).

## 5-Minute Setup

### Step 1: Install

```bash
npm install adaptive-memory-multi-model-router
```

### Step 2: Start the gateway

```bash
npx a3m-router serve          # listens on http://localhost:8787
```

The CLI implements exactly three commands: `serve [--port N] [--host H]`,
`--help`, and `--version`. On the default loopback host no API key is required;
non-loopback binds require `A3M_API_KEY`.

### Step 3: Send a request (OpenAI-compatible)

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:8787/v1", api_key="not-needed")
response = client.chat.completions.create(
    model="auto",
    messages=[{"role": "user", "content": "Explain quantum entanglement"}],
)
print(response.choices[0].message.content)
print(response.json().get("provider"))  # provider that served the request
```

## Programmatic routing (TypeScript)

```typescript
import { createA3MRouter } from 'adaptive-memory-multi-model-router';

const router = createA3MRouter({ costLimit: 0.05 });

// Route a query — model selection only, no execution
const decision = router.route('Explain quantum entanglement');
console.log(decision.primary_model);   // e.g. "groq/llama-3.3-70b-versatile"
console.log(decision.estimated_cost);

// Batch and task-based routing
router.routeBatch(['What is 2+2?', 'Design a system']);
router.recommendForTask('code generation');

// Introspection
router.getAvailableProviders();
router.healthCheck();
```

## Python SDK

```python
import asyncio
from a3m import A3MRouter      # pip install a3m-router

async def main():
    async with A3MRouter(base_url="http://localhost:8787") as router:
        response = await router.chat("Explain quantum entanglement")
        print(response["choices"][0]["message"]["content"])

asyncio.run(main())
```

## Environment Variables

```bash
# Router server
A3M_PORT=8787            # listen port (legacy PORT honored as fallback)
A3M_HOST=127.0.0.1       # bind host; non-loopback requires A3M_API_KEY
A3M_API_KEY=...          # API key for the router itself
A3M_LOG_LEVEL=debug

# Providers (used by the router when calling upstream providers)
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
GROQ_API_KEY=gsk_...
```

## Next Steps

1. Full REST + SDK reference: [API.md](API.md)
2. Configuration: [CONFIGURATION.md](CONFIGURATION.md)
3. Measured benchmark numbers (with provenance): [BENCHMARK.md](BENCHMARK.md)
