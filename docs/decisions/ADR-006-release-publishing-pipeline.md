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
stored in the repository secret answers `E404`. npm's current policy also deprecates direct
publishing with long-lived bypass-2FA tokens.

**Amendment (2026-12-31): publishing uses npm Trusted Publishing (GitHub Actions OIDC).**
PR #81 replaced the stored `npm_token` secret with OIDC Trusted Publishing in
`.github/workflows/npm-publish.yml` (and `.github/workflows/dist-tag-fix.yml`):

- `permissions: contents: read` + `id-token: write`;
- triggers on `release: published` and `workflow_dispatch`;
- upgrades to npm >= 11.5.1 (`npm install -g npm@11`, because Node 22 ships npm 10.x),
  the npm minimum for Trusted Publishing;
- `NODE_AUTH_TOKEN` / the `npm_token` secret is **no longer used** — no long-lived npm
  credential is stored in the repository.

The npm-side Trusted Publisher entry (npmjs.com -> package settings -> Trusted publishing:
GitHub Actions / `Das-rebel` / `a3m-router` / workflow `npm-publish.yml`, allowed actions
`npm publish` and `npm dist-tag`) still has to be created by the account owner while logged in.
As of 2026-12-31 the npm registry still serves 2.17.0 while `package.json` is 2.19.0.

## Decision

- **All publish workflows run on Node 22**, matching `ci.yml`'s `env.NODE_VERSION`, so the test
  gate in the publish path is the same gate that passes in CI.
- **`npm-publish.yml` accepts `workflow_dispatch`**, so a version that failed to publish can be
  republished without recreating the release.
- **npm publishing happens from CI using GitHub Actions OIDC Trusted Publishing**, not from a
  developer machine and without a stored long-lived npm token. A local publish is not a supported
  path.
- **The trusted publisher identity is configured on npmjs.com by the account owner** (GitHub
  Actions; owner `Das-rebel`; repository `a3m-router`; workflow filename `npm-publish.yml`;
  allowed actions `npm publish` and `npm dist-tag`).
- `main` is protected: every change reaches it through a pull request with required status
  checks.

## Consequences

- The publish path is reproducible from the same commit the release points at.
- A failed publish is recoverable without touching the release.
- No long-lived npm token exists in the repository; the OIDC token is short-lived and scoped to
  the workflow run.
- Version numbers cannot be reused once published, so a version bumped but never published (2.18.0)
  must not be assumed to be released. npm still serves 2.17.0 until the Trusted Publisher entry is
  created and the workflow is dispatched.

## Non-goals

- Automating npm Trusted Publisher configuration. The entry must be created by the account owner.
- Changing the release-notes format or the versioning scheme.
