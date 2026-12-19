---
"better-auth": patch
---

SIWE messages now only read fields from the block after the statement, so a signed statement can no longer supply or override the nonce or chain ID.
