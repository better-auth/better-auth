---
"better-auth": patch
---

Keep password hashing and session-cookie signing outside the sign-up database transaction, and preserve duplicate-email handling when concurrent sign-ups race.
