---
"better-auth": patch
---

Adding an organization member with a `teamId` via `addMember` now completes team capacity checks and team admission before creating the organization member record, undoing only team seats acquired by that attempt if membership creation fails.
