---
"better-auth": patch
---

Adding the same user to an organization concurrently through `addMember` or `acceptInvitation` no longer leaves duplicate membership rows; duplicate writes fail with `USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION`.
