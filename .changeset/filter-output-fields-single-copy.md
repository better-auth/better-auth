---
"@better-auth/core": patch
---

Reading sessions, users and other records now allocates less memory: hidden (`returned: false`) fields are removed from a single copy of each row instead of rebuilding the object once per field.
