---
"@better-auth/core": patch
---

Leave the mapped Cloudflare user `name` empty instead of falling back to `profile.email` when both `first_name` and `last_name` are absent. Existing rows are unchanged on regular sign-in unless `overrideUserInfoOnSignIn` is enabled, and account linking can also update them when `account.accountLinking.updateUserInfoOnLink` is enabled.
