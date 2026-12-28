# ADR-006: Publish from CI on Node 22 with a re-triggerable workflow

- Status: **Accepted**
- Date: 2026-12-28
- Evidence: `.github/workflows/npm-publish.yml`, `.github/workflows/dist-tag-fix.yml`,
  `.github/workflows/tmlpd-publish.yml`

## Context

Releasing A3M exposed two operational traps that cost a full release cycle.

**1. The publish workflow ran on a Node version the toolchain does not support.** The workflow
pinned `node-version: 20`, but Vitest's reporter uses `Map.groupBy`, which requires Node 21+. The
test gate therefore failed with `TypeError: Map.groupBy is not a function` before publishing
could start, on a head that had already been tagged and released. The passing CI workflow used
Node 22, so the failure was invisible until the release ran.

**2. A release event cannot be replayed.** The workflow triggered on `release: created`. Once a
release exists, the event cannot be fired again, so a version that failed to publish could only
be retried by deleting and recreating the release — destructive, and it loses the release
metadata.

Separately, npm's policy means a web-login session token cannot publish at all: the registry
answers `E403` and asks for a granular access token with 2FA bypass, and the legacy token
stored in the repository secret answers `E404`. Publishing requires an **Automation** token with
the package in scope.

## Decision

- **All publish workflows run on Node 22**, matching `ci.yml`'s `env.NODE_VERSION`, so the test
  gate in the publish path is the same gate that passes in CI.
- **`npm-publish.yml` accepts `workflow_dispatch`**, so a version that failed to publish can be
  republished without recreating the release.
- **npm publishing happens from CI** using the repository secret, not from a developer machine.
  A local publish is not a supported path.
- `main` is protected: every change reaches it through a pull request with required status
  checks.

## Consequences

- The publish path is reproducible from the same commit the release points at.
- A failed publish is recoverable without touching the release.
- The npm credential requirement is recorded so it is not rediscovered at release time: the
  repository secret must hold an Automation token for `adaptive-memory-multi-model-router`.
- Version numbers cannot be reused once published, so a version bumped but never published (2.18.0)
  must not be assumed to be released.

## Non-goals

- Automating npm credential creation. A token must be created by the account owner.
- Changing the release-notes format or the versioning scheme.
