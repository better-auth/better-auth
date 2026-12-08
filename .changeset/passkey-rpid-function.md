---
"@better-auth/passkey": patch
---

Pass functions as `rpID` and `expectedRPID` to serve several relying parties from one server, such as a website and a Chrome extension. `rpID` chooses the RP ID for each options request, and verification checks the RP ID stored with that challenge. `expectedRPID` maps the issued RP ID to the RP IDs its response may be bound to. The new `allowedRPIDs` option is required with either function and lists every value they may return. The plugin rejects any other value.
