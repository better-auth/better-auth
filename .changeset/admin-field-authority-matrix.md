---
"better-auth": patch
---

The admin `createUser` and `updateUser` endpoints now apply the same field permissions to signed-in callers. Fields owned by another plugin, such as `twoFactorEnabled` and `stripeCustomerId`, are rejected for every role. Before, a role with only `user:create` or `user:update` could set them, and `createUser` also let it set `emailVerified: true`, phone fields, or an id from `adminUserIds`.

`createUser` now needs `user:set-email` for `emailVerified: true` and `user:set-phone` for `phoneNumber` or `phoneNumberVerified`, matching `updateUser`. Both endpoints reject a malformed `banned`, `banReason`, or `banExpires` value and store `banExpires` as a date.

The same rules apply to fields added or changed by `databaseHooks.user.create.before` and `databaseHooks.user.update.before` during these calls. A hook that assigns a role, verifies an email, or bans a user now needs the caller to hold the matching permission.

Server calls to `auth.api.createUser` without headers keep full authority. Admins who cleared `twoFactorEnabled` through `updateUser` to unlock a user need to do that from trusted server code, for example with `internalAdapter.updateUser`.
