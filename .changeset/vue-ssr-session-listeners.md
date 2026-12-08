---
"better-auth": patch
---

Fixed a server memory leak where each Vue SSR render that called `useSession()`, `useSession(useFetch)` or a plugin hook on a shared auth client left a store listener behind. Long-running Nuxt servers no longer grow with every page render.
