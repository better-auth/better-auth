---
"@better-auth/electron": patch
---

`electronClient` now stores the session cookie with Electron's async `safeStorage` API when it is available, so apps can upgrade to Electron 46, which removed the sync API, and keep their signed-in users. Sessions saved by earlier versions still load. On Electron versions without the async API, the client keeps using the sync API.

With the async API, the client reads the stored cookie once after `app.whenReady()`, and requests made before then wait for it. `getCookie()` returns only in-memory cookies until that read finishes.
