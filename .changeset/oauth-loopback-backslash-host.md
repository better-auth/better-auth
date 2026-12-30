---
"@better-auth/oauth-provider": patch
---

Client registration now rejects an `http:` redirect URI such as `http://evil.com\@localhost/cb`, which looks like an exact loopback host but which a browser sends to `evil.com`. Such a URI was stored before, though authorization still refused to redirect to it.
