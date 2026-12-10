---
"@better-auth/oauth-provider": patch
---

HS256 ID tokens are now signed, and end-session `id_token_hint` values verified, with the full issued client secret including `prefix.clientSecret`, so relying parties can verify them with the secret they were issued.

ID token hints issued before the upgrade by providers with a prefix no longer verify; browser logouts fall back to the confirmation page.
