---
"better-auth": patch
---

`getFullOrganization` uses `membershipLimit` as the default number of members to return when `membersLimit` is omitted. That read previously stopped at the database adapter's page size, so raising `membershipLimit` still hid members past that page.
