---
"better-auth": patch
---

With a database adapter that supports transactions, a failed organization invitation accept no longer leaves the invitation accepted without a membership: the invitation is marked accepted in the same transaction that adds the member, so a failure rolls both back. Adapters without transactions reset the invitation to pending after a failure, as before.
