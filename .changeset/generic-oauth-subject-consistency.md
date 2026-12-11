---
"better-auth": patch
---

Enforce ID token and UserInfo `sub` matching across Generic OAuth configurations when both are present, so sign-ins with mismatched `sub` claims now fail, and verify refreshed ID tokens on discovery-backed providers so invalid refreshed ID tokens fail token refresh.
