---
"@better-auth/core": patch
"better-auth": patch
---

Removing an organization member now releases their captured team grants before deleting the membership. For serial IDs, cleanup checks the captured grant’s key and creation time before releasing its seat. Deletion also checks the captured creation time when the database stores a legacy timestamp format.
