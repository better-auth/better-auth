---
"better-auth": patch
---

Coalesce overlapping session update signals into one trailing refetch. Superseded responses are ignored, and a stalled request can delay the next refresh by at most one second.
