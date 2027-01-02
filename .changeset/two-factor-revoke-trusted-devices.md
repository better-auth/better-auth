---
"better-auth": patch
---

Disabling two-factor now revokes the trust of every device, not only the one that disables it. Before, browsers trusted under the removed factor still skipped the 2FA challenge after it was turned back on. A device has to pass the new factor once before it is trusted again.
