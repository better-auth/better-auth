---
"better-auth": patch
---

Resending an organization invitation with `resend: true` now fails with `INVITATION_NOT_FOUND` and sends no email when the invitation was accepted, canceled or expired while the request ran. A successful resend returns the invitation as stored.
