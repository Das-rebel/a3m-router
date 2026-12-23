> **Transitional V3 ledger schema.** This JSONL ledger is a foundation, not the complete V4 memory system. V4 requires durable request/attempt episodes, typed evidence, retention/deletion and safe multi-process storage. See [Router Memory Architecture](ROUTER_MEMORY_ARCHITECTURE.md).

# A3M Router V3 Learning Ledger

Schema: `learning-ledger-v1`.

## Event model

One logical request produces many events. `eventId` is the idempotency key;
`requestId` groups them; `attemptId` links a logical request to one provider attempt
(retries and fallbacks are separate attempts, never merged).

Event types: `request_created`, `routing_decision`, `attempt_started`,
`attempt_finished`, `response_received`, `stream_completed`, `stream_aborted`,
`fallback_selected`, `verification_completed`, `feedback_received`, `learning_applied`.

## What each event can update

| Event | Updates |
|---|---|
| `attempt_finished` | transport Beta, latency stats, cost stats |
| `verification_completed` | quality Beta (soft update by verifier score), ecology |
| everything else | nothing (recorded for audit/replay) |

`taskOutcome: "unverified"` or a missing `verifierScore` updates nothing. Missing labels
are never negative labels.

## Storage

`LedgerStore` interface with two implementations:

- `InMemoryLedger` — tests, and explicit degraded/stateless mode (learning does not
  survive restart; this is reported, never implied to be durable).
- `JsonlFileLedger` — append-only, one JSON object per line, idempotent across
  instances by reloading ids. No new dependency. A torn final line is ignored.

PostgreSQL is the intended backend for shared multi-instance deployments; it is not
implemented yet.

## Concurrency

- Single process: appends are serialised on the event loop; ids are deduplicated.
- Multi-process: JSONL is **not** safe for concurrent writers. Use one writer process or
  wait for the SQL backend.

## Replay

`replay(events)` orders by `(timestamp, eventId)`, rebuilds `PosteriorStore` (and
optionally `EcologicalMemory`), and is deterministic: replaying the same ledger twice,
or in reversed input order, yields identical exported state. Tests assert this.

## Privacy and retention

`assertPrivacySafe` rejects prompts, messages, content, headers, API keys, tokens and
secrets anywhere in an event. Only features and outcomes are stored.

Retention is deployment-configured (not yet enforced in code): ledger files are plain
JSONL and can be rotated/truncated by the operator. A deletion API is pending.
Export/import is the JSONL format itself, versioned by `featureSchemaVersion` and
`decisionPolicyVersion` on every event.
