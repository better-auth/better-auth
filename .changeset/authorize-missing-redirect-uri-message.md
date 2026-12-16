---
"@better-auth/oauth-provider": patch
---

An authorization request without `redirect_uri` now shows "redirect_uri is required" on the error page instead of "invalid redirect uri". The error code stays `invalid_redirect`, and the provider still does not redirect to the client.
