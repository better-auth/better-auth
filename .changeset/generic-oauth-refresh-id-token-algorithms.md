---
"better-auth": patch
---

Generic OAuth providers configured with `discoveryUrl` keep accepting sign-ins after the provider starts signing ID tokens with an algorithm it newly lists in its discovery document, such as a move from ES256 to RS256. Previously, OAuth callbacks and sign-ins or account links with a client-submitted ID token failed until the app restarted.
