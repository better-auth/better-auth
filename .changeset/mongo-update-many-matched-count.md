---
"@better-auth/mongo-adapter": patch
---

`updateMany` on MongoDB now returns the number of matched documents, like the other adapters. It used to return 0 when the matched documents already held the new values.
