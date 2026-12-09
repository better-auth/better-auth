---
"@better-auth/oauth-provider": patch
---

When signing in resumes an authorization request, `signup.shouldRedirect` and `postLogin.shouldRedirect` now receive `headers` for the session that just signed in. Before, those headers carried the previous session or none, so `auth.api` calls made with them failed or returned the previous user's data.
