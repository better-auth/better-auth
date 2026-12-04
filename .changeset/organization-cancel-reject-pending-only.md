---
"better-auth": patch
---

Canceling or rejecting an organization invitation now fails with `INVITATION_NOT_FOUND` unless the invitation is still pending. Before, a cancel or reject that ran while the invitation was being accepted could mark it canceled or rejected and leave the new member in place. With `cancelPendingInvitationsOnReInvite`, a re-invite also fails with `INVITATION_NOT_FOUND` when the pending invitation it replaces is accepted or canceled while the request runs, instead of overwriting it.
