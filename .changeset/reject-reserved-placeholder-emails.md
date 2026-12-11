---
"better-auth": patch
---

Reject reserved `placeholder.invalid` email addresses (including subdomains) on email sign-up, change-email, and change-email verification-token redemption (including server-side `auth.api` calls), and ignore them as SIWE sign-in email claims. Internally generated placeholder emails are unaffected.
