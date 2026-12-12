---
"@better-auth/expo": patch
---

On native, `signIn.email` and `signIn.username` with a `callbackURL` no longer open the browser. Expo now opens the authorization proxy only when sign-in returns an https provider URL that is not the request's own `callbackURL`. Before, email and username sign-in also opened it with the callback URL, and the proxy answered with a 400 "Invalid authorizationURL" page.
