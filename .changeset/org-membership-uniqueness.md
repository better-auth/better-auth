---
"better-auth": patch
---

Adding the same user to an organization concurrently through `addMember` or `acceptInvitation` now cleans up the newly inserted duplicate row after insert; conflicting concurrent writes fail with `USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION` and can be retried.
