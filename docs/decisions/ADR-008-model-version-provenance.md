# ADR-008: Model-version provenance is explicit, classified and never inferred

- Status: **Accepted**
- Date: 2026-12-29
- Informs: [ADR-001](ADR-001-experience-driven-router.md), [ADR-004](ADR-004-fingerprint-is-request-identity.md)
- Evidence: `src/identity/modelVersionProvenance.ts`, `tests/identity/modelVersionProvenance.test.ts`, `tests/tools/memoryInspectCli.test.ts`

## Context

A3M's evidence is filed under the canonical candidate identity
`provider/model@modelVersion`. Until now, `modelVersion` came only from an optional
`provider.modelVersions[model]` entry and was otherwise the `unknown` placeholder. The
audit of the V4 implementation found that **none** of the 19 locally inspected provider
configurations declared `modelVersions`, so every gateway record used `@unknown` — the
version-aware memory thesis was not realised, and a model update could change behaviour
without the evidence system being able to tell.

Two further problems were visible in the code:

- The immutable, dated identifiers that many providers expose (e.g. `gpt-4o-2024-08-06`,
  `claude-sonnet-4-20250514`, `anthropic.claude-3-5-sonnet-20241022`) were ignored.
- There was no distinction between a version that is genuinely unknown and a model name that
  is a **mutable alias** whose target the provider may repoint at any time.

## Decision

**A version is recorded with its provenance, and a provenance class is never conflated with
another.** Four classes are distinguished:

| Source | Meaning | Example evidence |
|---|---|---|
| `exact_version` | provider metadata, an explicit immutable model identifier, or a documented provider response | `provider-metadata`, `immutable-model-identifier` |
| `configured_version` | an explicit deployment pin in `provider.modelVersions` | `provider.modelVersions` |
| `mutable_alias` | a model alias whose target can change | `mutable-model-alias` |
| `unknown_version` | no evidence at all | `null` |

Resolution order, most trustworthy first: runtime exact version from the provider →
configured `provider.modelVersions` → immutable dated model identifier → mutable alias →
unknown.

Rules:

1. **Never infer a version from a marketing name, an arbitrary timestamp or a mutable alias.**
2. Only two dated snapshot shapes are recognised as immutable: `...-YYYY-MM-DD` and
   `...-YYYYMMDD` (including provider-prefixed forms such as `anthropic.claude-3-5-sonnet-20241022`).
   A year alone (`-2024`), a `-latest`/`-preview` alias and a marketing name are never
   treated as a version.
3. **Unknown stays unknown.** A mutable alias keeps the `unknown` placeholder in the
   identity; the alias is recorded, but no version is invented.
4. **Isolation.** Different exact versions produce different candidate identities
   (`openai/gpt-4o@2024-08-06` vs `openai/gpt-4o@2024-11-20`), so evidence for one exact
   model version cannot contaminate another's capability estimate. A mutable alias never
   inherits an exact version's identity.
5. **Historical provenance is preserved.** An attempt recorded while a model was an unresolved
   alias keeps `mutable_alias`/`unknown`; a later attempt after the version becomes known gets
   `configured_version`/`exact_version`. Existing records are not rewritten.
6. **Diagnostics are inspectable**: `a3m-router memory inspect --versions` reports the count
   and fraction of attempt records in each provenance class. The "concrete-version fraction"
   counts only `exact_version + configured_version`; unknown and mutable alias are **not**
   counted, and the CLI prints that definition next to the number.
7. **Backwards compatibility**: `modelVersionSource` is optional on `LearningEvent` and
   `AttemptRecord`. Records written before it existed still validate, and readers classify
   them with `classifyExistingModelVersion(model, modelVersion)`.
8. Provider-specific parsing is added only where the provider actually documents an exact
   version; nothing is fabricated for providers that do not expose one.

## Consequences

- Dated model identifiers now yield `exact_version` evidence automatically; a
  `provider.modelVersions` pin yields `configured_version`; everything else is honestly
  labelled a mutable alias or unknown.
- The memory store records the provenance on request-scoped events
  (`attempt_started`, `response_received`, `attempt_finished`, `verification_completed`) and
  on attempt records.
- The concrete-version fraction is expected to be low until provider configurations pin
  versions or providers return exact ones. That is the honest number, not a target to inflate.
- No change to production selection: the legacy selector remains the default.

## Non-goals

- Changing `provider.modelVersions` configuration for any provider.
- Inferring versions from marketing names, aliases or timestamps.
- Enabling learned selection.
