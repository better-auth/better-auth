---
"@better-auth/oauth-provider": patch
---

The end-session endpoint no longer redirects to the client after the user confirms logout for a request whose `id_token_hint` failed validation. The user still sees the confirmation page and then Better Auth's logged-out page, even when the request carries a `client_id` and a registered `post_logout_redirect_uri`.
