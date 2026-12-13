---
"@better-auth/oauth-provider": patch
---

Pairwise OAuth client registrations and redirect or subject updates now reject redirect URIs with an empty or loopback host. Existing pairwise clients with non-empty hosts keep their existing subjects unchanged; existing pairwise clients whose first redirect URI has no host now fail when subjects are derived and must use a redirect URI with a host.
