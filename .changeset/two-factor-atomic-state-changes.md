---
"better-auth": patch
---

Fixed two-factor enrollment and disabling leaving a half-applied state when a database write failed mid-request. A failed TOTP verification during enrollment could sign the user out and require a second factor they had no way to provide; a failed disable could leave the old TOTP secret behind and block re-enabling. Enabling, verifying and disabling two-factor now commit together with the session swap, so a failure keeps the user's previous two-factor state and current session.
