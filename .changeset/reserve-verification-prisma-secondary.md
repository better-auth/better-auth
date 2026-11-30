---
"better-auth": patch
---

Prisma apps that store verification only in secondary storage no longer 500 when a flow reserves a verification value. The operation now fails with the documented error that database-backed verification storage is required.
