---
"@better-auth/oauth-provider": minor
---

A new `logoutPage` option replaces the built-in logout confirmation page with your own. When RP-initiated logout needs the user to confirm, `/oauth2/end-session` redirects there with a signed query, and your page submits `action=confirm` to `/oauth2/end-session/confirm`.
