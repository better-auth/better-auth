---
"better-auth": patch
---

Resending an organization invitation with `resend: true` now runs `organizationHooks.beforeCreateInvitation` first. A hook that throws refuses the resend before the expiry is extended or the email is sent, and an `expiresAt` the hook returns is used for the new expiry.
