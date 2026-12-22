---
"better-auth": patch
---

Switching or clearing the active organization now clears `activeTeamId`. The previous team's id stayed on the session, so later team calls used a team from a different organization. Setting the same organization active again keeps the current team. Accepting a single-team invitation still selects that team after the organization is set, and the refreshed session cookie keeps the session's remaining lifetime.
