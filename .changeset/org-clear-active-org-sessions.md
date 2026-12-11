---
"better-auth": patch
---

Removing a member, leaving an organization, and deleting an organization now clear `activeOrganizationId` (and `activeTeamId` when teams are enabled) across stored sessions of affected users on both database and secondary-storage deployments, and refresh the caller's session cookie. Cookie-cached sessions on other devices reflect the change once `cookieCache.maxAge` expires.
