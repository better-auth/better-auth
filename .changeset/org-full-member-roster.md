---
"better-auth": patch
---

`getFullOrganization` returns members up to a numeric `membershipLimit` when `membersLimit` is omitted, and up to 100 when `membershipLimit` is not set. That read previously stopped at the database adapter's page size. `membersLimit: 0` returns no members, and requesting more members than `membershipLimit` no longer fails while loading their user records. A function `membershipLimit` is still enforced when members are added; this read uses the adapter page size unless `membersLimit` is passed.
