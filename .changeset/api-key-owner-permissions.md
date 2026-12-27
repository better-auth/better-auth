---
"@better-auth/api-key": minor
---

Allow server-side creation and updates of user-owned API keys with `permissions: "owner"` so `verifyApiKey` evaluates the owner's current application permissions (via the `admin` plugin or an optional `permissions.resolveOwnerPermissions` handler) without requiring a session.
