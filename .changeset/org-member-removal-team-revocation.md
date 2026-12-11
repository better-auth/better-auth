---
"@better-auth/core": patch
"better-auth": patch
---

Removing an organization member now releases their captured team grants before deleting the membership. Cleanup preserves a new keyed grant that reused the database ID of a captured legacy grant. Deletion also checks the captured creation time when the database stores a legacy timestamp format.
