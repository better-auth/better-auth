---
"@better-auth/sso": patch
---

SAML providers can shape the AuthnRequest with `samlConfig.authnRequest`: leave out `<NameIDPolicy>` (`nameIDPolicy: false`), request an authentication context such as an assurance level (`requestedAuthnContext`), or send `ForceAuthn="true"` on every request (`forceAuthn: true`). `signIn.sso` also accepts `forceAuthn: true` to make a SAML IdP authenticate the user again for that sign-in. Requests without these options are unchanged.
