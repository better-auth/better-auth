---
"@better-auth/oauth-provider": patch
---

Registering a web client with a loopback or `http:` redirect URI now returns an error that says why it was rejected and points to `allowInsecureRedirectUri` for http development origins. The old message said web clients may use loopback hosts, but by default they cannot.
