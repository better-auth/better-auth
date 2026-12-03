---
"@better-auth/scim": patch
---

SCIM now loads complete membership, grant, credential, and connection sets with `findAll` instead of `findMany` plus a magic row cap.
