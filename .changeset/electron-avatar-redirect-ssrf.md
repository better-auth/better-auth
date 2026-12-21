---
"@better-auth/electron": minor
---

Refuse HTTP redirects in `fetchUserImage` by passing `redirect: "manual"` to Electron's `net.fetch` (returning `null` when a redirect is rejected or returned as `3xx`/`opaqueredirect`, while rethrowing non-redirect network errors), and restrict the development-mode host exemption to loopback hosts (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`) so private and cloud-metadata addresses remain blocked even in development.

If an avatar URL previously relied on an HTTP redirect or a non-loopback private host in development, configure the final image URL directly.
