---
"@better-auth/expo": patch
---

On native, `signIn.email` and `signIn.username` with a `callbackURL` no longer open the browser. Expo only opens the authorization proxy when sign-in returns an https authorization URL. Before, email and username sign-in also opened it, with the app's callback URL, and the proxy answered with a 400 "Invalid authorizationURL" page.
