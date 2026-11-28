# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-11-28

### Added

- The npm package's `llms.txt` and README tell coding agents that the docs are
  bundled at `node_modules/@vllnt/convex-quota/docs/` (with `README.md`,
  `CHANGELOG.md` and `llms.txt` in the package root) and match the installed
  version. `llms.txt` links shipped files with relative paths and adds an
  Ecosystem link; the README adds Related packages. `docs/API.md` lists the
  package entry points and exported types.
- `pnpm check:pack` fails when a required file is missing from the tarball or a
  relative `llms.txt` link does not resolve inside it.
- The README is rewritten for coding agents: install and a quick start first, an
  API table linked to `docs/API.md`, common tasks, an errors-and-fixes table for
  every `ConvexError` code, limits and gotchas, and compatibility. `docs/API.md`
  documents every public export with its signature, defaults, result shape and
  error codes; `llms.txt` carries the same summary and ends with an Ecosystem
  block.
- Every public export and `Quota` method has a TSDoc summary.
- `pnpm lint` runs `pnpm check:docs`, and `pnpm check:pack` type-checks the
  TypeScript examples in the README and `docs/API.md` against the packed
  package.

### Changed

- `homepage` points to https://oss.vllnt.com/packages/convex-quota.
- The `package.json` description and keywords name the problem and the stack
  (Convex, TypeScript, quota, allowance, reset windows).
- Every push to `main` publishes a `canary`, with no repository-variable gate.
- `refund` skips the write when the allowance's `used` would not change (already
  zero), so a no-op refund no longer re-runs `remaining` subscribers.
- Internal: CI and Publish set up pnpm through Corepack instead of a third-party
  action, the privacy guard pins checkout and setup-node to commits, only
  pull-request CI runs cancel superseded runs, no bot proposes dependency
  updates, a test pins the Monday-start week bounds, and tests cover every
  public function's documented behaviour and failure path, including the exact
  error messages and the `eraseSubject` batch default and cap.

## [0.1.0] - 2026-11-23

First stable release.

### Added

- `Quota` client with `consume`, `remaining`, `refund` and `eraseSubject`
  (batched, reschedules until clean). `consume` returns
  `{ allowed, used, remaining, limit, periodKey, resetsAt }`, `remaining` the
  same without `allowed`, `refund` `{ refunded, used, remaining }`, and
  `eraseSubject` the number of rows deleted in that pass.
- Window kinds: calendar (`day` / `week` / `month` in an IANA timezone, Monday
  or Sunday week start), rolling (starts at the first allowed consume) and
  epoch. Time is read on the server. Skipped and repeated civil midnights
  resolve deterministically.
- A fixed window policy per `(scope, subjectRef, key)`; changing it throws
  `POLICY_MISMATCH`. The limit may change without resetting usage.
- Fail-closed input validation with `ConvexError` codes: `INVALID_REF`,
  `INVALID_LIMIT`, `INVALID_AMOUNT`, `INVALID_DURATION`, `INVALID_TIME_ZONE`,
  `INVALID_BATCH`. Refs and scopes are 1..256 UTF-16 code units; limits, amounts
  and durations are positive safe integers.
- `refund` only applies to the stored, unexpired period; otherwise it returns
  `refunded: false`.
- `@vllnt/convex-quota/test` registers the component with `convex-test`; the
  consuming app needs `convex-test` and `vitest`. It type-checks under both
  `bundler` and `nodenext` module resolution.
- Multiple named mounts and runtime scopes.

### Notes

- `consume` and `refund` are not idempotent. See the README host rules.
- Releases are published only from `v*.*.*` tags through npm trusted publishing
  with provenance. Builds from `main` use the `canary` dist-tag.
