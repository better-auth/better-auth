---
"@better-auth/api-key": patch
---

Log internal storage errors in `/api-key/delete` and `/api-key/update` and return `FAILED_TO_DELETE_API_KEY` or `FAILED_TO_UPDATE_API_KEY` instead of forwarding raw adapter error messages.
