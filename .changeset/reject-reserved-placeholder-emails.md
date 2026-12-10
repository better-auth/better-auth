---
"better-auth": patch
---

Reject reserved `placeholder.invalid` email addresses on the email sign-up and change-email endpoints (including server-side `auth.api` calls), and ignore them as SIWE sign-in email claims. Internally generated placeholder emails are unaffected.
