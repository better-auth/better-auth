---
"@better-auth/oauth-provider": patch
---

`postLogin.shouldRedirect` is now re-evaluated on every `/oauth2/continue` and `/oauth2/consent` continuation (with `isContinuation: true` for the same session) before consent is saved or an authorization code is issued. Custom `shouldRedirect` handlers should check `isContinuation` alongside current session state so completed selections proceed without redirecting again.
