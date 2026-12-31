---
"better-auth": patch
---

A trusted-device cookie now lets only one sign-in skip two-factor authentication before it is rotated. Before, concurrent sign-ins with the same cookie could each skip the challenge and each receive a new trusted-device record.
