---
"better-auth": patch
---

Adding an organization member with a team now reserves capacity before creating the membership. When two admissions compete for the same member, a failed member insert releases its reservation and preserves the successful admission’s team grant. A direct team addition rolls back its new grant if it detects that the organization membership was removed or replaced. If multiple organization memberships share the latest creation time, adding the user to a team returns a conflict until the duplicate is resolved.
