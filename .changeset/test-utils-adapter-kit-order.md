---
"@better-auth/test-utils": patch
---

The adapter test kit now always runs its own tests in file order. Projects that shuffle their tests (for example with Vitest's `--sequence.shuffle`) no longer see dozens of the kit's tests fail, and their other tests still shuffle.
