---
"better-auth": patch
---

The `oAuthProxy` plugin now encodes cross-origin OAuth `state` payloads into a single-layer, optionally deflated, URL-safe base64url envelope (`p1.`) instead of double-encrypted hex, keeping `state` within strict provider length limits such as Twitter/X's 500-character cap. Production callbacks continue to accept legacy double-encrypted hex state packages so production can be upgraded before preview environments.
