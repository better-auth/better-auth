---
"@better-auth/oauth-provider": patch
---

HS256 ID tokens are now signed, and end-session `id_token_hint` values verified, with the full issued client secret including `prefix.clientSecret`, so relying parties can verify them with the secret they were issued.

This changes the signing key for providers that set `prefix.clientSecret`. A relying party that verifies these ID tokens with the prefix stripped must switch to the full issued secret, or its sign-ins fail after the upgrade. ID tokens issued before the upgrade no longer verify as an `id_token_hint`. Hints are not checked for expiry, so browser logouts that send one show the confirmation page until the relying party's session ends.
