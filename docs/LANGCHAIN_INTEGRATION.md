# LangChain Provider Integration for A3M Router

This document outlines how to integrate A3M Router with LangChain as a custom LLM provider.

## Option 1: OpenAI-Compatible API (Recommended)

A3M Router is OpenAI-compatible, so you can use it with LangChain's OpenAI integration:

```python
from langchain_openai import OpenAI
from langchain.chains import LLMChain
from langchain.prompts import PromptTemplate

# Configure A3M Router as OpenAI-compatible endpoint
llm = OpenAI(
    model="auto",  # A3M will route automatically
    openai_api_base="http://localhost:8787/v1",  # A3M Router
    openai_api_key="your-api-key",  # Required by A3M but not used for routing
)

# Simple usage
chain = LLMChain(
    llm=llm,
    prompt=PromptTemplate.from_template("Explain {topic} in {style}.")
)

result = chain.run(topic="quantum computing", style="a haiku")
print(result)
```

## Observing which provider served a request

The gateway exposes **no** route-decision endpoint (there is no `POST /v1/route`):
routing decisions are internal. The provider that actually served a chat request is
returned in the response's top-level `provider` field, which you can log from a
LangChain callback:

```python
from langchain.callbacks.base import BaseCallbackHandler
import requests

class A3MProviderLogger(BaseCallbackHandler):
    """Log which A3M provider served each request (from the response payload)."""

    def __init__(self):
        self.history = []

    def on_llm_end(self, response, **kwargs):
        # langchain_openai exposes the raw completion in the response;
        # the gateway adds the serving provider at the top level.
        try:
            provider = response.generations[0][0].message.response_metadata.get("provider")
        except (AttributeError, IndexError):
            provider = None
        if provider:
            self.history.append(provider)
            print(f"🔌 Served by: {provider}")
```

If you use the raw HTTP API instead of the LangChain integration, the same field is
on the JSON response:

```python
data = requests.post(
    "http://localhost:8787/v1/chat/completions",
    json={"model": "auto", "messages": [{"role": "user", "content": "Hi"}]}
).json()
print(data.get("provider"))  # provider that served the request
```

## TypeScript (LangChain.js)

The package also ships a LangChain-compatible chat model. The package has no
`exports` map, so import it from its compiled path:

```typescript
import { A3MChatModel } from 'adaptive-memory-multi-model-router/dist/integrations/langchainAdapter';

const model = new A3MChatModel({ modelName: 'auto', temperature: 0.7 });
const response = await model.invoke([{ role: 'user', content: 'What is 2+2?' }]);
```

LangChain (`@langchain/core`) is a peer dependency — install it separately.

## Installation

```bash
pip install langchain langchain-openai
```

## Environment Setup

```bash
export OPENAI_API_KEY="your-key"  # Required for LangChain
# A3M Router runs separately at localhost:8787
```

## A3M Router + LangChain Flow

```
User Query → LangChain (OpenAI-compatible client, model="auto")
           → A3M Router (POST /v1/chat/completions)
           → health-aware provider selection + fallback
           → Provider API (Groq, DeepSeek, etc.)
           → Response returned (with top-level `provider` field)
```
