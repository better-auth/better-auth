---
"better-auth": patch
---

With `cancelPendingInvitationsOnReInvite` enabled, a re-invite that is refused by the invitation limit, a team check or the `beforeCreateInvitation` hook no longer cancels the existing pending invitation.
