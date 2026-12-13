---
"@better-auth/passkey": patch
---

Set `expectedRPID` to accept passkey responses bound to an RP ID other than the `rpID` sent in the options, or to several RP IDs. Passkeys now work on Chrome extension pages, where Chrome binds the passkey to `chrome-extension://<id>` while the options must name the bare extension ID. List the extension origin in `trustedOrigins` too, or the verify request is rejected.

When a wildcard in `baseURL.allowedHosts` covers an `expectedRPID`, only origins listed exactly in `trustedOrigins` are accepted, as for `rpID`.
