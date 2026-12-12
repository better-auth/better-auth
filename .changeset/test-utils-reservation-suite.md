---
"@better-auth/test-utils": patch
---

Adds `reservationTestSuite()` to `@better-auth/test-utils/adapter`. It checks that an adapter lets only one of several concurrent `create` calls insert the same unique value.
