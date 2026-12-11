---
"@better-auth/electron": patch
---

`/electron/token` now preserves the source session's `createdAt` timestamp and caps the initial transferred session and cookie expiry at the source session's `expiresAt`. `/electron/transfer-user` now validates an authoritative session via `sensitiveSessionMiddleware`, and both routes send `Cache-Control: no-store`.
