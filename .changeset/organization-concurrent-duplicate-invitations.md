---
"better-auth": patch
---

Concurrent invitations for the same email and organization now keep a single pending invitation. Only the surviving request sends the invitation email or runs `afterCreateInvitation`, and the duplicate request fails with `USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION` instead of storing and emailing a second invitation.
