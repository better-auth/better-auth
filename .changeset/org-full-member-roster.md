---
"better-auth": patch
---

`getFullOrganization` returns members up to a numeric `membershipLimit` when `membersLimit` is omitted, and up to 100 when `membershipLimit` is not set or is not a positive number. `membershipLimit: Infinity` returns every current member. That read previously stopped at the database adapter's page size. `membersLimit: 0` previously returned every member on adapters that ignore a zero limit; it now returns no members. Requesting more members than `membershipLimit` no longer fails while loading their user records. A function `membershipLimit` is still enforced when members are added; this read uses the adapter page size unless `membersLimit` is passed.
