---
"better-auth": patch
---

RSA keys saved before the JWT plugin stored each key's algorithm now keep signing and verifying with RS256 when `keyPairConfig.alg` is set to a non-RSA algorithm, instead of being published under that algorithm and failing.
