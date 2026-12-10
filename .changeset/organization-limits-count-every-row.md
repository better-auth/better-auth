---
"better-auth": patch
---

`organizationLimit`, `maximumTeams`, and `invitationLimit` now count every matching row instead of stopping at `advanced.database.defaultFindManyLimit` (100 by default), so the limits are enforced in large organizations.
