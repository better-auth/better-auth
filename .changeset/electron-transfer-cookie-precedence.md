---
"@better-auth/electron": patch
---

Direct sign-in and sign-up Electron query parameters now take precedence over an existing transfer cookie, and the transfer cookie preserves a fixed `expiresAt` deadline instead of extending it on intermediate requests.
