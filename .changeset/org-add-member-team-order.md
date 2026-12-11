---
"better-auth": patch
---

Adding an organization member with a team now reserves capacity before creating the membership. When two admissions compete for the same member, a failed member insert releases its reservation and preserves the successful admission’s team grant.
