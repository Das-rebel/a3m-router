# Pi Historical Workload Inventory (PWE-1 first step)

Date: 2026-12-27 (UTC)
Data source: local `~/.pi/agent/sessions/` on this Mac (read-only)
Tools:
- `scripts/pi_session_inventory.mjs` (`npm run pi:inventory`)
- `scripts/pi_workload_taxonomy.mjs` (`npm run pi:taxonomy`)
- Tests: `tests/tools/piSessionTools.test.ts`

These tools are **read-only, standalone and optional**: the A3M gateway does not depend on
Pi's internal session format. They emit **aggregate metadata only** and never print or write
prompts, responses, tool arguments, shell output, file contents or credentials. Tool and
model names are sanitised so malformed entries cannot leak free text.

## How branches are handled

Pi stores sessions as a JSONL **tree**: each entry has `id` and `parentId`, and branching
(rewinds/retries) leaves multiple leaves in one file. Verified over all 1,725 files: the last
JSONL row is the active leaf in every file. The tools follow `parentId` from that leaf back to
the root to reconstruct the **active branch**. Aggregate numbers are reported for:

- **Active branch** — the real path the user took.
- **All persisted rows** — includes abandoned branches; useful for measuring
  experimentation spend, but NOT a count of completed tasks.

Out-of-band `type:"usage"` rows (e.g. context-prune summarizer calls) are reported
**separately** and not folded into assistant turns, so they cannot double count.

## Active-branch aggregate (1700+ sessions, snapshot at run time)

```
Session files: 1725, malformed lines: 0
Active branch: 1725 sessions, assistant turns=106538, user messages=10011, tool results=112220
Tokens (active branch): input=1557539530, output=51089750, cacheRead=12328407353, cacheWrite=29542116
Pi-reported cost: $330.65
Tool calls (active branch): 115152; tool errors: 13062; bash tool calls: 85074
Out-of-band usage rows: 10540 (cost $1.51)
Stop reasons: {"aborted":737,"toolUse":94177,"stop":5728,"error":5033,"length":863}
Message roles: toolResult=112220, assistant=106538, user=10011, system=1187, bashExecution=1
```

All persisted rows (including abandoned branches):

```
assistant=108958, toolResult=116558, user=10527, input=1623644168, output=52061432,
cacheRead=12585650863, cacheWrite=32107340, Pi-reported cost=$344.37, tool calls=119478,
tool errors=15783
```

Caveats:
- Cost is **Pi-reported**, not invoice-verified.
- `bashExecution` role is rare in this format (bash is normally recorded as a `bash` toolCall
  plus a `toolResult`), so `bash tool calls` (85,074) is the meaningful bash count.
- Counts include persisted branches only in `allPersistedRows`; active-branch numbers exclude
  abandoned branches.

## Top models (active branch, assistant turns)

| Turns | Provider/model |
|---:|---|
| 27,528 | minimax/MiniMax-M2.7 |
| 13,031 | minimax/MiniMax-M3.1-Flash |
| 5,281 | minimax/MiniMax-M3 |
| 5,158 | openrouter/openrouter/free |
| 4,367 | zai-2/glm-5.3-flash |
| 3,952 | openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free |
| 3,909 | minimax/MiniMax-M2.7-highspeed |
| 3,849 | opencode-go/subq-savant-1.4-free |
| 3,700 | opencode-go/glm-5.3-flash |
| 3,220 | zai/glm-5.1 |
| 2,499 | openrouter/baidu/ernie-5.5-flash-preview:free |
| 2,004 | zai-2/glm-5.3 |

## Top tools (active branch, tool calls)

| Calls | Tool |
|---:|---|
| 85,074 | bash |
| 6,299 | read |
| 4,663 | edit |
| 3,740 | write |
| 3,319 | context_prune |
| 2,744 | result |
| 1,271 | browser_navigate |
| 1,139 | ask_user_question |
| 873 | memory_remember |
| 640 | recall |
| 556 | agent_execute |
| 477 | Agent |

Projects (session header `cwd` basename): `Subho` 1,414; `tmp` 202; `unknown` 40;
`gemini_test` 32; `pitest` 21; `agent` 6; `prune-test` 3; plus a few single-session dirs.

## Experiment A: workload taxonomy (active branch)

Command: `npm run pi:taxonomy` (keyword classifier `pi-taxonomy-v1`; classification happens
locally). Short control replies such as "continue", "yes", "ok" are treated as continuations of
the current task family; short unmatched follow-ups (< 80 chars) are also carried to the current
family. Everything else that matches no keyword stays `other`.

Totals:
- User messages: 7,589 substantive + 2,422 control replies
- Classified share of substantive user messages: **52.9%** (`other` = 3,575 = 47.1%)
- Assistant turns: 106,538; Pi-reported cost: $330.65

| Family | User msgs | Assistant turns | Cost $ | Cost / turn | Tool calls | Tool errors | Sessions |
|---|---:|---:|---:|---:|---:|---:|---:|
| other (unmatched / free-form) | 3,575 | 43,695 | 140.34 | 0.0032 | 47,216 | 5,831 | 1,244 |
| implementation | 1,358 | 22,901 | 78.38 | 0.0034 | 25,670 | 4,370 | 264 |
| repo_exploration | 984 | 13,829 | 44.61 | 0.0032 | 14,700 | 909 | 219 |
| bug_diagnosis | 804 | 13,536 | 29.19 | 0.0022 | 14,922 | 963 | 211 |
| architecture_design | 230 | 2,862 | 6.30 | 0.0022 | 2,704 | 242 | 56 |
| operations_scripting | 207 | 2,845 | 14.75 | 0.0052 | 2,792 | 278 | 57 |
| testing_ci | 142 | 2,757 | 9.77 | 0.0035 | 3,138 | 208 | 62 |
| documentation | 149 | 2,182 | 4.97 | 0.0023 | 2,160 | 151 | 59 |
| research_analysis | 140 | 1,931 | 2.34 | 0.0012 | 1,850 | 110 | 32 |

Top models per family (full detail in the JSON output):
- `implementation`: minimax/MiniMax-M2.7 (6,202), minimax/MiniMax-M3.1-Flash (2,443), opencode-go/glm-5.3-flash (2,242)
- `repo_exploration`: minimax/MiniMax-M2.7 (4,321), minimax/MiniMax-M2.7-highspeed (2,406), minimax/MiniMax-M3.1-Flash (988)
- `bug_diagnosis`: minimax/MiniMax-M2.7 (4,379), minimax/MiniMax-M3.1-Flash (1,369), openrouter/stealth/crouton-alpha (1,046)
- `other`: minimax/MiniMax-M2.7 (8,737), minimax/MiniMax-M3.1-Flash (7,379), openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free (2,686)

### What the inventory can and cannot answer

- It **can** show that there is a large, real first-party workload (1,725 sessions, >106k
  assistant turns) with heterogeneous providers/models, tool-heavy execution, and a
  measurable share of failed/aborted turns (5,033 `error` + 737 `aborted` + 863 `length`
  assistant stop reasons on the active branch).
- It **cannot** yet answer "would a cheaper model have done equally well?". That needs the
  counterfactual replay/tournament (Experiment C), which requires repo snapshots and
  acceptance criteria per task.
- The keyword taxonomy is a first pass: 52.9% of substantive user messages matched a family;
  the rest are short conversational follow-ups or free-form tasks without keywords.

## Data hygiene notes

- No prompt content is printed or written by either tool (verified by tests with sentinel
  secrets).
- Raw session files were read locally only.
- Any future replay corpus must be local, access-controlled, and require explicit approval
  before actual prompts/repository contents are used.

---

## Privacy-safe Pi history adapter (`scripts/pi_history_adapter.mjs`, `npm run pi:adapter`)

PWE-1 deliverable 2. Standalone local tool (the gateway does not import it).

```
node scripts/pi_history_adapter.mjs \
  [--dir <sessions-dir>] [--out <observations.jsonl>] \
  [--memory-dir <a3m-memory-dir>] [--backend auto|sqlite|jsonl] \
  [--limit-sessions N] [--limit-turns N] [--summary <file.json>] [--pretty]
```

It reads only the active branch of each Pi session and maps:

- **one `workflowId` per Pi session** (`pi-<sha256(relative path)[0:16]>`) linking many
  model requests to one logical agent task;
- **one A3M `RequestRecord` + one `AttemptRecord` per assistant turn** (the natural unit
  for A3M routing): canonical candidate identity `provider/model@unknown`, task signature
  derived from the latest substantive user message, execution context with turn index,
  stop reason, tool call count, tool error count, token usage and
  `taskCompletion: "unverified"`;
- **deterministic verification** when a contract applies (JSON / tool-call envelope /
  truncation) with provenance `pi-session://contract/<name>`;
- **versioned `learning-event-v1` events** (`request_created`, `attempt_started`,
  `attempt_finished`, `response_received`, `verification_completed`) written to an A3M
  durable memory directory when `--memory-dir` is given (idempotent on re-run);
- optional privacy-safe **observations JSONL** (`pi-history-adapter-v1`) with derived
  features, hashes and aggregate counts only.

### What is never stored or printed

Prompts, model responses, hidden `thinking` blocks, tool arguments, tool results, shell
output, provider error messages, credentials. A test with sentinel secrets asserts none of
them appear in stdout, summary, observations or the memory database.

### Honest limits

- A completed model turn is **not** a completed engineering task: the adapter reports
  `workflowOutcome: "unverified"` and never infers workflow success.
- Deterministic verification checks structure only (e.g. a valid tool-call envelope), not
  whether the code changed by the tool was correct.
- Latency is approximate (delta from the previous Pi message timestamp, including tool time).
- `modelVersion` is `unknown` unless Pi recorded a version; none is invented.
- Storage size measured on a 60-session slice: 1,437 turns -> 1,437 requests, 1,437
  attempts, 6,755 events, 10.4 MB SQLite. A full-history import will be large; use
  `--limit-sessions` / `--limit-turns` or only `--out` observations if size matters.

### Validation on a 60-session real slice (temp dirs only, 2026-12-27)

```
sessionsScanned: 60
workflows: 60
turns: 1437
turnsWithVerification: 1164 (success 1163, failure 1)
transportOutcomes: { success: 1280, provider_error: 135, cancelled: 22 }
usability: { usable: 1279, empty: 1 }
toolCallsTotal: 1174, toolErrorsTotal: 204
inputTokens: 30735991, outputTokens: 437584, cacheReadTokens: 64117977, reportedCost: $0.149
observations JSONL: 1437 rows, 0 forbidden fields
durable SQLite: 1437 requests, 1437 attempts, 6755 events, 0 invalid events
replay(events): applied 2601, skipped 4154, duplicates 0, 32 quality keys, 46 transport keys
```

---

## Reproducible replay corpus (`scripts/pi_replay_corpus.mjs`, `npm run pi:corpus`)

PWE-1 deliverable 4. Metadata only; never prints or writes prompt text, command text, command output, file contents, tool arguments or tool results.

```
node scripts/pi_replay_corpus.mjs \
  [--dir <sessions>] [--home <home-dir>] [--out <corpus.jsonl>] \
  [--summary <summary.json>] [--limit-sessions N] [--pretty]
```

For each active-branch task segment (a substantive user message plus following assistant/tool
turns) it records:
- task signature (derived features + SHA-256 fingerprint),
- repository snapshot: git repository basename + commit at task time
  (`git rev-list -1 --before=<task timestamp> HEAD`),
- acceptance-command kinds detected in memory from bash tool calls
  (`tests`, `build`, `lint`, `typecheck`) and whether the last one errored,
- turn/tool/bash/tool-error counts, stop reasons, models, timestamp.

Repository resolution: use the session `cwd` if it is a real project repo root (the home
directory is explicitly rejected because it is an accidental git repo); otherwise infer the
repository from git repo paths referenced by the task's bash commands (single unambiguous
reference or a clear majority, in memory only). `repoSource` records which method was used.

Groups are **provenance candidates, not proof of clean replay**:
- `reproducible`: repo commit known AND an acceptance-command kind observed
- `partially_reproducible`: one of the two
- `observational`: neither

Explicit approval is still required before any replay uses actual prompts or repository contents;
this tool emits neither.

### Full-history summary run (2026-12-27, local)

```
sessionsScanned: 1725
tasksTotal:      7548
groups:           reproducible 306, partially_reproducible 1959, observational 5283
withRepoCommit:  2169
withAcceptance:  402
both:             306
repoSources:     session_cwd 1, inferred_from_bash 2168, none 5379
acceptanceKinds: build 254, typecheck 87, lint 43, tests 174
```

Top repositories by tasks (all have commits; reproducible count in parentheses):
`job_pipeline` 1070 (40), `omniclaw` 427 (49), `ChuckleNet` 184 (98),
`a3m-router` 115 (54), `marketic` 57 (8), `autonomous_laughter_prediction_essential` 50 (0),
`growth-workflow-os` 41 (1), `a3m-router-local` 35 (3), `quay` 33 (9), `remo-video` 22 (8),
`adaptive-memory-multi-model-router` 15 (4), `RouterArena` 13 (2).

Caveats:
- Commit at task time is inferred from timestamp (`--before`), not from Pi itself.
- Repo inference from commands is heuristic (2,168 tasks across 241+ home-cwd sessions).
- Acceptance-command detection is keyword-based (`npm test`, `vitest`, `npm run build`, `tsc`,
  `eslint`, …); it does not prove the suite actually passed or that the task succeeded.
- The corpus records a task fingerprint, not the prompt; a replay runner must request explicit
  approval before retrieving prompt text and repository contents.

---

## All-candidate model tournament (`src/benchmark/modelTournament.ts`)

PWE-1 deliverables 5–6: offline outcome-table evaluation over a common candidate pool.

API:
- `planModelTournament({tasks, candidates, repeats, holdoutFraction?, splitSeed?})` — plan only (never executes),
  returns matrix size, frozen holdout manifest/hash, candidate manifest and an estimated cost when candidate pricing is known
  (reports unknown pricing instead of guessing).
- `runModelTournament({tasks, candidates, repeats, executor, legacySelector?, constraints?, gates?})` — executes the full
  task × candidate × repeat matrix through the injected `TournamentExecutor` (no provider calls in this module), builds
  training memory ONLY from training episodes (one episode per task×repeat carrying an attempt for every candidate so no
  candidate loses evidence to deduplication), and evaluates:
  - `historical_model` (model that originally did the task, when recorded),
  - `global_baseline` (best single candidate on training only),
  - `legacy_a3m` (optional legacy selector),
  - `structured_memory` and `hybrid_memory` (Phase 4 challenger with structured-only vs full retrieval),
  - `oracle` (best observed candidate per task; upper-bound reference only, never deployable).
- `evaluateTournamentGates(result, gates)` with defaults: ≥20 holdout tasks, memory verified success ≥ 0.5,
  lift over global baseline ≥ 0, lift over historical model ≥ 0, cost per verified success ≤ 1.25× global baseline,
  oracle gap ≤ 0.35. Verdicts: `pass` / `fail` / `insufficient_evidence`; `canaryAllowed` only on pass,
  `activationAllowed` is **always false**.

Honest semantics:
- transport failure = observed failure; unverified transport success = **unobserved**, never failure;
- every compared policy uses the same per-task candidate pool;
- best-single and memory memory use training split only; oracle is reference only;
- the executor is injected: this module contains no live model calls and production routing is untouched.

Validation: `test/modelTournament.test.ts` (12 tests) — plan/cost/manifest, outcome truth table, full matrix execution,
determinism, executor-error handling, unverified handling, unavailable historical baseline, gate pass/fail/insufficient
and report formatting.

---

## Incremental Pi → A3M feedback loop (`scripts/pi_feedback_import.mjs`, `npm run pi:import`)

PWE-1 deliverable 7. Thin, standalone wrapper around the privacy-safe adapter:

```
node scripts/pi_feedback_import.mjs --memory-dir <a3m-memory-dir> \
  [--dir <pi-sessions>] [--backend auto|sqlite|jsonl] [--watermark <file>] \
  [--limit-sessions N] [--limit-turns N] [--force] [--summary <file>] \
  [--json] [--pretty]
npm run pi:import -- --memory-dir ~/.a3m-router/memory
```

Behaviour:
- Requires an explicit `--memory-dir` (or `A3M_MEMORY_DIR`); refuses to guess, because a
  first full-history import can be large (measured: ~7.4 KB per assistant turn in SQLite).
- Writes one A3M request + attempt + versioned events per assistant turn, grouped by a
  per-session `workflowId` (`pi-<sha256(relative path)[0:16]>`), using the adapter's
  deterministic request/attempt/event ids.
- Maintains a watermark at `<memory-dir>/pi-feedback-watermark.json` mapping each workflow id
  to the session file's `size` + `mtimeMs`. Unchanged sessions are skipped; new or modified
  sessions are re-processed. Re-running is idempotent even if the watermark is lost or
  `--force` is used (deterministic ids + PRIMARY KEY constraints).
- `--limit-sessions N` bounds how many new/changed sessions one run will process (useful for
  a cron/LaunchAgent or first backfill).
- Never stores prompts, responses, thinking blocks, tool arguments, tool results, shell
  output or error messages. Outcomes remain `unverified` (no workflow success is inferred).

### Measured validation (temp memory directory, 2026-12-27)

```
# run 1
node scripts/pi_feedback_import.mjs --memory-dir /tmp/pi_feedback_mem --backend sqlite --limit-sessions 25
  sessionsProcessed: 25, sessionsSkippedUnchanged: 0, turnsImported: 1358,
  turnsWithVerification: 1156,
  durableMemory: { requests: 1358, attempts: 1358, events: 6490, storeKind: "sqlite" }

# run 2 (same command)
  sessionsProcessed: 25, sessionsSkippedUnchanged: 25, turnsImported: 59,
  durableMemory: { requests: 1417, attempts: 1417, events: 6689, storeKind: "sqlite" }
```
Run 2 proves unchanged sessions are skipped while the next unwatermarked sessions are
imported incrementally.

Tests: `tests/tools/piFeedbackImport.test.ts` (2 tests) — explicit memory dir required,
watermark skip on re-run, append-only change imports only the changed session, `--force`
stays idempotent, durable SQLite events all validate and contain no sentinel secrets, and
no secrets appear in stdout/summary/watermark.

---

## Corpus -> tournament bridge (`src/benchmark/corpusTournament.ts`, `scripts/pi_corpus_to_tournament.mjs`)

Converts the privacy-safe replay corpus (deliverable 4) into an all-candidate tournament bundle
(deliverable 5): tasks, candidate fleet and a `planModelTournament` plan (no execution).

```
node scripts/pi_corpus_to_tournament.mjs --corpus <corpus.jsonl> \
  [--candidates <candidates.json>] [--groups reproducible] [--repeats 3] [--max-tasks N] \
  [--out-tasks <tasks.jsonl>] [--out-candidates <candidates.json>] [--out-plan <plan.json>]
```

Mapping:
- Tasks keep only derived task-signature features (intent, language, niche, complexity, risk,
  context size, output contract, tools, execution mode, SHA-256 fingerprint), `repoCommit`,
  `acceptanceKinds` and timestamps. Extra fields such as prompt/content are never copied.
- Candidate fleet is derived from `models` keys in the corpus as canonical
  `provider/model@unknown`, or supplied from an explicit candidate catalog (which may carry real
  model versions and pricing).
- `historicalCandidateId` is the task's most-used observed model mapped to the candidate fleet.
- Numeric epoch-ms Pi timestamps are normalised to ISO strings.

### Measured run on the full local corpus (2026-12-27, metadata only)

```
corpusRecords: 7556 (malformed: 0)
groups: ["reproducible"]
tasks: 315
candidates: 71 (derived from observed model keys; version unknown; no pricing)
plan:
  totalRuns: 67095            (315 tasks x 71 candidates x 3 repeats)
  trainingTasks: 189
  holdoutTasks: 126
  holdoutHash: 9f8bd922283279aa332c3e8444165aff26b1c24093f9ab055f4458bd2f7865db
  estimatedCostUsd: null     (pricing unknown for all 71 derived candidates — reported, not guessed)
tasksWithHistoricalModel: 315
```

The bundle is ready for `runModelTournament` once a live executor and prompt/repository replay
approval are available. No model calls were made.

Tests: `test/corpusTournament.test.ts` (5 tests) — group filtering, candidate derivation,
explicit catalog versions/pricing, historical-model mapping, signature reconstruction,
order independence, malformed keys, empty corpus and numeric-timestamp normalisation.
