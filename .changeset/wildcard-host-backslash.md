---
"better-auth": patch
---

Wildcard patterns in `trustedOrigins` and `baseURL.allowedHosts` whose host or port contains a `\`, such as `http://192.168.*.*\/**`, no longer match any origin or host, since `\` is not valid in a host or port. Before, such an IPv4 range pattern could also match domain names like `192.168.example.com`.
