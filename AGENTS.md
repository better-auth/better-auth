# Better Auth Development Guide

This is the Better Auth repository - a comprehensive authentication framework for TypeScript, designed to be runtime and framework-agnostic.

## Project Structure

- `packages/better-auth` - Main authentication library
- `packages/core` - Shared core types and utilities
- `packages/cli` - CLI tool
- `packages/*` - Database adapters, plugins, integrations
- `docs/` - Documentation site (Next.js + Fumadocs), content in `docs/content/docs/`
- `test/` - Shared test workspace
- `e2e/` - End-to-end tests (smoke, adapter, integration)
- `demo/` - Example apps

## Commands

- ALWAYS use `pnpm` (never npm, yarn, or bun)
- NEVER run `pnpm test` (runs all packages). Use `vitest path/to/test -t <pattern>`
- Type check: `pnpm typecheck`
- After changing a dependency version in `package.json` or `pnpm-workspace.yaml`, run `pnpm install --lockfile-only` from the affected workspace root to avoid unrelated lockfile updates. Verify with `pnpm install --frozen-lockfile`. Nested `demo/*` workspaces have separate lockfiles.
- Formatting/linting runs automatically on commit (Lefthook + Biome). No need to run manually.

## Writing Code

- Must work across Node.js, Bun, Deno, and Cloudflare Workers. Avoid runtime-specific APIs, module-scope I/O, and awaiting promises started by another request.
- Biome (tabs for code, 2 spaces for JSON)
- NEVER use `any`. NEVER use classes.
- Use `Uint8Array` instead of `Buffer` (except in tests)
- Import zod as `import * as z from "zod"`
- Use `import type` for type-only imports
- Use `node:` protocol for Node.js built-ins (e.g. `node:crypto`)
- JSDoc comments for public APIs
- The Better Auth CLI package was renamed from `@better-auth/cli` to `auth`. Use `npx auth@latest` in docs and user-facing messages, while preserving historical references in changelogs and explanations of the rename.
- Plugins should be as independent as possible. Solve plugin behavior inside the owning plugin and database dialect quirks inside the owning adapter; avoid expanding shared core plugin types (`BetterAuthPlugin`) without prior discussion.
- Filter schema fields marked `returned: false` at the external response boundary (including plugin-synthesized sessions), never inside internal adapters where hooks and server checks need the full stored record.
- Avoid redundant validation for conditions the underlying platform API or vetted library already enforces; add checks where Better Auth defines a stricter contract.
- Avoid mutating caller-supplied option objects or shared module-level plugin schemas in place.

### URL Composition

- When appending a path to an absolute or root-relative URL, use `appendURLPath` from `@better-auth/core/utils/url`.
- When appending raw dynamic segments, use `appendURLSegments` so each value is encoded separately.
- When appending query parameters to callback or redirect URLs, use `appendQueryParams` from `@better-auth/core/utils/url`. Keep origin and trust validation separate.

```ts
const params = new URLSearchParams({ error });
const redirectURL = appendQueryParams(errorURL, params);

throw ctx.redirect(redirectURL);
```

### Placeholder Emails

`User.email` is currently required and unique, which is a limitation of the current architecture.

When a flow must synthesize an email, use `createPlaceholderEmail` with a stable identifier and namespace. Keep placeholder emails unverified, and preserve flows that delegate generation to user code.

## Issue Triage and Architecture

- A reproducible error is not automatically a bug. First prove the behavior violates Better Auth's documented contract, TypeScript contract, or established runtime semantics.
- Before changing public API behavior, check existing docs, generated/inferred types, endpoint metadata, release history, and git history for the relevant code path. Treat long-standing metadata such as `requireHeaders`, `requireRequest`, endpoint method, schema, and middleware as part of the API contract.
- For regression claims, compare the exact reported versions or tags. If the behavior existed before the claimed version, classify it as expected behavior, documentation gap, or integration misuse unless another contract proves otherwise.
- When entry points, defaults, or previously stored records give different results, check the affected cases against the same public contract.
- Distinguish invalid usage from valid empty state. Example: a server session check without request headers is invalid usage; a server session check with headers but no session cookie is a valid request that returns `null`.
- Do not weaken TypeScript guidance to make runtime behavior more permissive unless that is the explicit architectural decision. Optional input types can hide integration bugs from users and agents.
- Prefer docs or clearer error messages over API-contract changes when the current behavior is intentional but confusing.
- When reviewing or patching external issue PRs, validate both the issue and the proposed fix against the surrounding contract before improving the PR. If the PR changes a long-standing contract, call that out before pushing changes.
- Keep bug-fix PRs tightly scoped to the reported defect. Preserve previously accepted inputs, config fallbacks, and stored formats on `main`; defer pre-existing adjacent defects to a follow-up instead of widening a patch.
- Account for adapter defaults and storage modes: pass an explicit `limit` or scoped query rather than relying on the default `findMany` cap when all matches matter, and do not assume `secondaryStorage` provides transactions, atomic compare-and-set, or database session hooks.

## Testing

- Most tests use Vitest; some under `e2e/` use Playwright
- Use `getTestInstance()` from `better-auth/test`. It returns `{ client, auth, sessionSetter, ... }`
- Pass client plugins via `clientOptions.plugins`
- NEVER create separate clients with `createAuthClient()` in server or integration tests (isolated client unit tests may construct a client directly)
- Default test DB is SQLite in-memory; use `testWith` for other databases
- Adapter tests need Docker: `docker compose up -d`
- In every regression test, assert an outcome that shows the test exercised the behavior it names. In a multi-stage flow, satisfy earlier checks and use a response detail or stored value specific to the stage under test.
- Regression tests: use `@see` only for GitHub issues, security advisories, or external specifications that match the assertion. Never reference pull requests, review comments, or Better Auth's own documentation pages:
  ```typescript
  /**
   * @see https://github.com/better-auth/better-auth/issues/{issue_number}
   */
  it("should handle the previously broken behavior", async () => {
    // ...
  });
  ```
- Put a shared `@see` above a focused `describe()` when multiple regression tests share the same reference. For a standalone regression test, put it above `it()`.

## Important Development Notes

- Bug fixes and new features MUST include tests
  - For bug fixes: after confirming the reproducible behavior violates the intended contract, write a failing test first, then implement the fix
- Update docs (`docs/content/docs/`) when changing public API. Describe caller-observable behavior, defaults, and security caveats concisely; omit internal helper names and implementation control flow, and update or link the canonical page instead of duplicating it.
- Ensure `pnpm typecheck` passes before finishing
- DO NOT COMMIT unless the user explicitly asks
- Conventional Commits: `feat(scope):`, `fix(scope):`, `docs:`, `chore:`. Use `!` for breaking changes (e.g. `feat(auth)!:`)
- Follow [Branch Targeting](CONTRIBUTING.md#branch-targeting) for the PR base and [Changesets](CONTRIBUTING.md#changesets) for the release impact.
- Write one changeset per user-visible change. A PR that fixes several things adds several changesets, and each becomes its own release-note entry. Start each with a one-sentence summary of what changed for users. Omit changesets for docs-only, test-only, or internal chore PRs (PRs touching `packages/**` without a changeset need the `skip-changeset` label for CI), and fold follow-ups into an existing unreleased changeset for the same feature when appropriate.
- When review grows a PR's scope, update its title and changesets to match the final change. Release notes pair each changeset with the title of the PR that added it. A changeset with no PR, such as one committed directly, is titled from its own first line.
