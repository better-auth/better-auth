---
"better-auth": minor
"@better-auth/core": minor
"@better-auth/sso": minor
"@better-auth/oauth-provider": minor
---

Values that must be accepted only once, such as DPoP proofs, `private_key_jwt` client assertions, and SAML assertions, are now recorded in a new `reservation` table with a unique `key` column.

`magicLink()`, `emailOTP()`, `siwe()`, `sso()`, `oauthProvider()`, and `mcp()` add the table. Run `npx auth@latest migrate`, or `npx auth@latest generate` and apply the output, before you deploy. With the Kysely, Prisma, or Drizzle adapter, the default schema check fails every request until the table exists. To use another table or column names, set `reservation.modelName` or `reservation.fields`. When `secondaryStorage` holds verification values, reservations are kept there and the table is not used.

1.7 and 1.8 instances do not see each other's records. A value accepted by one can be accepted once more by the other until it expires: about 5 minutes for DPoP proofs and client assertions by default, and up to `NotOnOrAfter` plus the clock skew for SAML assertions. Stop every 1.7 instance, wait out these windows, and only then let 1.8 take traffic. See the [1.8 upgrade guide](https://better-auth.com/docs/guides/1-8-upgrade-guide#single-use-checks-use-the-reservation-table).

`internalAdapter.reserveVerificationValue` is replaced by `acquireReservation`, `releaseReservation`, and `hasReservation`. A plugin that calls them must add `reservationTable` from `better-auth/db` to its `schema`. `DpopReplayReservations` and `DpopReplayAuthContext` from `@better-auth/core/oauth2` now describe a source with `acquireReservation`.
