---
"better-auth": patch
---

The captcha plugin now verifies sign-up, sign-in and password reset requests when the auth path comes from `baseURL`, `BETTER_AUTH_URL` or a dynamic `fallback`, such as `https://example.com/auth`. Before, these requests skipped captcha unless `basePath` named the same path. `endpoints` entries that include that path, such as `/auth/sign-in/email`, no longer match and should be written without it.
