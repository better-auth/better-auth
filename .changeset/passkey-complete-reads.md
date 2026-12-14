---
"@better-auth/passkey": patch
---

Passkey lists and WebAuthn registration, authentication, and step-up options now include every passkey belonging to the user rather than stopping at `advanced.database.defaultFindManyLimit` (100 by default). Passkey lists are now returned in `id` order.
