---
"better-auth": patch
---

An owner can delete the team that is currently active on their session. The delete was rejected with "You are not allowed to delete this team" even when the caller had permission. After the team is removed, sessions that still point at it have `activeTeamId` cleared, including sessions stored only in secondary storage. A session that switched to another team while deletion was in progress keeps that new team, including a switch that lands while the cleanup write is happening.
