---
"@better-auth/passkey": minor
---

Signed-in users now need a fresh session to add a passkey when `registration.requireSession` is `false`, as they already did by default. A session older than `session.freshAge` gets a 403 `SESSION_NOT_FRESH` error, so ask the user to sign in again. Registration without a session still uses `resolveUser`.
