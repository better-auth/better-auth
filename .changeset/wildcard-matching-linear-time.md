---
"better-auth": patch
---

Wildcard patterns in `trustedOrigins`, `baseURL.allowedHosts`, rate-limit `customRules`, and CAPTCHA `endpoints` now match in time proportional to the input length, so a long origin or path no longer makes a check slow. The wildcard syntax is unchanged, and rate-limit `customRules` and CAPTCHA `endpoints` patterns match the same paths as before.
