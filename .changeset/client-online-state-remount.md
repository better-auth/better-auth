---
"better-auth": patch
---

The browser client now reads `navigator.onLine` again when it mounts after every client unmounted, so connectivity changes made while nothing was mounted are no longer missed. Before, a client remounted after going offline could keep refetching the session as if online, and a client remounted after coming back online could skip refetches. Mounting does not trigger a session fetch, and runtimes without `navigator.onLine` keep the last known state.
