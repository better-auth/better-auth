---
"better-auth": patch
---

`organizationHooks.beforeCreateInvitation` now also runs when an invitation is resent with `resend: true`, so a hook that refuses invitations can no longer be skipped by resending a pending one. Existing hooks run on resends from now on: the stored invitation, including its `id`, is passed in, throwing refuses the resend before the expiry is extended or the email is sent, and only an `expiresAt` the hook returns is applied. `afterCreateInvitation` does not run on a resend.
