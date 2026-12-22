---
"better-auth": patch
---

Encrypted JWTs, such as the session cookie cache, now keep a valid expiration after 2038-01-19. The current time was truncated to a 32-bit integer, so after that date every token was created already expired.
