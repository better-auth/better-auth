# Security first in auth flows

Prioritize correctness and security in authentication, session, token, and cookie handling over style. Flag missing or weakened validation on security boundaries, auth bypasses, token or session leakage, and unsafe cookie attributes with high priority. On stable (`main`) patch PRs, do not ask to tighten previously accepted inputs or fallbacks when doing so would break existing callers without a migration.

# Response boundaries, adapters, and runtime isolation

- Flag external endpoints or plugin-synthesized sessions that return raw records without applying `returned: false` output filtering, and flag stripping `returned: false` inside internal adapters where hooks or server checks need the stored record.
- Flag `findMany` calls without an explicit `limit` where silent truncation at the default 100-row cap breaks correctness or security.
- Flag cross-request shared promises, in-memory request locks, or module-scope I/O that can hang or fail on Cloudflare Workers.

# Patch scope and branch targeting

- Flag unrelated refactors or pre-existing adjacent fixes bundled into a bug-fix PR; prefer deferring pre-existing defects to a follow-up.
- Flag new database-adapter contract methods, new public modules, or breaking behavior changes targeting `main` instead of `next`.

# Documentation and tests

- Flag user documentation and public JSDoc that narrate internal helper names, cache invalidation steps, or control flow instead of caller-observable behavior, defaults, and safety caveats.
- Flag duplicate documentation pages or per-framework matrices that restate an existing canonical page.
- Flag standalone `createAuthClient()` calls in server or integration tests (use `getTestInstance()`); isolated client unit tests may construct a client directly.
- Flag `@see` comments in tests that reference pull requests, review comments, or Better Auth's own docs instead of GitHub issues, security advisories, or external specifications.
- Flag regression tests that do not exercise the behavior or stage they claim to test.
