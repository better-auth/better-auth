---
"@better-auth/passkey": patch
---

Passkeys saved without transports no longer advertise a blank transport hint. An empty stored list was sent as `[""]`, which can hide the credential from the browser. Known transports are still passed through.
