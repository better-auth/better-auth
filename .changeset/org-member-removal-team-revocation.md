---
"@better-auth/core": patch
"better-auth": patch
---

Removing an organization member now revokes team grants added during removal, including when the user rejoins the organization. New grants are tied to the organization membership that authorized them. Cleanup checks the captured creation time when deleting rows with serial IDs, including legacy timestamps.
