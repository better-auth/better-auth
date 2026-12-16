---
"@better-auth/oauth-provider": patch
---

Confirming an RP-initiated logout in Chromium-based browsers now follows the redirect to the client's registered `post_logout_redirect_uri`, including any redirect the client makes after it. The confirmation page no longer sends a `form-action` Content-Security-Policy directive, which those browsers also applied to the redirects after the form submission and used to block them.
