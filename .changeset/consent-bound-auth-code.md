---
"@better-auth/oauth-provider": patch
---

New authorization codes issued against stored consent now require the same grant at exchange. Removing that consent or withdrawing a requested scope, resource or UserInfo claim invalidates the code. Earlier codes and flows without stored consent, including skip-consent and headless flows, keep their previous behavior.
