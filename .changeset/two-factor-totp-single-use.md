---
"better-auth": patch
---

A TOTP code now verifies only once. Before, a code accepted by `verifyTOTP` was accepted again within its time window, on the step-up path and on a new sign-in challenge. A reused code now fails with `INVALID_CODE`, so apps that verified the same code twice must keep the first result or ask for the next code. Two requests sent with the same code at the same moment can both succeed when `advanced.database.generateId` is `"serial"`, `false`, or a function.
