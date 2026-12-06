# Quick Start 🚀

## 1 Minute Setup

```bash
npm install adaptive-memory-multi-model-router
npx a3m-router serve
```

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello"}]}'
```

## Drop-in OpenAI Replacement

```typescript
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:8787/v1',
  apiKey: 'not-needed',
});

// All your existing OpenAI code works — A3M routes to cheapest provider
const response = await client.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: 'Hello' }],
});
```

## Why A3M Router?

| Feature | A3M Router |
|---------|-----------|
| Providers | 83 integrations ([src/providers/providerConfig.ts](../src/providers/providerConfig.ts)) |
| Semantic Cache | ✅ |
| Budget Enforcement | ✅ Hard caps |
| Failover | ✅ Health-aware fallback chain with bounded retries |
| Self-Hosted | ✅ MIT license |

Measured numbers are kept only where a committed artifact backs them — see the
[README's "Measured results"](../README.md#-measured-results) section and
[docs/CLAIMS_AND_EVIDENCE.md](CLAIMS_AND_EVIDENCE.md). External-leaderboard figures
(e.g. RouterArena scores) are not reproducible from this repo and are no longer
quoted here.
