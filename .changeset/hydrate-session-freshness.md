---
"better-auth": patch
---

Mark the session atom fresh when `hydrateSession` seeds an unexpired session so the first `useSession()` mount skips the redundant `/get-session` refetch and avoids extra store publications.
