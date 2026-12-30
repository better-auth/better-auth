---
"better-auth": patch
---

`/device/approve` and `/device/deny` now have the same user code rate limit as `/device`: each allows 5 requests per IP address over the device code lifetime.
