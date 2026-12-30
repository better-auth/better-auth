---
"better-auth": patch
---

The `hubspot` helper in `genericOAuth` now uses HubSpot's `2026-09` OAuth API, so sign-in and token refresh keep working after HubSpot shuts down the v1 API on February 16, 2027. No configuration change is needed, and existing accounts stay linked.
