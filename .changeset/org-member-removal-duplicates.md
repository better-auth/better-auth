---
"better-auth": patch
---

Removing an organization member or leaving an organization now deletes every pre-existing membership row for that user without affecting a concurrent re-admission, and owner checks require another distinct owner user.
