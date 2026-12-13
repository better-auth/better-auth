---
"better-auth": patch
---

IPv4 range patterns such as `192.168.*.*` in `trustedOrigins` and `baseURL.allowedHosts` now match only dotted IPv4 addresses, including when the pattern has a path, and match the port separately. `192.168.*.*` no longer matches `192.168.1.10:3000` or `192.168.example.com`.

To accept any port, add `:*` to the pattern, as in `192.168.*.*:*`.
