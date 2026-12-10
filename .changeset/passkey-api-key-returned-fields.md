---
"@better-auth/passkey": patch
"@better-auth/api-key": patch
---

Passkey sign-in and registration with `createSession` no longer include user or session fields marked `returned: false` in their responses. Sessions created from an API key now omit user fields marked `returned: false` too, in `getSession`, in `/token` JWT payloads and on every route that reads the session.
