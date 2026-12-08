---
"@better-auth/passkey": patch
---

Set `expectedRPID` to accept passkey responses bound to an RP ID other than the `rpID` sent in the options, or to several RP IDs. Passkeys now work on Chrome extension pages, where Chrome binds the passkey to `chrome-extension://<id>` while the options must name the bare extension ID.

When a wildcard in `baseURL.allowedHosts` covers an `expectedRPID`, only an exactly trusted origin is accepted, as for `rpID`. Wildcard detection in `baseURL.allowedHosts` now also ignores case and a trailing dot in the RP ID and the host pattern, so such configurations may now reject a sibling origin that `trustedOrigins` does not list exactly.
