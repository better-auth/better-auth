---
"@better-auth/oauth-provider": patch
---

`prompt=login` now always shows the login page. Before, when the browser's session was due for a refresh (`updateAge`), the authorization went on with the account already signed in.
