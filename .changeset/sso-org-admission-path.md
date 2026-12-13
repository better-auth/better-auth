---
"@better-auth/sso": patch
"better-auth": patch
---

Automatic SSO organization assignment now adds members through the organization plugin's `addMember` path, applying `membershipLimit`, `beforeAddMember` and `afterAddMember` hooks, member `additionalFields`, and role normalization without blocking sign-in when admission is skipped. In `better-auth`, `addMember` now respects `membershipLimit: 0`, keeps `organizationId` and `userId` fixed across `beforeAddMember`, validates hook-populated additional fields, and `toZodSchema` allows omitting required client-side fields that define a `defaultValue`.
