---
"@better-auth/oauth-provider": minor
---

`customUserInfoClaims`, `customIdTokenClaims`, and `customAccessTokenClaims` can now infer `user` types including `user.additionalFields` and plugin-defined user fields when Better Auth options are supplied via `OAuthOptions<Scopes, AuthOptions>`, `oauthProvider<typeof authOptions>(options)`, or `oauthProvider(options, authOptions)`. Callers that omit `AuthOptions` continue to receive `User & Record<string, unknown>`.
