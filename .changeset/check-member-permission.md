---
"better-auth": patch
---

The organization plugin has a new server-only `auth.api.checkMemberPermission` that checks a member's permissions from a `userId` and `organizationId`, without their session. It includes dynamic roles, returns `success: false` for users who aren't members, and has no HTTP route.
