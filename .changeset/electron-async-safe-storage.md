---
"@better-auth/electron": patch
---

`electronClient` now stores the session cookie with Electron's async `safeStorage` API when it is available, so apps can upgrade to Electron 46, which removed the sync API, and keep their signed-in users. Sessions saved by earlier versions still load. On Electron versions without the async API, the client keeps using the sync API.

With the async API, requests wait until the app is ready and the stored cookie is decrypted, and `getCookie()` returns an empty string until then. Don't use a top-level `await` on a client request in an ES module main script, because the app only becomes ready after that script finishes.
