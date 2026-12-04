---
"better-auth": patch
---

A failed organization invitation accept no longer leaves the invitation accepted without a membership. With a database adapter that supports transactions, the invitation is now marked accepted in the same transaction that adds the member, so a failure rolls both back.
