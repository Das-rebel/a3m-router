# Durable Episodic Memory: Storage Trade-offs (V4 Phase 2)

Date: 2026-12-21
Context: A3M Router V4 requires durable, crash-safe, multi-process-safe storage for
logical requests and provider attempts, with deterministic replay and explicit retention.
The mandate explicitly says: **"Do not assume JSONL is sufficient for multi-process
production writes. Compare the existing options and document the chosen storage
trade-offs before implementation."**

## Options compared

### A. JSONL append-only file (existing `JsonlFileLedger`)

| Property | Assessment |
|---|---|
| Dependencies | None (existing) |
| Crash safety | Partial: `appendFileSync` of one line is usually atomic, but a torn trailing line is possible; replay must ignore it |
| Multi-process safety | **No** — each process caches seen `eventId`s at first read; two processes can append the same id, and no lock prevents interleaving |
| Idempotency | In-process only |
| Queries / retention | Full-file scan; deletion needs a rewrite |
| Inspection | Excellent (human-readable) |
| Verdict | Suitable as a development / single-process fallback only. **Not sufficient as the production durable store.** |

### B. SQLite (built-in `node:sqlite`, Node >= 22.5)

| Property | Assessment |
|---|---|
| Dependencies | **Zero npm deps** on Node >= 22.5 (`node:sqlite` is built in). This machine runs Node v24.24.0 |
| Crash safety | ACID transactions + WAL journal (`PRAGMA journal_mode=WAL`) |
| Multi-process safety | Yes — SQLite locks writers itself; `busy_timeout` handles contention; `PRIMARY KEY` constraints give cross-process idempotency |
| Idempotency | `INSERT OR IGNORE` on `request_id` / `attempt_id` / `event_id` |
| Queries / retention | Indexed lookups; `DELETE ... WHERE expires_at <= ?` |
| Availability | Requires Node >= 22.5 (`node:sqlite` is built in). `package.json` still declares `engines.node >= 18` (public support contract unchanged); older runtimes use the JSONL fallback |
| Verdict | **Chosen durable implementation.** Zero new dependency on supported Node, cross-process safe, crash-safe. |

### C. PostgreSQL

| Property | Assessment |
|---|---|
| Dependencies | `pg` npm package + running server; none present in this repo |
| Multi-instance safety | Yes (the real production path once multiple gateway instances exist) |
| Verdict | Not implemented now; the `EpisodeStore` / `MemoryStore` interfaces are designed so a PostgreSQL adapter can be added without touching callers. |

## Decision

- Introduce an explicit `EpisodeStore` / `MemoryStore` interface
  (`src/learning/episodeStore.ts`, `src/learning/durableMemory.ts`).
- **Durable default:** `SqliteMemoryStore` using built-in `node:sqlite`:
  - WAL journal, `synchronous=NORMAL`, `busy_timeout=5000`, `foreign_keys=ON`;
  - `requests` table keyed by `request_id`, `attempts` table keyed by `attempt_id` with
    `request_id` foreign key (`ON DELETE CASCADE`), `ledger_events` keyed by `event_id`;
  - JSON record payloads preserved verbatim so schema evolution is additive and replay is
    deterministic;
  - `deleteExpired(nowMs)` + `deleteRequest(requestId)` for retention/deletion.
- **Automatic fallback:** if `node:sqlite` cannot be loaded (older Node), the factory
  selects the lock-protected `JsonlMemoryStore` and emits a diagnostic. The JSONL store uses
  an exclusive lock file (`open(..., 'wx')`) and `fsync` per append, and re-reads appended
  bytes before each write so cross-process idempotency holds.
- **Safe degradation:** the gateway recorder wraps every write in `try/catch`; a memory
  failure is logged once and never fails a user request. The router keeps serving.
- **Privacy:** no raw prompt/completion/credential/header is ever stored. Task signatures hold
  only derived features plus a SHA-256 fingerprint of the request text (`taskFingerprint`).
  A privacy walker rejects forbidden field names before any write.
- **Retention:** `A3M_MEMORY_RETENTION_DAYS` (default 30) sets `expiresAt` on request
  records; `deleteExpired()` runs at startup and periodically. `A3M_MEMORY_DIR` sets the
  storage directory (default `~/.a3m-router/memory`); `A3M_MEMORY_ENABLED=0` disables
  recording; tests default to disabled via `NODE_ENV=test` unless explicitly enabled.

## Runtime compatibility matrix

`package.json` advertises `engines.node >= 18` and this is unchanged.

| Runtime | `node:sqlite` | Backend chosen by `createMemoryStore` / `A3M_MEMORY_BACKEND=auto` |
|---|---|---|
| Node 18 – 22.4 | Not available | `JsonlMemoryStore` — lock-protected JSONL (`episodes.jsonl` + `events.jsonl`), fsync per append, cross-process idempotent via `withFileLock` |
| Node 22.5 – 23.x | Available, emits `ExperimentalWarning: SQLite is an experimental feature and might change at any time` on stderr | `SqliteMemoryStore` — WAL, ACID, cross-process safe (`memory.sqlite`) |
| Node >= 24 (verified v24.24.0) | Available, no ExperimentalWarning | `SqliteMemoryStore` (default durable backend) |
| Explicit override | — | `A3M_MEMORY_BACKEND=sqlite\|jsonl\|memory` forces a backend; `sqlite` throws if unavailable, `auto` falls back |

The Node SQLite ExperimentalWarning is emitted by the runtime on Node 22.5–23.x and is
expected. The test suite's multi-process test allows **only** that exact warning (and its
`--trace-warnings` hint) in child stderr; any other stderr line still fails the test. Child
processes are never launched with `--no-warnings`.

## Provider model versions

`ProviderDefinition.modelVersions?: Record<string, string>` maps a model name to an explicit
version, used by the canonical identity (`provider/model@version`). As of 2026-12-26, none of
the 19 providers in `~/.config/a3m-router/providers.json` declare `modelVersions`, so records
use the honest `unknown` placeholder (`provider/model@unknown`) unless the model identifier is
an immutable dated snapshot (`...-YYYY-MM-DD` / `...-YYYYMMDD`), in which case the date is the
exact version. Every attempt record also stores `modelVersionSource`
(`exact_version` | `configured_version` | `mutable_alias` | `unknown_version`); the field is
optional for backwards compatibility and older records are classified on read.

Inspect the distribution with `a3m-router memory inspect --versions`. See ADR-008.

## Schema (episodes-v1)

`requests`:

- `request_id` (PK), `idempotency_key`, `schema_version`, `timestamp`, `expires_at`,
  `retention_class`, `record_json`
- `record_json` = `RequestRecord`:
  `requestId`, `idempotencyKey`, `schemaVersion`, `taskSignature` (multidimensional,
  privacy-safe), `candidateSet` (canonical identities), `selectedCandidate` (canonical
  identity or null), `decisionPolicyVersion`, `routerVersion`, `decisionProvenance`,
  `executionContext`, `timestamp`, `retentionClass`, `expiresAt`.

`attempts`:

- `attempt_id` (PK), `request_id` (FK), `schema_version`, `candidate_id`, `timestamp`,
  `record_json`
- `record_json` = `AttemptRecord`:
  `attemptId`, `requestId`, `attemptIndex`, `candidateId` (canonical identity), `provider`,
  `model`, `modelVersion`, `parentAttemptId`, `fallbackUsed`, `transportOutcome`,
  `responseUsability`, `verification` (outcome, verifier id/version/kind/reliability, score,
  evidence status/provenance/references), `latencyMs`, `actualCost`,
  `failureClassification`, `timestamp`, `completedAt`.

`ledger_events`:

- `event_id` (PK), `request_id`, `type`, `schema_version`, `timestamp`, `record_json`
- `record_json` = the `LearningEvent` from `src/learning/eventLedger.ts`.

## Deterministic replay

Given a set of stored events, `replay(events)` reconstructs the posterior/ecology state in a
stable order (replay sorts by `(timestamp, eventId)` and dedupes by `eventId`). Stored
request/attempt records reconstruct identically from the SQLite file after a process
restart (verified by tests that close and reopen the store).
