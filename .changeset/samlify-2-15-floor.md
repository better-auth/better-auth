---
"@better-auth/sso": patch
---

Raise the minimum `samlify` version to `^2.15.1` while preserving Better Auth's behavior for `samlConfig.audience` aliases, custom SP metadata, Single Logout, and the `saml.algorithms` decryption policy. Better Auth validates audience, recipient, destination, and replay state directly from `samlify`'s verified extract, forwards `saml.clockSkew` to Single Logout SP instances, and enforces `saml.algorithms` on encrypted assertions before decryption uses the SP private key.
