# auth

## 1.7.31

### Patch Changes

- [#13302](https://github.com/better-auth/better-auth/pull/13302) [`3525037`](https://github.com/better-auth/better-auth/commit/352503768b8da9e3a3e0f31c58425307a7ecb34a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Create new `.env` files during `init` exclusively with `0600` permissions on POSIX systems so generated secrets are not created world-readable.

- [#13302](https://github.com/better-auth/better-auth/pull/13302) [`3525037`](https://github.com/better-auth/better-auth/commit/352503768b8da9e3a3e0f31c58425307a7ecb34a) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Default `trustServerCertificate` to `false` in the `init` MS SQL configuration template so TLS certificates are verified unless explicitly opted out for local development.

- [#13293](https://github.com/better-auth/better-auth/pull/13293) [`d5ffbc7`](https://github.com/better-auth/better-auth/commit/d5ffbc780a9d57ad3cb289b72e1952a9de33b6cd) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - On MySQL, the Prisma schema generator now types new list and JSON fields as `@db.Text` instead of `VARCHAR(191)`, so an OAuth client with a few redirect URIs no longer fails to save with error 1406. IDs, references, and unique or indexed fields keep their bounded type. JSON fields typed as `@db.Text` no longer get a database default, because MySQL rejects defaults on `TEXT` columns. Better Auth still applies the default when it creates a row.

  `generate` does not widen existing fields. In an existing schema, add `@db.Text` to list and JSON fields that are not IDs, references, unique, or indexed, remove any `@default(...)` on them, then create and apply a migration.

- [#13290](https://github.com/better-auth/better-auth/pull/13290) [`4e1b4f9`](https://github.com/better-auth/better-auth/commit/4e1b4f9c12cfd574983290a544619e37be54e2d5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The Prisma schema generator now gives optional `number[]` fields a nullable `String?` column on SQLite and MySQL. Before, it generated a required `String` column.

- [#13290](https://github.com/better-auth/better-auth/pull/13290) [`4e1b4f9`](https://github.com/better-auth/better-auth/commit/4e1b4f9c12cfd574983290a544619e37be54e2d5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The Prisma schema generator now produces a schema that SQL Server accepts. List and JSON fields on SQL Server are emitted as `String` columns instead of `String[]`, `Int[]`, and `Json`, which the connector rejects. Running `generate` again also rewrites those fields in an existing schema.

- [`69c1bf3`](https://github.com/better-auth/better-auth/commit/69c1bf33ff7897cda4c4d696c76eafe3169b3f3b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - On SQL Server, the Prisma schema generator now types new text, list, and JSON fields as `@db.NVarChar(Max)`, so long or encrypted OAuth tokens no longer fail with a string truncation error. IDs, references, and unique, indexed, or sortable fields keep the default `NVARCHAR(1000)`, because SQL Server cannot index `NVARCHAR(MAX)`.

  `generate` does not widen existing `String` fields. In an existing schema, add `@db.NVarChar(Max)` to `Account.accessToken`, `Account.refreshToken`, and `Account.idToken`, then create and apply a migration.

- [#13290](https://github.com/better-auth/better-auth/pull/13290) [`4e1b4f9`](https://github.com/better-auth/better-auth/commit/4e1b4f9c12cfd574983290a544619e37be54e2d5) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The Prisma schema generator now writes list defaults as JSON strings, such as `@default("[]")`, on SQLite and SQL Server, and leaves them out on MySQL. Before, it wrote list literals that Prisma rejects on the `String` columns these providers use for lists. Running `generate` again also fixes those defaults in an existing schema. Better Auth still applies the default when it creates a row.

- Updated dependencies [[`956eb2f`](https://github.com/better-auth/better-auth/commit/956eb2f140efe537c57ed045168960d3ae0c3605), [`6f67584`](https://github.com/better-auth/better-auth/commit/6f67584f12db3a8fd72a14f2975774a1e98d1595), [`0a9f638`](https://github.com/better-auth/better-auth/commit/0a9f6389fffe819f19702052c040bc67f3f381f0), [`829546c`](https://github.com/better-auth/better-auth/commit/829546c2bac499d2561b922cd4ec9e531c8b2436), [`9ec7f6c`](https://github.com/better-auth/better-auth/commit/9ec7f6cf1b7e6f4b0990fc3ce2fe725bc733e5b5), [`60d9eeb`](https://github.com/better-auth/better-auth/commit/60d9eeb87382c03134c9011405a4f479e604c943), [`2b9aaa7`](https://github.com/better-auth/better-auth/commit/2b9aaa7bece6926c1df485dc0cab207538d10d5d), [`829546c`](https://github.com/better-auth/better-auth/commit/829546c2bac499d2561b922cd4ec9e531c8b2436), [`829546c`](https://github.com/better-auth/better-auth/commit/829546c2bac499d2561b922cd4ec9e531c8b2436), [`32a1bb3`](https://github.com/better-auth/better-auth/commit/32a1bb3c7389c64dbdf6bbd9036565d168ba04f7), [`f875c71`](https://github.com/better-auth/better-auth/commit/f875c71a9361d03948d4b1e855c11e9e8deceb36), [`2290e3b`](https://github.com/better-auth/better-auth/commit/2290e3b64fa12d655272d9e34591b4f0fc7d2e91), [`62671c1`](https://github.com/better-auth/better-auth/commit/62671c175d6e6a39e2ca2e5c5cb25a0175bc7f2d), [`04b856a`](https://github.com/better-auth/better-auth/commit/04b856ac42e58164f315a705c20943ab8eb97e9d), [`7c7ec4d`](https://github.com/better-auth/better-auth/commit/7c7ec4d56c5e457fe2e8513ae85f8612327d2168), [`648f2e1`](https://github.com/better-auth/better-auth/commit/648f2e157d0ed955e756354ba054ae8e52e4d89d), [`56df6a0`](https://github.com/better-auth/better-auth/commit/56df6a081b9bca2ce4f719dab75d979e5812e03e), [`9ec7f6c`](https://github.com/better-auth/better-auth/commit/9ec7f6cf1b7e6f4b0990fc3ce2fe725bc733e5b5), [`5846b45`](https://github.com/better-auth/better-auth/commit/5846b45bd95d294b865486e5bf3846793cb6f647), [`efd1220`](https://github.com/better-auth/better-auth/commit/efd1220e3ff91b08eb44e60f5758ae9192d759db), [`62671c1`](https://github.com/better-auth/better-auth/commit/62671c175d6e6a39e2ca2e5c5cb25a0175bc7f2d), [`d503c9f`](https://github.com/better-auth/better-auth/commit/d503c9fd928dd4c079f62134ca3acf477a79cf7d), [`3525037`](https://github.com/better-auth/better-auth/commit/352503768b8da9e3a3e0f31c58425307a7ecb34a), [`ca5a465`](https://github.com/better-auth/better-auth/commit/ca5a465834a0cc74561bbad20ed2044f15860899), [`2ccf687`](https://github.com/better-auth/better-auth/commit/2ccf68738416b0e23260f6f1456c178c4e722c54), [`af28301`](https://github.com/better-auth/better-auth/commit/af283019cbe639e77948e8e79735551621a5d23e), [`e2f590a`](https://github.com/better-auth/better-auth/commit/e2f590ad1a94c69b7e9f76f9c589cf1c74e96b10), [`3ae404b`](https://github.com/better-auth/better-auth/commit/3ae404b45041de876b8de8ccb1d53b5eb2de6d24), [`956eb2f`](https://github.com/better-auth/better-auth/commit/956eb2f140efe537c57ed045168960d3ae0c3605), [`9f92fda`](https://github.com/better-auth/better-auth/commit/9f92fda7617c990bd91548cbb75d7daef61261e7), [`2ccf687`](https://github.com/better-auth/better-auth/commit/2ccf68738416b0e23260f6f1456c178c4e722c54), [`0df0b55`](https://github.com/better-auth/better-auth/commit/0df0b557cfd402dd922853b65c18de4cae36de80), [`2ccf687`](https://github.com/better-auth/better-auth/commit/2ccf68738416b0e23260f6f1456c178c4e722c54), [`23efc6f`](https://github.com/better-auth/better-auth/commit/23efc6fd9d87984bd58f1f9bb6aae7fdbb933865), [`2155253`](https://github.com/better-auth/better-auth/commit/21552536800565fb281a89732528f5aae690faa7), [`18568e2`](https://github.com/better-auth/better-auth/commit/18568e223a9913907f7b637961c95feeb679f94b), [`75bfb5e`](https://github.com/better-auth/better-auth/commit/75bfb5e4397c20bb3a0da46f3e24cc4a8b31c1be), [`702cf04`](https://github.com/better-auth/better-auth/commit/702cf04d87d9a337d97094174de393933c25620a), [`7f5dfdd`](https://github.com/better-auth/better-auth/commit/7f5dfdd104d3a2852627131ed5a85ff37288dee1), [`59afa98`](https://github.com/better-auth/better-auth/commit/59afa98d97061386fb6384b57d3107de91f1dd2d), [`de8576b`](https://github.com/better-auth/better-auth/commit/de8576b2e52eb24f783dd8f33912b6770b25cdc8), [`0df0b55`](https://github.com/better-auth/better-auth/commit/0df0b557cfd402dd922853b65c18de4cae36de80), [`d503c9f`](https://github.com/better-auth/better-auth/commit/d503c9fd928dd4c079f62134ca3acf477a79cf7d), [`b3c2406`](https://github.com/better-auth/better-auth/commit/b3c2406d088c5da0fca29f140215291f05fdca4e), [`cc5e5c3`](https://github.com/better-auth/better-auth/commit/cc5e5c372ebb501be612e39dec0da8703a300e38), [`e2f590a`](https://github.com/better-auth/better-auth/commit/e2f590ad1a94c69b7e9f76f9c589cf1c74e96b10), [`2b9aaa7`](https://github.com/better-auth/better-auth/commit/2b9aaa7bece6926c1df485dc0cab207538d10d5d), [`e2f590a`](https://github.com/better-auth/better-auth/commit/e2f590ad1a94c69b7e9f76f9c589cf1c74e96b10), [`93ff299`](https://github.com/better-auth/better-auth/commit/93ff299ecc875a26c93abe517d559ebbfaf77918), [`60d9eeb`](https://github.com/better-auth/better-auth/commit/60d9eeb87382c03134c9011405a4f479e604c943), [`cd13641`](https://github.com/better-auth/better-auth/commit/cd136418a67c027306b91f4131d74f1e98ed955e), [`3bf74a6`](https://github.com/better-auth/better-auth/commit/3bf74a606d26b63046073104f5226aaa5323776b), [`fcbd28b`](https://github.com/better-auth/better-auth/commit/fcbd28ba76233f5762f4bd2b4ad4710053ce1df3), [`b659f29`](https://github.com/better-auth/better-auth/commit/b659f297ecf107d4b5482bd1921231b5ab4139cb), [`6bb25a5`](https://github.com/better-auth/better-auth/commit/6bb25a5764be15d72e1973e6cd284818e08005e9), [`2d437d6`](https://github.com/better-auth/better-auth/commit/2d437d6c04f952764839e92233044099d9cd4a8b), [`3525037`](https://github.com/better-auth/better-auth/commit/352503768b8da9e3a3e0f31c58425307a7ecb34a), [`ca5a465`](https://github.com/better-auth/better-auth/commit/ca5a465834a0cc74561bbad20ed2044f15860899), [`f875c71`](https://github.com/better-auth/better-auth/commit/f875c71a9361d03948d4b1e855c11e9e8deceb36), [`de8576b`](https://github.com/better-auth/better-auth/commit/de8576b2e52eb24f783dd8f33912b6770b25cdc8), [`f7d3a4b`](https://github.com/better-auth/better-auth/commit/f7d3a4bbe4e161189750dc115970e3dbec04bd9d), [`baa601a`](https://github.com/better-auth/better-auth/commit/baa601a8f5d1ee1f0834b8acd40d57e150da266e), [`b35f56a`](https://github.com/better-auth/better-auth/commit/b35f56aa97ca3ba8ca224f9c26e1f219f595710a), [`de8576b`](https://github.com/better-auth/better-auth/commit/de8576b2e52eb24f783dd8f33912b6770b25cdc8), [`de8576b`](https://github.com/better-auth/better-auth/commit/de8576b2e52eb24f783dd8f33912b6770b25cdc8), [`5f8258e`](https://github.com/better-auth/better-auth/commit/5f8258e7e2428b491156a837a92dd90cc172997f), [`d5895a5`](https://github.com/better-auth/better-auth/commit/d5895a573fe954d10d7dcf4a3a3da81f03c4d88d), [`d5895a5`](https://github.com/better-auth/better-auth/commit/d5895a573fe954d10d7dcf4a3a3da81f03c4d88d), [`35f549e`](https://github.com/better-auth/better-auth/commit/35f549efb76881330bc768d153268022236d8a4c), [`3525037`](https://github.com/better-auth/better-auth/commit/352503768b8da9e3a3e0f31c58425307a7ecb34a), [`3525037`](https://github.com/better-auth/better-auth/commit/352503768b8da9e3a3e0f31c58425307a7ecb34a), [`acd8841`](https://github.com/better-auth/better-auth/commit/acd8841b10713fefc76d43a36292c15a4d428f5c), [`dcea9ed`](https://github.com/better-auth/better-auth/commit/dcea9ed53b7cd54bc2b59ee8e9195a03671891a2), [`3465045`](https://github.com/better-auth/better-auth/commit/346504501dc3eb344804649e6b84e19d32a860bc), [`271be88`](https://github.com/better-auth/better-auth/commit/271be882705c5eefb9e68799a264c3d1a3731977), [`acd8841`](https://github.com/better-auth/better-auth/commit/acd8841b10713fefc76d43a36292c15a4d428f5c), [`acd8841`](https://github.com/better-auth/better-auth/commit/acd8841b10713fefc76d43a36292c15a4d428f5c), [`271be88`](https://github.com/better-auth/better-auth/commit/271be882705c5eefb9e68799a264c3d1a3731977), [`acd8841`](https://github.com/better-auth/better-auth/commit/acd8841b10713fefc76d43a36292c15a4d428f5c), [`acd8841`](https://github.com/better-auth/better-auth/commit/acd8841b10713fefc76d43a36292c15a4d428f5c), [`271be88`](https://github.com/better-auth/better-auth/commit/271be882705c5eefb9e68799a264c3d1a3731977), [`3465045`](https://github.com/better-auth/better-auth/commit/346504501dc3eb344804649e6b84e19d32a860bc), [`3465045`](https://github.com/better-auth/better-auth/commit/346504501dc3eb344804649e6b84e19d32a860bc), [`271be88`](https://github.com/better-auth/better-auth/commit/271be882705c5eefb9e68799a264c3d1a3731977), [`6a8203a`](https://github.com/better-auth/better-auth/commit/6a8203a6e68639f95af82d22cbdb340277a8ee6b), [`271be88`](https://github.com/better-auth/better-auth/commit/271be882705c5eefb9e68799a264c3d1a3731977), [`dcea9ed`](https://github.com/better-auth/better-auth/commit/dcea9ed53b7cd54bc2b59ee8e9195a03671891a2), [`bba717b`](https://github.com/better-auth/better-auth/commit/bba717b92e0f93711ca9240660a2f5c8aff77224), [`bba717b`](https://github.com/better-auth/better-auth/commit/bba717b92e0f93711ca9240660a2f5c8aff77224), [`f11edb5`](https://github.com/better-auth/better-auth/commit/f11edb5f5a8c2181192ac6c97b509a486bef2e04), [`b93d479`](https://github.com/better-auth/better-auth/commit/b93d479067b5e3739283f6ed4da2adfa97ab20af), [`b93d479`](https://github.com/better-auth/better-auth/commit/b93d479067b5e3739283f6ed4da2adfa97ab20af), [`b93d479`](https://github.com/better-auth/better-auth/commit/b93d479067b5e3739283f6ed4da2adfa97ab20af), [`0a9f638`](https://github.com/better-auth/better-auth/commit/0a9f6389fffe819f19702052c040bc67f3f381f0), [`b93d479`](https://github.com/better-auth/better-auth/commit/b93d479067b5e3739283f6ed4da2adfa97ab20af), [`1039e13`](https://github.com/better-auth/better-auth/commit/1039e134a4c76b7a9d3c39f67a0cefb935b109f6), [`2ccf687`](https://github.com/better-auth/better-auth/commit/2ccf68738416b0e23260f6f1456c178c4e722c54), [`0df0b55`](https://github.com/better-auth/better-auth/commit/0df0b557cfd402dd922853b65c18de4cae36de80), [`23efc6f`](https://github.com/better-auth/better-auth/commit/23efc6fd9d87984bd58f1f9bb6aae7fdbb933865), [`f525db2`](https://github.com/better-auth/better-auth/commit/f525db212f10276f2543cc4cdfbbf193f2e3f907), [`04b856a`](https://github.com/better-auth/better-auth/commit/04b856ac42e58164f315a705c20943ab8eb97e9d), [`7c7ec4d`](https://github.com/better-auth/better-auth/commit/7c7ec4d56c5e457fe2e8513ae85f8612327d2168), [`56df6a0`](https://github.com/better-auth/better-auth/commit/56df6a081b9bca2ce4f719dab75d979e5812e03e), [`b3c2406`](https://github.com/better-auth/better-auth/commit/b3c2406d088c5da0fca29f140215291f05fdca4e), [`c945194`](https://github.com/better-auth/better-auth/commit/c945194c2bee8b980f84aa9d2bdc527ceabab1b6), [`1039e13`](https://github.com/better-auth/better-auth/commit/1039e134a4c76b7a9d3c39f67a0cefb935b109f6), [`c5ca5f2`](https://github.com/better-auth/better-auth/commit/c5ca5f20d8277bf895dd20abdb8cbd587df2949e), [`f006029`](https://github.com/better-auth/better-auth/commit/f006029424f37f14315f5fc67dbea27b17da26a8), [`d5b90d5`](https://github.com/better-auth/better-auth/commit/d5b90d5350afdf17af4e9270f0aebcb258a34135), [`f9b3403`](https://github.com/better-auth/better-auth/commit/f9b3403cdc80c3719fff2701227fd69e5ad341f5), [`14b6a8c`](https://github.com/better-auth/better-auth/commit/14b6a8cd6b947e9067de5289dc18cfc19ab01a10), [`e7e9781`](https://github.com/better-auth/better-auth/commit/e7e9781a9c1acecf696b47e33dbe7ebf6dbac36a), [`f6479a9`](https://github.com/better-auth/better-auth/commit/f6479a9b98a98c7995cca53d1af11d7e2769cc52), [`d503c9f`](https://github.com/better-auth/better-auth/commit/d503c9fd928dd4c079f62134ca3acf477a79cf7d), [`d5b90d5`](https://github.com/better-auth/better-auth/commit/d5b90d5350afdf17af4e9270f0aebcb258a34135), [`d5b90d5`](https://github.com/better-auth/better-auth/commit/d5b90d5350afdf17af4e9270f0aebcb258a34135), [`d5b90d5`](https://github.com/better-auth/better-auth/commit/d5b90d5350afdf17af4e9270f0aebcb258a34135), [`0a9f638`](https://github.com/better-auth/better-auth/commit/0a9f6389fffe819f19702052c040bc67f3f381f0), [`ca5a465`](https://github.com/better-auth/better-auth/commit/ca5a465834a0cc74561bbad20ed2044f15860899), [`60d9eeb`](https://github.com/better-auth/better-auth/commit/60d9eeb87382c03134c9011405a4f479e604c943), [`56df6a0`](https://github.com/better-auth/better-auth/commit/56df6a081b9bca2ce4f719dab75d979e5812e03e), [`3465045`](https://github.com/better-auth/better-auth/commit/346504501dc3eb344804649e6b84e19d32a860bc), [`04b856a`](https://github.com/better-auth/better-auth/commit/04b856ac42e58164f315a705c20943ab8eb97e9d), [`8bd7a7d`](https://github.com/better-auth/better-auth/commit/8bd7a7d6e5bcf69c797a9297013acfc98d98ef4d), [`234a09f`](https://github.com/better-auth/better-auth/commit/234a09f63a3254b631fa42ca4c0fdc6576e88cf4), [`ab90970`](https://github.com/better-auth/better-auth/commit/ab90970fbfbeb93669f3716489761f03b3f5dcc4), [`2ccf687`](https://github.com/better-auth/better-auth/commit/2ccf68738416b0e23260f6f1456c178c4e722c54), [`3355dbd`](https://github.com/better-auth/better-auth/commit/3355dbd83bbf11c24259671249b25e4c31d52354), [`3355dbd`](https://github.com/better-auth/better-auth/commit/3355dbd83bbf11c24259671249b25e4c31d52354), [`65c744b`](https://github.com/better-auth/better-auth/commit/65c744bd740b55c4c042ba6173e0c9bf15d51bcb), [`5438afb`](https://github.com/better-auth/better-auth/commit/5438afb4a0c2b38e45c01d5a2465c796ef6a696a), [`be9ef85`](https://github.com/better-auth/better-auth/commit/be9ef85066eef5a874f8ce4ddc802385b0984229), [`956eb2f`](https://github.com/better-auth/better-auth/commit/956eb2f140efe537c57ed045168960d3ae0c3605), [`0df0b55`](https://github.com/better-auth/better-auth/commit/0df0b557cfd402dd922853b65c18de4cae36de80), [`7c909b2`](https://github.com/better-auth/better-auth/commit/7c909b2001d35b5bfe8f920c95c6c08e980f6ab8), [`d5f7422`](https://github.com/better-auth/better-auth/commit/d5f742224525c8612e87981d7e28bcc94945a7ad), [`e2f590a`](https://github.com/better-auth/better-auth/commit/e2f590ad1a94c69b7e9f76f9c589cf1c74e96b10)]:
  - better-auth@1.7.31
  - @better-auth/core@1.7.31
  - @better-auth/telemetry@1.7.31

## 1.7.30

### Patch Changes

- Updated dependencies [[`bb3c77a`](https://github.com/better-auth/better-auth/commit/bb3c77a8736673b608a7559514a5c8e8b428dae9), [`8ef56c6`](https://github.com/better-auth/better-auth/commit/8ef56c6d96cb984c0ba75a0255d2e62a46e57981), [`e87420a`](https://github.com/better-auth/better-auth/commit/e87420a8f01b80044bbb69c6e88bd530bc396c58), [`4061450`](https://github.com/better-auth/better-auth/commit/40614505f7b193d2b21ae645023483aeb58d7659), [`e87736b`](https://github.com/better-auth/better-auth/commit/e87736b97ade5423cd9b6d1d4adf756defbefdcc), [`b7cae67`](https://github.com/better-auth/better-auth/commit/b7cae67d4eb8bf667e540e3ed0dddbc269db277d)]:
  - better-auth@1.7.30
  - @better-auth/core@1.7.30
  - @better-auth/telemetry@1.7.30

## 1.7.29

### Patch Changes

- [#12954](https://github.com/better-auth/better-auth/pull/12954) [`020e28c`](https://github.com/better-auth/better-auth/commit/020e28c3fe760953df25b2366fc63975d1176310) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `auth generate` now gives a missing Prisma back-relation the same `@relation` name as its foreign-key side, and stops with an error when it cannot add one that Prisma would accept.

- Updated dependencies [[`55513e8`](https://github.com/better-auth/better-auth/commit/55513e8533862f3f50efafc626d61ec927ae1728), [`55513e8`](https://github.com/better-auth/better-auth/commit/55513e8533862f3f50efafc626d61ec927ae1728), [`23adcb1`](https://github.com/better-auth/better-auth/commit/23adcb11d77b085b94c58cda78766ffda278d36d), [`bde96d1`](https://github.com/better-auth/better-auth/commit/bde96d18d5f64b956d190e5cf092db50e862781a), [`017a985`](https://github.com/better-auth/better-auth/commit/017a985eea43bb3294661d70eaa5750eabfe9c4c), [`59da7fb`](https://github.com/better-auth/better-auth/commit/59da7fbdcf522be816254e006237f2eb1f736bc6), [`b87f41f`](https://github.com/better-auth/better-auth/commit/b87f41f1ae8007bc94c71cd7488ea5a3df3d9f0f), [`61bfa16`](https://github.com/better-auth/better-auth/commit/61bfa16c5a5af3a444e33c61dcc280c99a30b723), [`fcd3cbf`](https://github.com/better-auth/better-auth/commit/fcd3cbf4a71f8d19b295383b10a44f829e3e80c5), [`bde96d1`](https://github.com/better-auth/better-auth/commit/bde96d18d5f64b956d190e5cf092db50e862781a), [`fcd3cbf`](https://github.com/better-auth/better-auth/commit/fcd3cbf4a71f8d19b295383b10a44f829e3e80c5), [`a55ade9`](https://github.com/better-auth/better-auth/commit/a55ade9c4f3737a367f7cbff2dbb5f8b1e7494d1), [`61bfa16`](https://github.com/better-auth/better-auth/commit/61bfa16c5a5af3a444e33c61dcc280c99a30b723), [`6b883ac`](https://github.com/better-auth/better-auth/commit/6b883aca559598c756a0999523a508be20ab281a), [`fcd3cbf`](https://github.com/better-auth/better-auth/commit/fcd3cbf4a71f8d19b295383b10a44f829e3e80c5), [`fcd3cbf`](https://github.com/better-auth/better-auth/commit/fcd3cbf4a71f8d19b295383b10a44f829e3e80c5), [`fcd3cbf`](https://github.com/better-auth/better-auth/commit/fcd3cbf4a71f8d19b295383b10a44f829e3e80c5), [`bde96d1`](https://github.com/better-auth/better-auth/commit/bde96d18d5f64b956d190e5cf092db50e862781a)]:
  - @better-auth/core@1.7.29
  - better-auth@1.7.29
  - @better-auth/telemetry@1.7.29

## 1.7.28

### Patch Changes

- [#12896](https://github.com/better-auth/better-auth/pull/12896) [`bbe4729`](https://github.com/better-auth/better-auth/commit/bbe4729fcaf6cdcfd1d9588b8a3993ac1df06723) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth info` now redacts secrets written in snake_case, kebab-case or uppercase (such as `api_key`), plural names like `authTokens`, private key passphrases, and values nested under a secret such as a private key JWK.

- [#12896](https://github.com/better-auth/better-auth/pull/12896) [`bbe4729`](https://github.com/better-auth/better-auth/commit/bbe4729fcaf6cdcfd1d9588b8a3993ac1df06723) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth generate` for Prisma no longer adds a second back-relation when the model already has one under another name, which made Prisma reject the schema as an ambiguous relation.

- Updated dependencies [[`47a77c0`](https://github.com/better-auth/better-auth/commit/47a77c0fd36b89db20019ecb60223471e6b6f794), [`47a77c0`](https://github.com/better-auth/better-auth/commit/47a77c0fd36b89db20019ecb60223471e6b6f794), [`7e229f0`](https://github.com/better-auth/better-auth/commit/7e229f009731969ed183860feddcd58e62b70ad7), [`2ba7622`](https://github.com/better-auth/better-auth/commit/2ba762276c39db0ed5e5de3e8180fd3f85039921), [`a3a9d2d`](https://github.com/better-auth/better-auth/commit/a3a9d2d53af69725a61c441a4b660520e1a3aa44), [`a3a9d2d`](https://github.com/better-auth/better-auth/commit/a3a9d2d53af69725a61c441a4b660520e1a3aa44), [`ddec4d7`](https://github.com/better-auth/better-auth/commit/ddec4d7c4630681eb18fec2284fd80ea02f50291), [`a3a9d2d`](https://github.com/better-auth/better-auth/commit/a3a9d2d53af69725a61c441a4b660520e1a3aa44), [`a3a9d2d`](https://github.com/better-auth/better-auth/commit/a3a9d2d53af69725a61c441a4b660520e1a3aa44), [`7e229f0`](https://github.com/better-auth/better-auth/commit/7e229f009731969ed183860feddcd58e62b70ad7), [`7e229f0`](https://github.com/better-auth/better-auth/commit/7e229f009731969ed183860feddcd58e62b70ad7), [`7e229f0`](https://github.com/better-auth/better-auth/commit/7e229f009731969ed183860feddcd58e62b70ad7), [`a879d3d`](https://github.com/better-auth/better-auth/commit/a879d3daa2e778d8ce4b13f4028c4519d017fa1b), [`d079059`](https://github.com/better-auth/better-auth/commit/d079059d51db859d53b6606bbf4cf4ae9cec57dc), [`3011e5c`](https://github.com/better-auth/better-auth/commit/3011e5ccb6cf3d27f37f8b5bf6bf5b9891a2367a)]:
  - @better-auth/core@1.7.28
  - better-auth@1.7.28
  - @better-auth/telemetry@1.7.28

## 1.7.27

### Patch Changes

- Updated dependencies [[`1ab8e21`](https://github.com/better-auth/better-auth/commit/1ab8e21f47f5f96913dc532c08898291092038f6), [`c6fd56d`](https://github.com/better-auth/better-auth/commit/c6fd56d0e38d9122a65a276148c40b00cfbc845e), [`5956cb7`](https://github.com/better-auth/better-auth/commit/5956cb7632eaf104eff9b281dcd6e058609b59ca), [`00f5017`](https://github.com/better-auth/better-auth/commit/00f50170626a6ab501120badade36dbcf251520a), [`d0a8cab`](https://github.com/better-auth/better-auth/commit/d0a8cabc1a46d0ac6ec0a59d870f1ece1bd1d39f), [`559c837`](https://github.com/better-auth/better-auth/commit/559c837ffad761dd085ef732e886a2a4d72150a3), [`ac7c317`](https://github.com/better-auth/better-auth/commit/ac7c3175417601778aa2d4786babe8af6d5673fa), [`d0a8cab`](https://github.com/better-auth/better-auth/commit/d0a8cabc1a46d0ac6ec0a59d870f1ece1bd1d39f)]:
  - better-auth@1.7.27
  - @better-auth/core@1.7.27
  - @better-auth/telemetry@1.7.27

## 1.7.26

### Patch Changes

- Updated dependencies [[`ddcb9a2`](https://github.com/better-auth/better-auth/commit/ddcb9a25e32ced7ba7528d6a2ca04e9705c51a61), [`836b13e`](https://github.com/better-auth/better-auth/commit/836b13e6d5bebf6b1fec37eab69714c0009943bb), [`54c1b69`](https://github.com/better-auth/better-auth/commit/54c1b693c64f85ba602584d2f6524fca961fb4e7), [`d34e6b1`](https://github.com/better-auth/better-auth/commit/d34e6b130e45ed1b99ad4d49573ca875ab7f2dbf), [`cbbfab2`](https://github.com/better-auth/better-auth/commit/cbbfab2ad3d331fbdc0ce82bf3ef57b691820f6d), [`cbbfab2`](https://github.com/better-auth/better-auth/commit/cbbfab2ad3d331fbdc0ce82bf3ef57b691820f6d), [`cbbfab2`](https://github.com/better-auth/better-auth/commit/cbbfab2ad3d331fbdc0ce82bf3ef57b691820f6d), [`ae6584c`](https://github.com/better-auth/better-auth/commit/ae6584c7da944b1bd2f103b322d82784a1f7117c), [`de4ccfd`](https://github.com/better-auth/better-auth/commit/de4ccfd082c9cd419fd8434444c7e3500d49c503), [`d34e6b1`](https://github.com/better-auth/better-auth/commit/d34e6b130e45ed1b99ad4d49573ca875ab7f2dbf)]:
  - @better-auth/core@1.7.26
  - better-auth@1.7.26
  - @better-auth/telemetry@1.7.26

## 1.7.25

### Patch Changes

- Updated dependencies [[`69e14d8`](https://github.com/better-auth/better-auth/commit/69e14d89b856c95ea0998869c9cb8742d483a808), [`2a8750b`](https://github.com/better-auth/better-auth/commit/2a8750b285725a45ff58b0f43487afb796c854e9), [`75c0821`](https://github.com/better-auth/better-auth/commit/75c0821fa61c8ed0ea20f1027d5ad42d16e0daae), [`ad07edd`](https://github.com/better-auth/better-auth/commit/ad07edda1bcb4b5e40368989aa70801839a5926b)]:
  - @better-auth/core@1.7.25
  - better-auth@1.7.25
  - @better-auth/telemetry@1.7.25

## 1.7.24

### Patch Changes

- Updated dependencies [[`0597f4c`](https://github.com/better-auth/better-auth/commit/0597f4c2f3e576c90e22866bfcf81384c7af308f), [`b77e783`](https://github.com/better-auth/better-auth/commit/b77e7834123ce5431af6467b3c758d01a2c9bb92)]:
  - @better-auth/core@1.7.24
  - better-auth@1.7.24
  - @better-auth/telemetry@1.7.24

## 1.7.23

### Patch Changes

- Updated dependencies [[`cfa73e9`](https://github.com/better-auth/better-auth/commit/cfa73e90fae636f22179b933c29171bada503515), [`d6e9bbd`](https://github.com/better-auth/better-auth/commit/d6e9bbdbb71a2472fac387bfabacf7c1cbfe4f26), [`c10b35d`](https://github.com/better-auth/better-auth/commit/c10b35da7383ddefe1710190a100dabb7283803e)]:
  - @better-auth/core@1.7.23
  - better-auth@1.7.23
  - @better-auth/telemetry@1.7.23

## 1.7.22

### Patch Changes

- Updated dependencies [[`80c407b`](https://github.com/better-auth/better-auth/commit/80c407b7ca15d70b734a68b048dfbd22614c2242), [`d32a30a`](https://github.com/better-auth/better-auth/commit/d32a30af372591f42b06a396755d38c0c76d4f28), [`80c407b`](https://github.com/better-auth/better-auth/commit/80c407b7ca15d70b734a68b048dfbd22614c2242), [`946177e`](https://github.com/better-auth/better-auth/commit/946177e509ce1cb0010bfd98562609f72abe4da7), [`d210421`](https://github.com/better-auth/better-auth/commit/d210421a26ef7f7728ea7e668bba755b3003fe37), [`6536174`](https://github.com/better-auth/better-auth/commit/6536174213f63a8d544cd0d018659515bab5f8ad), [`485567e`](https://github.com/better-auth/better-auth/commit/485567e2c9d594a35810cfdfe07247e8cb744e24), [`ec3047d`](https://github.com/better-auth/better-auth/commit/ec3047da814ec22294573db6d9cdde3ba616992a), [`262adc0`](https://github.com/better-auth/better-auth/commit/262adc0e76969fe04ef9355d1c77972bd5f0a1a8), [`e9d8e59`](https://github.com/better-auth/better-auth/commit/e9d8e5977cb37ab1aa3824f1bb67b5c99a444e9b), [`d521343`](https://github.com/better-auth/better-auth/commit/d521343fc3e3c8a27ff63b7a62551459e85de38c), [`71052af`](https://github.com/better-auth/better-auth/commit/71052af880e62e2a3ce8e4a200880e020c309348), [`79219b4`](https://github.com/better-auth/better-auth/commit/79219b4f8e8b4cff0e184333fc46ef64e3c47e2e), [`79219b4`](https://github.com/better-auth/better-auth/commit/79219b4f8e8b4cff0e184333fc46ef64e3c47e2e)]:
  - better-auth@1.7.22
  - @better-auth/core@1.7.22
  - @better-auth/telemetry@1.7.22

## 1.7.21

### Patch Changes

- Updated dependencies [[`4739122`](https://github.com/better-auth/better-auth/commit/4739122fa67c77cde71c4d1b60d84483fc1bf11b), [`a277020`](https://github.com/better-auth/better-auth/commit/a277020fa3f0f379e153d008daad64267dc39227), [`1c3410a`](https://github.com/better-auth/better-auth/commit/1c3410a5c3af5bb93505c8da3671f538b286d6b1), [`9105261`](https://github.com/better-auth/better-auth/commit/91052614cb82051d19d4290c09aaaf2059585ede), [`c3a94c5`](https://github.com/better-auth/better-auth/commit/c3a94c546af3c3bf4573f254b666facb4a94fc2d), [`9b40ac6`](https://github.com/better-auth/better-auth/commit/9b40ac62af33d16952778bc3acfc0dc86d25a84a), [`b0ced9d`](https://github.com/better-auth/better-auth/commit/b0ced9d2576db02f5c41b493e07e847d5a260e4d), [`5c12074`](https://github.com/better-auth/better-auth/commit/5c120747e4d5ab37f1fa71fee11653ade82739bc), [`1a79da5`](https://github.com/better-auth/better-auth/commit/1a79da50672c8a7ccea89c93b11b25aea86262be), [`2d10ae7`](https://github.com/better-auth/better-auth/commit/2d10ae733eacab919ce13413ac9e840f2ea7f1c6), [`e64f624`](https://github.com/better-auth/better-auth/commit/e64f62427300a1fb6885c0ceb494818f77684a82), [`ef4d4f7`](https://github.com/better-auth/better-auth/commit/ef4d4f7dc457fc78b0414e9c6a60827a7a3eab0e)]:
  - @better-auth/core@1.7.21
  - better-auth@1.7.21
  - @better-auth/telemetry@1.7.21

## 1.7.20

### Patch Changes

- Updated dependencies [[`a3f50d0`](https://github.com/better-auth/better-auth/commit/a3f50d064dd3bd1ee8a83a687ea54428aaec8997)]:
  - @better-auth/core@1.7.20
  - better-auth@1.7.20
  - @better-auth/telemetry@1.7.20

## 1.7.19

### Patch Changes

- [#12305](https://github.com/better-auth/better-auth/pull/12305) [`de6ef28`](https://github.com/better-auth/better-auth/commit/de6ef28b86c002c3a3683861d803daf482ec603f) Thanks [@bytaesu](https://github.com/bytaesu)! - Fixed CLI errors that printed a stack trace instead of the cause. Config and database errors now show their message, a mistyped `--config` path says the file doesn't exist, and `auth mcp` and `auth ai` no longer report success after a failed step.

- [#12275](https://github.com/better-auth/better-auth/pull/12275) [`56a849b`](https://github.com/better-auth/better-auth/commit/56a849bb7c9aee7c786616cb2a143d71d1d66673) Thanks [@bytaesu](https://github.com/bytaesu)! - Fixed the CLI exiting with code 0 after a canceled or failed run, so scripts no longer continue as if it succeeded. Canceling a prompt or pressing Ctrl+C now exits with 130, and failures such as a missing configuration file or a failed `auth mcp` setup exit with 1.

- [#12286](https://github.com/better-auth/better-auth/pull/12286) [`9a5b6ac`](https://github.com/better-auth/better-auth/commit/9a5b6acda7bbe22324d32709b5b8fac2c01b7eda) Thanks [@bytaesu](https://github.com/bytaesu)! - Fixed CLI commands hanging or exiting with code 0 at a prompt in CI or without a terminal. They now exit with code 2 and name what they need instead, such as `--yes`. Prompts now appear on stderr, so redirecting stdout no longer hides them.

- [#12287](https://github.com/better-auth/better-auth/pull/12287) [`6a32d8e`](https://github.com/better-auth/better-auth/commit/6a32d8e69604825269151b763e8bf6e840273446) Thanks [@bytaesu](https://github.com/bytaesu)! - Fixed CLI notices mixing into the output of `auth info` and `auth secret`. `auth info --json --copy` now prints valid JSON, and `auth secret` prints only the `BETTER_AUTH_SECRET` line on stdout. Messages from `auth login` and `auth logout` now go to stderr, and `auth info` shows its tips only in an interactive terminal.

- Updated dependencies [[`a10121d`](https://github.com/better-auth/better-auth/commit/a10121d33cfccc525c79777319288d220940164b), [`c41f8ff`](https://github.com/better-auth/better-auth/commit/c41f8ff08755c4b493a82b89d5f4555a4998c122), [`e786566`](https://github.com/better-auth/better-auth/commit/e786566dc553b3e21a9bdec0e7c4777dfb51bacf), [`ac778b7`](https://github.com/better-auth/better-auth/commit/ac778b70e9c35ce3fb13014fe7122f8faa1cd178), [`5eb69d8`](https://github.com/better-auth/better-auth/commit/5eb69d8371aac809c81b16b08f82f05a448c5583), [`8412a5f`](https://github.com/better-auth/better-auth/commit/8412a5f43b724648b3faaa452bec0a6ba8e01765), [`4b0327b`](https://github.com/better-auth/better-auth/commit/4b0327bfa363395fdba24bd51bdf18668e62657d), [`2d5ef64`](https://github.com/better-auth/better-auth/commit/2d5ef64daee607af5ff2175262dc387a767f7e35), [`5f0a0fc`](https://github.com/better-auth/better-auth/commit/5f0a0fcef3b15ea4a657a08a46b71df96ada77cc), [`89e74b8`](https://github.com/better-auth/better-auth/commit/89e74b81e554e2a4edc5bf925adad59dfdace734), [`525bd7a`](https://github.com/better-auth/better-auth/commit/525bd7a7d866012c88f0fff2c488d352a6eb8f2e), [`34ee100`](https://github.com/better-auth/better-auth/commit/34ee1008d8269d32b875e2743b9805090863f2f4), [`23a60a3`](https://github.com/better-auth/better-auth/commit/23a60a31f42ab9f78f3db976d232df37f8414e9d), [`29e45f8`](https://github.com/better-auth/better-auth/commit/29e45f84d5946a002330b56dc07600a156984a2c)]:
  - better-auth@1.7.19
  - @better-auth/core@1.7.19
  - @better-auth/telemetry@1.7.19

## 1.7.18

### Patch Changes

- Updated dependencies [[`9e2a0ec`](https://github.com/better-auth/better-auth/commit/9e2a0ecbe7c976a291d214f8e709cfd1f7619c65), [`85f4342`](https://github.com/better-auth/better-auth/commit/85f4342472522e91c7a263184962b55d5586778e), [`9342a73`](https://github.com/better-auth/better-auth/commit/9342a73e3635719011828c798e276c0f908792de), [`278bb28`](https://github.com/better-auth/better-auth/commit/278bb28191fbf16a4df38fce434727c4950991bd)]:
  - better-auth@1.7.18
  - @better-auth/core@1.7.18
  - @better-auth/telemetry@1.7.18

## 1.7.17

### Patch Changes

- Updated dependencies [[`b6a87ad`](https://github.com/better-auth/better-auth/commit/b6a87ad96f443805eef45f20feed37f867a5f6a7), [`cff7c1c`](https://github.com/better-auth/better-auth/commit/cff7c1ceda1fb4446b033b897c84d3cff92c2019), [`16aa412`](https://github.com/better-auth/better-auth/commit/16aa41252139533922a4f6324d9a83f36e160eeb), [`9150314`](https://github.com/better-auth/better-auth/commit/9150314da38bfe1d0da718db1e828a41c21f5d3f), [`f5be351`](https://github.com/better-auth/better-auth/commit/f5be35166ea9f1d2ea81b9eb2d42e36db0d04e69), [`98bcd98`](https://github.com/better-auth/better-auth/commit/98bcd9849c3e392f70d15e768795279109d7c90e), [`fbff537`](https://github.com/better-auth/better-auth/commit/fbff53792533ef5b9b96a6457d77bd71aff8e071)]:
  - better-auth@1.7.17
  - @better-auth/core@1.7.17
  - @better-auth/telemetry@1.7.17

## 1.7.16

### Patch Changes

- Updated dependencies [[`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e), [`f25081a`](https://github.com/better-auth/better-auth/commit/f25081ac0476a9a4295f7a9736ae7239974c7b1e)]:
  - better-auth@1.7.16
  - @better-auth/core@1.7.16
  - @better-auth/telemetry@1.7.16

## 1.7.15

### Patch Changes

- [#12111](https://github.com/better-auth/better-auth/pull/12111) [`ace1f27`](https://github.com/better-auth/better-auth/commit/ace1f27794c0a4c213144690a4cf705232e9fb6b) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth ai` no longer overwrites an MCP config file it cannot parse, such as one with comments or trailing commas. It leaves the file unchanged and prints the config to add manually.

- [#12110](https://github.com/better-auth/better-auth/pull/12110) [`9dddbf4`](https://github.com/better-auth/better-auth/commit/9dddbf4f60b459a9dff065a3e8e738e861628982) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth login` and `auth logout` now run directly instead of re-launching the CLI through `npx auth@latest` in an endless loop.

- [#12148](https://github.com/better-auth/better-auth/pull/12148) [`1f0bde1`](https://github.com/better-auth/better-auth/commit/1f0bde1fdbee14b2e281dad2a0a3dcbf129b4995) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth init` no longer hangs when it runs the database migration, and no longer prints a debug line for path aliases.

- [#12118](https://github.com/better-auth/better-auth/pull/12118) [`514f8a2`](https://github.com/better-auth/better-auth/commit/514f8a2f970f11a7606e1533db40b867326e11e7) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth init` now generates an `app/routes/api.auth.$.ts` resource route that mounts `auth.handler` for Remix and React Router v7 projects, instead of a second auth instance with an unsupported database option.

- Updated dependencies [[`7769e91`](https://github.com/better-auth/better-auth/commit/7769e91a3e126335f0a67c08d40ec5a4723bfd36), [`3f17193`](https://github.com/better-auth/better-auth/commit/3f17193023ed76a174a1564352cf0cbb7cddb948), [`804ba8a`](https://github.com/better-auth/better-auth/commit/804ba8aa3a07b8840804960f24ec93c0ff61ce11), [`1391673`](https://github.com/better-auth/better-auth/commit/1391673e2cdba75240dd6ff67f7de94b72076449), [`f63fb0e`](https://github.com/better-auth/better-auth/commit/f63fb0ec275d4ed810fbe2561af8d839c7b5f069), [`9ef0c5b`](https://github.com/better-auth/better-auth/commit/9ef0c5bda9c5ebc46d2c5d93fc0874893d1c6256), [`4cdcb1c`](https://github.com/better-auth/better-auth/commit/4cdcb1c002c1e13ca3aeca1e1d88be46b17dcbb9), [`6e7fa27`](https://github.com/better-auth/better-auth/commit/6e7fa279a52e5e31091e6bda78ab5d56a5c50d24), [`264de2b`](https://github.com/better-auth/better-auth/commit/264de2b8974277e7a9eb8bef3a4e2ca1eef8e68a)]:
  - better-auth@1.7.15
  - @better-auth/core@1.7.15
  - @better-auth/telemetry@1.7.15

## 1.7.14

### Patch Changes

- Updated dependencies [[`d2cb7f5`](https://github.com/better-auth/better-auth/commit/d2cb7f56ca2e9faa9b1522117570c438aa367484), [`2947ab7`](https://github.com/better-auth/better-auth/commit/2947ab76c3a141f205813de9201661ee21e327c2)]:
  - better-auth@1.7.14
  - @better-auth/core@1.7.14
  - @better-auth/telemetry@1.7.14

## 1.7.13

### Patch Changes

- Updated dependencies [[`2712441`](https://github.com/better-auth/better-auth/commit/2712441e355204389c88a7eb546974cce1936b5f), [`1cf4b2c`](https://github.com/better-auth/better-auth/commit/1cf4b2c8f5bffdbdb101f11a6fefedbab6cf2994), [`9cb95fe`](https://github.com/better-auth/better-auth/commit/9cb95fe3d0f5b3bdd08522b42ef362739dc1597a)]:
  - @better-auth/core@1.7.13
  - better-auth@1.7.13
  - @better-auth/telemetry@1.7.13

## 1.7.12

### Patch Changes

- Updated dependencies [[`681aa5c`](https://github.com/better-auth/better-auth/commit/681aa5c4439a5845e027d41eda01b84acc9c58b6), [`4bc78ba`](https://github.com/better-auth/better-auth/commit/4bc78baa83aecea47ff30062d68820a578efeed3), [`876608d`](https://github.com/better-auth/better-auth/commit/876608da86036d9ca4b5c2a37ed0b01e29264e52), [`fb48619`](https://github.com/better-auth/better-auth/commit/fb48619083d292639797eaa3c7168a010f1e3308), [`681aa5c`](https://github.com/better-auth/better-auth/commit/681aa5c4439a5845e027d41eda01b84acc9c58b6), [`083a743`](https://github.com/better-auth/better-auth/commit/083a74329be51ed35c1981524f9c543984f08bd3), [`b18e3b8`](https://github.com/better-auth/better-auth/commit/b18e3b8fdfe3d6a03bfdf18b34ed8667459d85dd), [`492134a`](https://github.com/better-auth/better-auth/commit/492134aeba6707bdfb371cf8ef817c945d6fb44f)]:
  - @better-auth/core@1.7.12
  - better-auth@1.7.12
  - @better-auth/telemetry@1.7.12

## 1.7.11

### Patch Changes

- Updated dependencies [[`ce96569`](https://github.com/better-auth/better-auth/commit/ce965696d1f8695e96e6b88490fc8ea2f8ab78ae), [`2f6ca3f`](https://github.com/better-auth/better-auth/commit/2f6ca3f370e80081d911a5e95a39393920b6d22e), [`bd65db0`](https://github.com/better-auth/better-auth/commit/bd65db02c1e7c854dc6090bd1e3885fc0cd55ec8), [`37a75c9`](https://github.com/better-auth/better-auth/commit/37a75c95d148e0db4f29f30cabcd2ceb26bc7085), [`dfd8dd2`](https://github.com/better-auth/better-auth/commit/dfd8dd287a4cfeb1d3541bb4e004e8f33edce15f)]:
  - @better-auth/core@1.7.11
  - better-auth@1.7.11
  - @better-auth/telemetry@1.7.11

## 1.7.10

### Patch Changes

- Updated dependencies [[`fedd055`](https://github.com/better-auth/better-auth/commit/fedd05586c5a7ee2eb6b8d16b88b08dfb7e16a89), [`eebd47a`](https://github.com/better-auth/better-auth/commit/eebd47a0e7103caae35e4ac46971e293d1579594), [`bbd0a19`](https://github.com/better-auth/better-auth/commit/bbd0a19c30fc384213d1e98b9a8a54a903a0b574), [`09d07e6`](https://github.com/better-auth/better-auth/commit/09d07e6feac8c0173551c9cbaee222d403c31fd9), [`eaecb72`](https://github.com/better-auth/better-auth/commit/eaecb7229eeef5cfd763477b12f7dd2e44b89e51), [`88c9a37`](https://github.com/better-auth/better-auth/commit/88c9a378562fcb240085bd803a243062e2d28f47), [`0cf1f7c`](https://github.com/better-auth/better-auth/commit/0cf1f7c6bc7b9870b276fdf7d9f5c38af6dbaa30), [`414e845`](https://github.com/better-auth/better-auth/commit/414e845f128011369b451a3ffd15d8d314351cdb)]:
  - @better-auth/core@1.7.10
  - better-auth@1.7.10
  - @better-auth/telemetry@1.7.10

## 1.7.9

### Patch Changes

- Updated dependencies [[`6edaa61`](https://github.com/better-auth/better-auth/commit/6edaa61e629625909a97d191809473030f24a2b6)]:
  - better-auth@1.7.9
  - @better-auth/core@1.7.9
  - @better-auth/telemetry@1.7.9

## 1.7.8

### Patch Changes

- Updated dependencies [[`4175b34`](https://github.com/better-auth/better-auth/commit/4175b34a8f70d5abb542ac7fc205dc42f564c03a), [`b1cfc1e`](https://github.com/better-auth/better-auth/commit/b1cfc1ec1e006a52654c5441422fa26c240ee123), [`435645e`](https://github.com/better-auth/better-auth/commit/435645e5eb6fcd0a3a9a2bbd1fd486f47ff4c4cc), [`678c555`](https://github.com/better-auth/better-auth/commit/678c555beb533c1416c1411a0d77129de2e97d31), [`193efff`](https://github.com/better-auth/better-auth/commit/193efff3d290740b1fd7c564b4b9b6f18343d05e), [`369176e`](https://github.com/better-auth/better-auth/commit/369176e7f6201b4170269991bd3a14d3722eda41), [`352d04c`](https://github.com/better-auth/better-auth/commit/352d04c8eb40c597a54da8667d68e05a1cb69426), [`e9d9921`](https://github.com/better-auth/better-auth/commit/e9d99212174c231559b8f75679fc0464dfd4345f), [`e78f15a`](https://github.com/better-auth/better-auth/commit/e78f15aa316bedeaf53a654bb07d4a222ca5e578), [`1bd5c37`](https://github.com/better-auth/better-auth/commit/1bd5c37884f95766c737e35f4be86dfb46d31d36), [`766cfb3`](https://github.com/better-auth/better-auth/commit/766cfb3f42f08665bd52b25b035d0041f000373d), [`60525e0`](https://github.com/better-auth/better-auth/commit/60525e08fd8f4c10385bcd9f215224a2144ef94a), [`c46992f`](https://github.com/better-auth/better-auth/commit/c46992f6ce548fad0f26f5f07dc8525893e8196c), [`916ef5c`](https://github.com/better-auth/better-auth/commit/916ef5c5307103d9bea44446a40da5d31de2b3fe), [`1d95ebf`](https://github.com/better-auth/better-auth/commit/1d95ebf3fe9a788d9b6566495e0016e60d1fd7fd), [`6214610`](https://github.com/better-auth/better-auth/commit/62146108c70bbba57aab034bc79f98f016147e78), [`c68b2cd`](https://github.com/better-auth/better-auth/commit/c68b2cd8a5a03012ea77071ce74a7708210ea5a9), [`2627237`](https://github.com/better-auth/better-auth/commit/2627237fae3d02c53b3ba68b3812cbc31905a24b), [`3d1f008`](https://github.com/better-auth/better-auth/commit/3d1f008ae381dec01751725b7422985c84c74aae), [`67743ed`](https://github.com/better-auth/better-auth/commit/67743ed6e8d873114b723fc5c196aea17a870509), [`f0ce580`](https://github.com/better-auth/better-auth/commit/f0ce580fbdfd62bba262fb5c3625736197fd0eac), [`c46d2a6`](https://github.com/better-auth/better-auth/commit/c46d2a6ac4442b2b9d2f301619a9f1b9ef400f55), [`07a0938`](https://github.com/better-auth/better-auth/commit/07a09389ef00c0fc322983f2eca463194c642865), [`92dfcea`](https://github.com/better-auth/better-auth/commit/92dfceaa14c287543f7cf62239641f4f7406cfb2), [`e15625f`](https://github.com/better-auth/better-auth/commit/e15625ff382a2dd9ea41e7d142d4098f6a8715a2), [`a9f455d`](https://github.com/better-auth/better-auth/commit/a9f455d586f4124bf8c544345f47130a93580103), [`9725f1b`](https://github.com/better-auth/better-auth/commit/9725f1b361a0b5db8a1b519e3c5aacae3ed2fb98)]:
  - better-auth@1.7.8
  - @better-auth/core@1.7.8
  - @better-auth/telemetry@1.7.8

## 1.7.7

### Patch Changes

- Updated dependencies [[`4186e36`](https://github.com/better-auth/better-auth/commit/4186e36d1505f881585dea03353a4fc4ff864474), [`8620aa9`](https://github.com/better-auth/better-auth/commit/8620aa94fdb9e158824cbba0d0fcf364143c56fe), [`55cb92e`](https://github.com/better-auth/better-auth/commit/55cb92e940e6ac26e746bbb06b92c445050cdb09), [`69defbc`](https://github.com/better-auth/better-auth/commit/69defbcabae430ca48e4ff1088c52a051566905e), [`ac54bfd`](https://github.com/better-auth/better-auth/commit/ac54bfd67821a7607533af2059858b12bc54e26a), [`ac54bfd`](https://github.com/better-auth/better-auth/commit/ac54bfd67821a7607533af2059858b12bc54e26a)]:
  - better-auth@1.7.7
  - @better-auth/core@1.7.7
  - @better-auth/telemetry@1.7.7

## 1.7.6

### Patch Changes

- [#11314](https://github.com/better-auth/better-auth/pull/11314) [`dcaa5a7`](https://github.com/better-auth/better-auth/commit/dcaa5a7869d83204a5cdac5ca2092a8fd218f062) Thanks [@bytaesu](https://github.com/bytaesu)! - Add read-only `check` and `check schema` commands to validate the configured adapter schema on demand.

- Updated dependencies [[`af88385`](https://github.com/better-auth/better-auth/commit/af883851ae9c3b55c0d8240fabea3dc797cd5cd0), [`2fa501c`](https://github.com/better-auth/better-auth/commit/2fa501cdf9e022d5f7241fabce1a67f1828d777b), [`d41e2ca`](https://github.com/better-auth/better-auth/commit/d41e2caf1a5bf09afc916087b739e0a5d00ab5c5), [`3d0efa3`](https://github.com/better-auth/better-auth/commit/3d0efa308d575c4aa184d65deaf29f2626add8fd), [`631ac29`](https://github.com/better-auth/better-auth/commit/631ac296a55ccecf51a7995e89a3e528a5f782da), [`8853419`](https://github.com/better-auth/better-auth/commit/88534192c1d0fd62b108b568243a134e6df61ab1), [`2ee1545`](https://github.com/better-auth/better-auth/commit/2ee1545f244d87e5edd6a003b48b90a5539f8afa), [`fc45d08`](https://github.com/better-auth/better-auth/commit/fc45d08b26ac8e433fc7899a12be392cc52735ba)]:
  - better-auth@1.7.6
  - @better-auth/core@1.7.6
  - @better-auth/telemetry@1.7.6

## 1.7.5

### Patch Changes

- Updated dependencies [[`e56c45b`](https://github.com/better-auth/better-auth/commit/e56c45bddb8ca859175a47ab345b6c6dcc6da5d7), [`8d37cc3`](https://github.com/better-auth/better-auth/commit/8d37cc3b7732a04908b28d8abb7f010a286d6c43), [`348fc26`](https://github.com/better-auth/better-auth/commit/348fc26c9904d800cd471947ba98abb5e8431b60), [`cb627eb`](https://github.com/better-auth/better-auth/commit/cb627ebeb174d9a35ccc79018110bbc7a50a6fb8), [`dae97ed`](https://github.com/better-auth/better-auth/commit/dae97ed932a084a11faa96a2e1abf052fc85d2ea), [`133f6a2`](https://github.com/better-auth/better-auth/commit/133f6a27175ba21193742564d94aebfc9ec89920)]:
  - better-auth@1.7.5
  - @better-auth/core@1.7.5
  - @better-auth/telemetry@1.7.5

## 1.7.4

### Patch Changes

- Updated dependencies [[`3ff842a`](https://github.com/better-auth/better-auth/commit/3ff842ab7fdf60746b5d7bd8c27becd2d0a79c2e), [`3f890eb`](https://github.com/better-auth/better-auth/commit/3f890eb631e0278045b3b5b40d29b11bd9d4c332), [`c1756a2`](https://github.com/better-auth/better-auth/commit/c1756a22745d4580425559b8800acc6e9a70e30f), [`9b9638e`](https://github.com/better-auth/better-auth/commit/9b9638ec99057ade649280fa1447408238158f1c)]:
  - @better-auth/core@1.7.4
  - better-auth@1.7.4
  - @better-auth/telemetry@1.7.4

## 1.7.3

### Patch Changes

- [#11100](https://github.com/better-auth/better-auth/pull/11100) [`b489373`](https://github.com/better-auth/better-auth/commit/b4893737325a8b1073a40aa25b3111b38d579a16) Thanks [@bytaesu](https://github.com/bytaesu)! - Add Codex as a supported target for configuring the Better Auth documentation MCP server.

- [#11179](https://github.com/better-auth/better-auth/pull/11179) [`352d012`](https://github.com/better-auth/better-auth/commit/352d012bd54e613782bf4af22aae24443541c77c) Thanks [@bytaesu](https://github.com/bytaesu)! - Validate Drizzle schema objects and generated Prisma client models during initialization, including in production, and report mismatches with guidance for fixing them. These checks do not query the database and cannot detect unapplied migrations.

  For Prisma clients whose model metadata omits nullability, `auth generate` reports required fields that Better Auth never writes by reading the existing Prisma schema. Set `advanced.database.validateSchema: false` to disable runtime validation.

- [#11140](https://github.com/better-auth/better-auth/pull/11140) [`b95b7b3`](https://github.com/better-auth/better-auth/commit/b95b7b31e70a20f644bc5f8ff404b43832a8d019) Thanks [@bytaesu](https://github.com/bytaesu)! - Allow `auth init` to finish when a generated setup has no dependencies in one of its install groups, and preserve useful package-manager output when an installation fails.

- [#9908](https://github.com/better-auth/better-auth/pull/9908) [`76d311f`](https://github.com/better-auth/better-auth/commit/76d311f4b94799496ddfc0be7d03db1731f4b2a6) Thanks [@harshil1712](https://github.com/harshil1712)! - Add Cloudflare as a built-in social provider, with support for client-secret authentication and PKCE clients without a secret.

- [#11178](https://github.com/better-auth/better-auth/pull/11178) [`be0e007`](https://github.com/better-auth/better-auth/commit/be0e007e20ea310aa533acf49edfae34cfc797a9) Thanks [@bytaesu](https://github.com/bytaesu)! - Report missing tables, missing columns, and required columns Better Auth never writes during initialization, with guidance for fixing them. Kysely checks the live database schema. Authentication requests await the same check and are rejected if the schema does not match.

  Validation is enabled by default, including in production. Set `advanced.database.validateSchema: false` to disable runtime validation. `auth migrate` refuses to apply changes when required unwritten columns need manual repair.

- [#11126](https://github.com/better-auth/better-auth/pull/11126) [`5024647`](https://github.com/better-auth/better-auth/commit/5024647392141b41cc9a05e1e3112a2bae5fcb15) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth info` now reports installed package versions instead of declared dependency specifiers, including catalog and workspace references.

- [#11127](https://github.com/better-auth/better-auth/pull/11127) [`8bb6847`](https://github.com/better-auth/better-auth/commit/8bb68479f53b14853a086f15402211606968ea72) Thanks [@bytaesu](https://github.com/bytaesu)! - `auth upgrade` now skips non-semver dependency specifiers, including pnpm catalogs, with a clear warning instead of crashing.

- Updated dependencies [[`3660f06`](https://github.com/better-auth/better-auth/commit/3660f062d6e7a9b02e3fc8eee5b99482117ebba0), [`5bd7096`](https://github.com/better-auth/better-auth/commit/5bd709640a14e03972420bbfe778e3c732df80d5), [`352d012`](https://github.com/better-auth/better-auth/commit/352d012bd54e613782bf4af22aae24443541c77c), [`7ec7146`](https://github.com/better-auth/better-auth/commit/7ec71461f1b3dcc0f9852ced5cc1ed7252ded4f2), [`76d311f`](https://github.com/better-auth/better-auth/commit/76d311f4b94799496ddfc0be7d03db1731f4b2a6), [`3e9e197`](https://github.com/better-auth/better-auth/commit/3e9e19746e609004da31bea3356c0059611d9ed4), [`157ec8d`](https://github.com/better-auth/better-auth/commit/157ec8d8799ddda642f2fe40120fc364660a8864), [`c47b765`](https://github.com/better-auth/better-auth/commit/c47b76517d235d7cde07a1b4717f76b8f71a675f), [`2d5c63d`](https://github.com/better-auth/better-auth/commit/2d5c63d512164d4e18c5e67b79a9c7d19b27b669), [`baa08f4`](https://github.com/better-auth/better-auth/commit/baa08f4ee674f5cc39624063847c89f1bea73186), [`a9d8c12`](https://github.com/better-auth/better-auth/commit/a9d8c12d14b99a2df35ae2fba98ad4e4bc512ad5), [`9fc7498`](https://github.com/better-auth/better-auth/commit/9fc749867592536b6e472381581cee8f00f6b59b), [`9e36635`](https://github.com/better-auth/better-auth/commit/9e36635eb2fbf27d58c70d3361724335ba9a9951), [`be0e007`](https://github.com/better-auth/better-auth/commit/be0e007e20ea310aa533acf49edfae34cfc797a9), [`a2bae0c`](https://github.com/better-auth/better-auth/commit/a2bae0cad04ccc23c40555c77f86b0da1ba40ebc), [`1a1b7d5`](https://github.com/better-auth/better-auth/commit/1a1b7d56f51cb9ce6b06334b22fcbfa0d52be05a), [`0bb0dbf`](https://github.com/better-auth/better-auth/commit/0bb0dbf6f38ab53a0c1f2fb639acd7bd602e2a24), [`2220ee7`](https://github.com/better-auth/better-auth/commit/2220ee726934de3aa128d5b4114391be8e9570cc), [`5fe5bc2`](https://github.com/better-auth/better-auth/commit/5fe5bc21d1bf699655054192f4f833bcc33d0ba4), [`74a7369`](https://github.com/better-auth/better-auth/commit/74a7369179cc6ab9fc2a9f13a67b33e8c00aa9ac), [`e16b40a`](https://github.com/better-auth/better-auth/commit/e16b40aeadde4203c883f121e7e5f7a2ec04d6b2), [`c0444dc`](https://github.com/better-auth/better-auth/commit/c0444dc97928f46978c42083083d3b8642b89493)]:
  - better-auth@1.7.3
  - @better-auth/core@1.7.3
  - @better-auth/telemetry@1.7.3

## 1.7.2

### Patch Changes

- Updated dependencies [[`557e19b`](https://github.com/better-auth/better-auth/commit/557e19bfad0f2d2842903ddb1e768a0506aceaea), [`64da15b`](https://github.com/better-auth/better-auth/commit/64da15b0b1ca078d80f115ee0a5bd9ad4ca4d64e), [`d5d889b`](https://github.com/better-auth/better-auth/commit/d5d889bfd8708601d8f27526d35fb9568450b51e), [`b4ad5a1`](https://github.com/better-auth/better-auth/commit/b4ad5a110ca4f2e043c0f23a8e5f87e0b31c3fc6), [`c7a5c1a`](https://github.com/better-auth/better-auth/commit/c7a5c1a7ed65a5169e98bd347df91b16bb394692), [`78f0c39`](https://github.com/better-auth/better-auth/commit/78f0c3922c273de29bd0b77213fbc37cc3b5917e), [`ce8a3ab`](https://github.com/better-auth/better-auth/commit/ce8a3ab5442fdd388f3b1346b71292cf617c3146), [`a021eaf`](https://github.com/better-auth/better-auth/commit/a021eafaf235dd08c0835d91ee714aca24c4605e), [`c8dcfa5`](https://github.com/better-auth/better-auth/commit/c8dcfa57e11e22325dbb2a0cc1af6775f41b1315), [`fced1a5`](https://github.com/better-auth/better-auth/commit/fced1a5d360c14e6358f88dedc9014ff862873f1), [`f6891a2`](https://github.com/better-auth/better-auth/commit/f6891a2d2d4f7ead7e9b13e65316a0cbd88f3fe4), [`e1d4011`](https://github.com/better-auth/better-auth/commit/e1d40116e2b6a797372ac82b9feea39f57285632), [`649818a`](https://github.com/better-auth/better-auth/commit/649818a2969594e58147a2cc08157812ea0b75ef)]:
  - @better-auth/core@1.7.2
  - better-auth@1.7.2
  - @better-auth/telemetry@1.7.2

## 1.7.1

### Patch Changes

- [#10863](https://github.com/better-auth/better-auth/pull/10863) [`845bbd1`](https://github.com/better-auth/better-auth/commit/845bbd1de682ab87e03ce925f85087da81249a4e) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - `auth migrate` no longer attempts to add a required column with no default value to a table that already has rows. It stops with an error naming the column and the backfill to run first. Previously the generated statement failed on SQLite, Postgres, and SQL Server; on MySQL it filled the new column with an empty string for every existing row and reported success. If `auth migrate` already ran against a MySQL database on 1.7, run the check in the upgrade guide's account identity section.

  `getMigrations` throws the new `UnsafeMigrationError` (exported from `better-auth/db/migration`) for this refusal, so callers can distinguish it from other migration errors such as an index-definition conflict.

  `auth generate` still emits the statements for external migration tooling, with a comment banner naming any column that needs a manual backfill first.

  A required field whose database column is still nullable logs a warning instead of blocking the migration.

  A CLI command that fails now prints its error and exits with a non-zero code instead of an unhandled promise rejection.

- Updated dependencies [[`845bbd1`](https://github.com/better-auth/better-auth/commit/845bbd1de682ab87e03ce925f85087da81249a4e)]:
  - better-auth@1.7.1
  - @better-auth/core@1.7.1
  - @better-auth/telemetry@1.7.1

## 1.7.0

### Minor Changes

- [#9501](https://github.com/better-auth/better-auth/pull/9501) [`526aa32`](https://github.com/better-auth/better-auth/commit/526aa322efd648cc2d2583897ab3d24ba565fa6f) Thanks [@bytaesu](https://github.com/bytaesu)! - The CLI now auto-detects auth configs that export the same instance as both a named export and the default export (e.g. `export const auth = betterAuth(...); export default auth;`). Previously such configs failed when no explicit `--config` path was passed.

- [#10170](https://github.com/better-auth/better-auth/pull/10170) [`6ddb555`](https://github.com/better-auth/better-auth/commit/6ddb5554c01da4df6c637013dac7ea4ec8a43b52) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The `auth` CLI now requires Node.js 22.12 or newer, following its upgrade to Commander 15. Update your Node.js runtime before upgrading the CLI.

- [#10402](https://github.com/better-auth/better-auth/pull/10402) [`763a267`](https://github.com/better-auth/better-auth/commit/763a2671c5372d88c291881977c8a1c2e29034b1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugin database schemas can now define named or generated table-level indexes across multiple fields. SQL migrations and generated Drizzle or Prisma schemas resolve configured table and column names consistently, while the MongoDB adapter creates the same indexes before the first index-enforcing write.

- [#9547](https://github.com/better-auth/better-auth/pull/9547) [`15bb169`](https://github.com/better-auth/better-auth/commit/15bb1690b274b9f1e2a58c5db039bd240dc5e99b) Thanks [@GautamBytes](https://github.com/GautamBytes)! - Add a `create-admin` CLI command for creating an initial admin user through the configured Better Auth instance.

### Patch Changes

- [#10770](https://github.com/better-auth/better-auth/pull/10770) [`692b22c`](https://github.com/better-auth/better-auth/commit/692b22c517011444f812fe21c206e399e35e8417) Thanks [@ping-maxwell](https://github.com/ping-maxwell)! - Export the generated `pgSchema` binding so drizzle-kit can emit `CREATE SCHEMA` for custom PostgreSQL namespaces.

- Updated dependencies [[`4e8e4c7`](https://github.com/better-auth/better-auth/commit/4e8e4c7fc5fb2723144cbf41c4a1bfa28de8d671), [`0cbaf81`](https://github.com/better-auth/better-auth/commit/0cbaf81bed9dec4c56880ee78a532262386e1ec5), [`b36c38f`](https://github.com/better-auth/better-auth/commit/b36c38f9842d3416689340552989449a32007819), [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71), [`6782647`](https://github.com/better-auth/better-auth/commit/6782647d7c2d248246f9ef3980e656725c29ce64), [`73541c1`](https://github.com/better-auth/better-auth/commit/73541c119041113b1909fe244ff4b8210618b5b5), [`763a267`](https://github.com/better-auth/better-auth/commit/763a2671c5372d88c291881977c8a1c2e29034b1), [`bf39cbf`](https://github.com/better-auth/better-auth/commit/bf39cbf13f3b934f728cde72b1e7ebdc4c85f641), [`081d3c3`](https://github.com/better-auth/better-auth/commit/081d3c379c720926295067d878c421b5e8684c78), [`49b5cf6`](https://github.com/better-auth/better-auth/commit/49b5cf650e1264ecc4c917ca193ea05c3b58a3b9), [`e014029`](https://github.com/better-auth/better-auth/commit/e0140297a59ddb59cccbcb4ba46c513de8cb86a7), [`3d04fab`](https://github.com/better-auth/better-auth/commit/3d04fababbf3efd4c46a4012f46ed9397715c2e3), [`c7d2253`](https://github.com/better-auth/better-auth/commit/c7d22539ec4f7322d9625ae2953d397c3863d097), [`ec8a38c`](https://github.com/better-auth/better-auth/commit/ec8a38c08f5cfe2d922be0f8a49f2d0fa84de799), [`430c895`](https://github.com/better-auth/better-auth/commit/430c89549060ef6bd477ed2510650b9e49bba560), [`de8394d`](https://github.com/better-auth/better-auth/commit/de8394de207bae2fe9d0b8d7e901a196c1dc08d0), [`cf8eaac`](https://github.com/better-auth/better-auth/commit/cf8eaac26e11bcdb7309d537f1730b2559963861), [`523f95c`](https://github.com/better-auth/better-auth/commit/523f95c10db24b790bbd75fe85c86c34d3465267), [`dbd302e`](https://github.com/better-auth/better-auth/commit/dbd302e422c66620cde391f6a80ab90ee34182f9), [`8784c1c`](https://github.com/better-auth/better-auth/commit/8784c1c1f4301acf96d980e5bf81ff56435e2545), [`ecd83da`](https://github.com/better-auth/better-auth/commit/ecd83daa01ec482d31667019737cb6697f03da0b), [`fe4c820`](https://github.com/better-auth/better-auth/commit/fe4c8209479cc90a4c2e8692b2d84fde26926af2), [`e53582c`](https://github.com/better-auth/better-auth/commit/e53582ce55a0ddbca62f52efeb3459523816f222), [`7fe0e2b`](https://github.com/better-auth/better-auth/commit/7fe0e2b165c17207a43863b0f1c12c401976d6b2), [`0683a5f`](https://github.com/better-auth/better-auth/commit/0683a5f36befb45ade3866c7f8057791eadeee59), [`e7eb45b`](https://github.com/better-auth/better-auth/commit/e7eb45b065903f5fccddae491696cb069814a3c8), [`7c7313c`](https://github.com/better-auth/better-auth/commit/7c7313c8189baabd11a2ecb681bd2b16eb40fa4d), [`aedcb97`](https://github.com/better-auth/better-auth/commit/aedcb974f055c3514fe0464dc53d71d45a8a1725), [`03e6c94`](https://github.com/better-auth/better-auth/commit/03e6c94e965a7e87c1d44074b8e90257cb1f1cd2), [`4f53b61`](https://github.com/better-auth/better-auth/commit/4f53b61f49b470a40ccab18fe1fe4d80f225905f), [`2196ea6`](https://github.com/better-auth/better-auth/commit/2196ea65e724830d9f1066c6593210579de586b9), [`06daf70`](https://github.com/better-auth/better-auth/commit/06daf7011e548ef5a7d513c96e3a440331977a7d), [`6f2948e`](https://github.com/better-auth/better-auth/commit/6f2948e87bb5fa14bd2174a91f7143e1eced1b87), [`e0d2b9e`](https://github.com/better-auth/better-auth/commit/e0d2b9eb9b4a515e1b73be71e1e3681faaa9b55f), [`f68044d`](https://github.com/better-auth/better-auth/commit/f68044dcfbd9fb83763249ed9509cfacbcce47be), [`91f235f`](https://github.com/better-auth/better-auth/commit/91f235f8604cd432749adf18c7bd7d658aa1519b), [`d2a79ba`](https://github.com/better-auth/better-auth/commit/d2a79bae79b88e2b28cb678f5eefd9759239b627), [`a83152e`](https://github.com/better-auth/better-auth/commit/a83152e2e884b1ac1724f95cea2056795d60e5cc), [`bb6c102`](https://github.com/better-auth/better-auth/commit/bb6c1021e8f6200e60ff852cbd95fb6841a0ec4b), [`34558bc`](https://github.com/better-auth/better-auth/commit/34558bc52b0e043021a1072f78de5f5439ae1734), [`954b664`](https://github.com/better-auth/better-auth/commit/954b664f4f251f8dd028451dab3ab43067dbf890), [`76a3342`](https://github.com/better-auth/better-auth/commit/76a33429fc2a3edcc85307bf81b9d92a95f9de6c), [`1e5b808`](https://github.com/better-auth/better-auth/commit/1e5b80847208cf839c9d45363ca19b8eab41c68a), [`93d3871`](https://github.com/better-auth/better-auth/commit/93d3871bd2f7c2fdd423c4c88a22a50b6333e656), [`652fa53`](https://github.com/better-auth/better-auth/commit/652fa53e4912837fe234651e7c7705fb35abe188), [`729c00d`](https://github.com/better-auth/better-auth/commit/729c00d74c94f558893da1e3a9ee86451d1b23da), [`97903c9`](https://github.com/better-auth/better-auth/commit/97903c9cca47f5fa62cf1d2ab86f6228db04aff0), [`6ddb555`](https://github.com/better-auth/better-auth/commit/6ddb5554c01da4df6c637013dac7ea4ec8a43b52), [`6fe9faa`](https://github.com/better-auth/better-auth/commit/6fe9faab65eb640dbe9bb762954a068586e8661c), [`ed61b47`](https://github.com/better-auth/better-auth/commit/ed61b4798e0ccedadc3b0c0e0a2d08b5d4b7ed5a), [`0de88f5`](https://github.com/better-auth/better-auth/commit/0de88f5e61d96f460e02b8a526e58acb16455d15), [`3a79aff`](https://github.com/better-auth/better-auth/commit/3a79aff58ed82e45caf04c2ee4acaf0f4d09a86c), [`973fdde`](https://github.com/better-auth/better-auth/commit/973fdde79d9746b15d5ac0427049e8a008a7705c), [`41cca60`](https://github.com/better-auth/better-auth/commit/41cca606d14e7b8a1d16da662d644ca39fe4281f), [`d701f90`](https://github.com/better-auth/better-auth/commit/d701f90e6f81ede26209a50a5100bd9914a7ad5a), [`ad35ead`](https://github.com/better-auth/better-auth/commit/ad35eadd130162565a1b93c27f3a66910dca0b0e), [`59c4c83`](https://github.com/better-auth/better-auth/commit/59c4c832fc4eed813e98b5b2c45a91cf2d4ad9e7), [`544f1c6`](https://github.com/better-auth/better-auth/commit/544f1c63c9826831d96a126fbe568d8a8a8fde68)]:
  - better-auth@1.7.0
  - @better-auth/core@1.7.0
  - @better-auth/telemetry@1.7.0

## 1.7.0-rc.6

### Patch Changes

- [#10770](https://github.com/better-auth/better-auth/pull/10770) [`692b22c`](https://github.com/better-auth/better-auth/commit/692b22c517011444f812fe21c206e399e35e8417) Thanks [@ping-maxwell](https://github.com/ping-maxwell)! - Export the generated `pgSchema` binding so drizzle-kit can emit `CREATE SCHEMA` for custom PostgreSQL namespaces.

- Updated dependencies [[`773de54`](https://github.com/better-auth/better-auth/commit/773de54b18c0e920a3542bdecaf8b42fffc0dc4b), [`2ad2928`](https://github.com/better-auth/better-auth/commit/2ad2928f967afa9f9858caecd01466ecb8686982)]:
  - better-auth@1.7.0-rc.6
  - @better-auth/core@1.7.0-rc.6
  - @better-auth/telemetry@1.7.0-rc.6

## 1.7.0-rc.5

### Patch Changes

- Updated dependencies [[`6782647`](https://github.com/better-auth/better-auth/commit/6782647d7c2d248246f9ef3980e656725c29ce64), [`081d3c3`](https://github.com/better-auth/better-auth/commit/081d3c379c720926295067d878c421b5e8684c78)]:
  - better-auth@1.7.0-rc.5
  - @better-auth/core@1.7.0-rc.5
  - @better-auth/telemetry@1.7.0-rc.5

## 1.7.0-rc.4

### Patch Changes

- Updated dependencies [[`90b5093`](https://github.com/better-auth/better-auth/commit/90b509344794b8064700371cbc04b985d0519839)]:
  - better-auth@1.7.0-rc.4
  - @better-auth/core@1.7.0-rc.4
  - @better-auth/telemetry@1.7.0-rc.4

## 1.7.0-rc.3

### Patch Changes

- Updated dependencies [[`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71), [`49b5cf6`](https://github.com/better-auth/better-auth/commit/49b5cf650e1264ecc4c917ca193ea05c3b58a3b9), [`430c895`](https://github.com/better-auth/better-auth/commit/430c89549060ef6bd477ed2510650b9e49bba560), [`5c45abc`](https://github.com/better-auth/better-auth/commit/5c45abcd2094d4a430cc84af6f9719fa0515ad71), [`ecd83da`](https://github.com/better-auth/better-auth/commit/ecd83daa01ec482d31667019737cb6697f03da0b), [`0683a5f`](https://github.com/better-auth/better-auth/commit/0683a5f36befb45ade3866c7f8057791eadeee59), [`f68044d`](https://github.com/better-auth/better-auth/commit/f68044dcfbd9fb83763249ed9509cfacbcce47be), [`d701f90`](https://github.com/better-auth/better-auth/commit/d701f90e6f81ede26209a50a5100bd9914a7ad5a), [`59c4c83`](https://github.com/better-auth/better-auth/commit/59c4c832fc4eed813e98b5b2c45a91cf2d4ad9e7)]:
  - @better-auth/core@1.7.0-rc.3
  - better-auth@1.7.0-rc.3
  - @better-auth/telemetry@1.7.0-rc.3

## 1.7.0-rc.2

### Minor Changes

- [#10402](https://github.com/better-auth/better-auth/pull/10402) [`763a267`](https://github.com/better-auth/better-auth/commit/763a2671c5372d88c291881977c8a1c2e29034b1) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Plugin database schemas can now define named or generated table-level indexes across multiple fields. SQL migrations and generated Drizzle or Prisma schemas resolve configured table and column names consistently, while the MongoDB adapter creates the same indexes before the first index-enforcing write.

### Patch Changes

- Updated dependencies [[`763a267`](https://github.com/better-auth/better-auth/commit/763a2671c5372d88c291881977c8a1c2e29034b1), [`cf8eaac`](https://github.com/better-auth/better-auth/commit/cf8eaac26e11bcdb7309d537f1730b2559963861), [`dbd302e`](https://github.com/better-auth/better-auth/commit/dbd302e422c66620cde391f6a80ab90ee34182f9), [`8784c1c`](https://github.com/better-auth/better-auth/commit/8784c1c1f4301acf96d980e5bf81ff56435e2545), [`bb6c102`](https://github.com/better-auth/better-auth/commit/bb6c1021e8f6200e60ff852cbd95fb6841a0ec4b), [`ed61b47`](https://github.com/better-auth/better-auth/commit/ed61b4798e0ccedadc3b0c0e0a2d08b5d4b7ed5a), [`0de88f5`](https://github.com/better-auth/better-auth/commit/0de88f5e61d96f460e02b8a526e58acb16455d15), [`973fdde`](https://github.com/better-auth/better-auth/commit/973fdde79d9746b15d5ac0427049e8a008a7705c)]:
  - @better-auth/core@1.7.0-rc.2
  - better-auth@1.7.0-rc.2
  - @better-auth/telemetry@1.7.0-rc.2

## 1.7.0-rc.1

### Patch Changes

- Updated dependencies [[`fe4c820`](https://github.com/better-auth/better-auth/commit/fe4c8209479cc90a4c2e8692b2d84fde26926af2)]:
  - better-auth@1.7.0-rc.1
  - @better-auth/core@1.7.0-rc.1
  - @better-auth/telemetry@1.7.0-rc.1

## 1.7.0-rc.0

### Patch Changes

- Updated dependencies []:
  - better-auth@1.7.0-rc.0
  - @better-auth/core@1.7.0-rc.0
  - @better-auth/telemetry@1.7.0-rc.0

## 1.7.0-beta.10

### Minor Changes

- [#10170](https://github.com/better-auth/better-auth/pull/10170) [`6ddb555`](https://github.com/better-auth/better-auth/commit/6ddb5554c01da4df6c637013dac7ea4ec8a43b52) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - The `auth` CLI now requires Node.js 22.12 or newer, following its upgrade to Commander 15. Update your Node.js runtime before upgrading the CLI.

### Patch Changes

- Updated dependencies [[`6ddb555`](https://github.com/better-auth/better-auth/commit/6ddb5554c01da4df6c637013dac7ea4ec8a43b52)]:
  - better-auth@1.7.0-beta.10
  - @better-auth/core@1.7.0-beta.10
  - @better-auth/telemetry@1.7.0-beta.10

## 1.7.0-beta.9

### Patch Changes

- Updated dependencies []:
  - better-auth@1.7.0-beta.9
  - @better-auth/core@1.7.0-beta.9
  - @better-auth/telemetry@1.7.0-beta.9

## 1.7.0-beta.8

### Patch Changes

- Updated dependencies [[`7c7313c`](https://github.com/better-auth/better-auth/commit/7c7313c8189baabd11a2ecb681bd2b16eb40fa4d), [`06daf70`](https://github.com/better-auth/better-auth/commit/06daf7011e548ef5a7d513c96e3a440331977a7d), [`a83152e`](https://github.com/better-auth/better-auth/commit/a83152e2e884b1ac1724f95cea2056795d60e5cc), [`97903c9`](https://github.com/better-auth/better-auth/commit/97903c9cca47f5fa62cf1d2ab86f6228db04aff0), [`3a79aff`](https://github.com/better-auth/better-auth/commit/3a79aff58ed82e45caf04c2ee4acaf0f4d09a86c)]:
  - better-auth@1.7.0-beta.8
  - @better-auth/core@1.7.0-beta.8
  - @better-auth/telemetry@1.7.0-beta.8

## 1.7.0-beta.7

### Patch Changes

- Updated dependencies [[`3d04fab`](https://github.com/better-auth/better-auth/commit/3d04fababbf3efd4c46a4012f46ed9397715c2e3), [`de8394d`](https://github.com/better-auth/better-auth/commit/de8394de207bae2fe9d0b8d7e901a196c1dc08d0)]:
  - better-auth@1.7.0-beta.7
  - @better-auth/core@1.7.0-beta.7
  - @better-auth/telemetry@1.7.0-beta.7

## 1.7.0-beta.6

### Patch Changes

- Updated dependencies [[`b36c38f`](https://github.com/better-auth/better-auth/commit/b36c38f9842d3416689340552989449a32007819), [`73541c1`](https://github.com/better-auth/better-auth/commit/73541c119041113b1909fe244ff4b8210618b5b5), [`bf39cbf`](https://github.com/better-auth/better-auth/commit/bf39cbf13f3b934f728cde72b1e7ebdc4c85f641), [`e53582c`](https://github.com/better-auth/better-auth/commit/e53582ce55a0ddbca62f52efeb3459523816f222), [`aedcb97`](https://github.com/better-auth/better-auth/commit/aedcb974f055c3514fe0464dc53d71d45a8a1725), [`2196ea6`](https://github.com/better-auth/better-auth/commit/2196ea65e724830d9f1066c6593210579de586b9), [`d2a79ba`](https://github.com/better-auth/better-auth/commit/d2a79bae79b88e2b28cb678f5eefd9759239b627), [`34558bc`](https://github.com/better-auth/better-auth/commit/34558bc52b0e043021a1072f78de5f5439ae1734), [`652fa53`](https://github.com/better-auth/better-auth/commit/652fa53e4912837fe234651e7c7705fb35abe188), [`6fe9faa`](https://github.com/better-auth/better-auth/commit/6fe9faab65eb640dbe9bb762954a068586e8661c), [`ad35ead`](https://github.com/better-auth/better-auth/commit/ad35eadd130162565a1b93c27f3a66910dca0b0e)]:
  - better-auth@1.7.0-beta.6
  - @better-auth/core@1.7.0-beta.6
  - @better-auth/telemetry@1.7.0-beta.6

## 1.7.0-beta.5

### Patch Changes

- Updated dependencies [[`0cbaf81`](https://github.com/better-auth/better-auth/commit/0cbaf81bed9dec4c56880ee78a532262386e1ec5), [`e014029`](https://github.com/better-auth/better-auth/commit/e0140297a59ddb59cccbcb4ba46c513de8cb86a7), [`ec8a38c`](https://github.com/better-auth/better-auth/commit/ec8a38c08f5cfe2d922be0f8a49f2d0fa84de799), [`7fe0e2b`](https://github.com/better-auth/better-auth/commit/7fe0e2b165c17207a43863b0f1c12c401976d6b2), [`4f53b61`](https://github.com/better-auth/better-auth/commit/4f53b61f49b470a40ccab18fe1fe4d80f225905f), [`e0d2b9e`](https://github.com/better-auth/better-auth/commit/e0d2b9eb9b4a515e1b73be71e1e3681faaa9b55f), [`91f235f`](https://github.com/better-auth/better-auth/commit/91f235f8604cd432749adf18c7bd7d658aa1519b), [`76a3342`](https://github.com/better-auth/better-auth/commit/76a33429fc2a3edcc85307bf81b9d92a95f9de6c), [`41cca60`](https://github.com/better-auth/better-auth/commit/41cca606d14e7b8a1d16da662d644ca39fe4281f)]:
  - better-auth@1.7.0-beta.5
  - @better-auth/core@1.7.0-beta.5
  - @better-auth/telemetry@1.7.0-beta.5

## 1.7.0-beta.4

### Minor Changes

- [#9547](https://github.com/better-auth/better-auth/pull/9547) [`15bb169`](https://github.com/better-auth/better-auth/commit/15bb1690b274b9f1e2a58c5db039bd240dc5e99b) Thanks [@GautamBytes](https://github.com/GautamBytes)! - Add a `create-admin` CLI command for creating an initial admin user through the configured Better Auth instance.

## 1.6.30

### Patch Changes

- Updated dependencies [[`07c1718`](https://github.com/better-auth/better-auth/commit/07c17189f58502bf038e5f22766f8a99df60ac99)]:
  - @better-auth/core@1.6.30
  - better-auth@1.6.30
  - @better-auth/telemetry@1.6.30

## 1.6.29

### Patch Changes

- Updated dependencies [[`e6e1b4e`](https://github.com/better-auth/better-auth/commit/e6e1b4e8146a84d2a2c5fe2c497c81d03dfc2ad3)]:
  - better-auth@1.6.29
  - @better-auth/core@1.6.29
  - @better-auth/telemetry@1.6.29

## 1.6.28

### Patch Changes

- Updated dependencies [[`773de54`](https://github.com/better-auth/better-auth/commit/773de54b18c0e920a3542bdecaf8b42fffc0dc4b), [`2ad2928`](https://github.com/better-auth/better-auth/commit/2ad2928f967afa9f9858caecd01466ecb8686982)]:
  - better-auth@1.6.28
  - @better-auth/core@1.6.28
  - @better-auth/telemetry@1.6.28

## 1.6.27

### Patch Changes

- [#10743](https://github.com/better-auth/better-auth/pull/10743) [`b8077b7`](https://github.com/better-auth/better-auth/commit/b8077b74ef9a80a7757220b72834349bd8de05c0) Thanks [@bytaesu](https://github.com/bytaesu)! - The upgrade command now targets the running CLI version, including prereleases, instead of the npm `latest` tag.

- Updated dependencies [[`2ae491e`](https://github.com/better-auth/better-auth/commit/2ae491eac3ece50839a0eb2d4f868c4deedac67b), [`90b5093`](https://github.com/better-auth/better-auth/commit/90b509344794b8064700371cbc04b985d0519839)]:
  - @better-auth/core@1.6.27
  - better-auth@1.6.27
  - @better-auth/telemetry@1.6.27

## 1.6.26

### Patch Changes

- Updated dependencies [[`9ede805`](https://github.com/better-auth/better-auth/commit/9ede8059b56e1415c1e8cfdd93ff72691b848bbf), [`5a811f1`](https://github.com/better-auth/better-auth/commit/5a811f1b4314b8bcf6f21c0b72de5cb67d552d97), [`d8327f1`](https://github.com/better-auth/better-auth/commit/d8327f1fea92243b6fea1b0ab183e2a989792c0c), [`e2c73fb`](https://github.com/better-auth/better-auth/commit/e2c73fbec87f5e19f6a2b5ac371bc5bba9bd49ff), [`af50c45`](https://github.com/better-auth/better-auth/commit/af50c45553a62cfb6cdcdede86828731ca00c22c), [`701cd43`](https://github.com/better-auth/better-auth/commit/701cd43babac52784d855291a6adc0cf3fba7970), [`a30e274`](https://github.com/better-auth/better-auth/commit/a30e274b5daed6057086d76b91d17abfa02196d7), [`e7b0eba`](https://github.com/better-auth/better-auth/commit/e7b0eba327e050f50764802e21484c6cabb56600), [`2b4a14f`](https://github.com/better-auth/better-auth/commit/2b4a14f180ed2eeb9692d6933064b001f66ec52c), [`7552a3b`](https://github.com/better-auth/better-auth/commit/7552a3b563fe1ae922fb65db12d005c38a12614d), [`ea38fca`](https://github.com/better-auth/better-auth/commit/ea38fcac7435137604e9b3ba2fe149a1848d0eeb), [`a03e4c1`](https://github.com/better-auth/better-auth/commit/a03e4c18677e2dc01a9b47b2a8017b92dbf9ece7)]:
  - better-auth@1.6.26
  - @better-auth/core@1.6.26
  - @better-auth/telemetry@1.6.26

## 1.6.25

### Patch Changes

- Updated dependencies [[`5124c34`](https://github.com/better-auth/better-auth/commit/5124c3487903e96223bb3f54347724bb0204bb95), [`0ffd1fb`](https://github.com/better-auth/better-auth/commit/0ffd1fb28d44a8266d62791cd4c97e263444d03b), [`7439359`](https://github.com/better-auth/better-auth/commit/743935991f9991e8243d6c3d14773b9cfca462e8)]:
  - better-auth@1.6.25
  - @better-auth/core@1.6.25
  - @better-auth/telemetry@1.6.25

## 1.6.24

### Patch Changes

- [#10302](https://github.com/better-auth/better-auth/pull/10302) [`0f2cc1b`](https://github.com/better-auth/better-auth/commit/0f2cc1b33b77850948dac4d889e5f46bba41e8d5) Thanks [@momomuchu](https://github.com/momomuchu)! - Recover when `auth generate`'s config imports the not-yet-generated `--output` file (e.g. Convex first-run `import schema from "./schema"`), by stubbing a temporary placeholder and retrying config load.

- [#10221](https://github.com/better-auth/better-auth/pull/10221) [`6f3ba45`](https://github.com/better-auth/better-auth/commit/6f3ba45639579da152b69e8e5342e02f28288670) Thanks [@paoloricciuti](https://github.com/paoloricciuti)! - fix: stub SvelteKit's explicit-environment-variables modules

- [#10352](https://github.com/better-auth/better-auth/pull/10352) [`097eecd`](https://github.com/better-auth/better-auth/commit/097eecdd16b82c9730ad145e7823be499a76e2fe) Thanks [@ping-maxwell](https://github.com/ping-maxwell)! - Disambiguate Drizzle relations with matching `relationName` values when a table has multiple foreign keys to the same model.

- [#10333](https://github.com/better-auth/better-auth/pull/10333) [`99dbdd7`](https://github.com/better-auth/better-auth/commit/99dbdd7ea98740d11689394220a718dfb9579276) Thanks [@c-nicol](https://github.com/c-nicol)! - Fixes Drizzle schema generation for fields that are both unique: true and index: true.

- Updated dependencies [[`03dc5a0`](https://github.com/better-auth/better-auth/commit/03dc5a046f536994950800ea557b8e2e2e0cdfdd), [`7508940`](https://github.com/better-auth/better-auth/commit/750894037639c4158472cc1d4994b0e07bf1f59a), [`bae7198`](https://github.com/better-auth/better-auth/commit/bae71988ab79aeb4f19f245ceabac9eca8706a50), [`ef4d273`](https://github.com/better-auth/better-auth/commit/ef4d27360cec8a0bc11a94e135ea4a3dd32b1969), [`6758231`](https://github.com/better-auth/better-auth/commit/6758231905d2e86a7b3f058dd05c17ba739aa80f), [`99dbdd7`](https://github.com/better-auth/better-auth/commit/99dbdd7ea98740d11689394220a718dfb9579276), [`086ca91`](https://github.com/better-auth/better-auth/commit/086ca91f51dd8158aff6cbf54c4f9c7ce220914d), [`8f2dedd`](https://github.com/better-auth/better-auth/commit/8f2dedd89301da9fb52c1a64df6a9683f9be55fd), [`4e685ee`](https://github.com/better-auth/better-auth/commit/4e685eef420b5576913b9803b58c7e7ee7342203), [`3bf0e49`](https://github.com/better-auth/better-auth/commit/3bf0e4981e025ba9af684013a27b0102a04f7c56), [`f59a0ee`](https://github.com/better-auth/better-auth/commit/f59a0ee7895a024ddd4c5c387344173888e17be4), [`54fab08`](https://github.com/better-auth/better-auth/commit/54fab084469a27257e66a0814523ebac7145ef5d), [`0f2cc1b`](https://github.com/better-auth/better-auth/commit/0f2cc1b33b77850948dac4d889e5f46bba41e8d5), [`ae78109`](https://github.com/better-auth/better-auth/commit/ae781091186f321b4e4ec9e84f64b6e4d5ea1043), [`46d2bf0`](https://github.com/better-auth/better-auth/commit/46d2bf02c98902da7b344753372d48cfe0e5ebb3), [`29a373e`](https://github.com/better-auth/better-auth/commit/29a373eaf1778820061a9380c29831c2de2ce704), [`f6d18fa`](https://github.com/better-auth/better-auth/commit/f6d18fa8f79b9323e10b50f72e2b1a088844e4bb), [`f23ce50`](https://github.com/better-auth/better-auth/commit/f23ce5012ea47fac1a69b1dad203dfdef3830fd0), [`c4d1dda`](https://github.com/better-auth/better-auth/commit/c4d1ddaa952eab7edfec942fab223f35798518ab)]:
  - better-auth@1.6.24
  - @better-auth/core@1.6.24
  - @better-auth/telemetry@1.6.24

## 1.6.23

### Patch Changes

- [#10259](https://github.com/better-auth/better-auth/pull/10259) [`3fedfcb`](https://github.com/better-auth/better-auth/commit/3fedfcb01d0f2a3e653a98a0f7f7891949361b7a) Thanks [@bytaesu](https://github.com/bytaesu)! - Fix `better-auth generate` emitting an invalid Drizzle schema when a field's string default value contains a quote or backslash.

- Updated dependencies [[`8581f97`](https://github.com/better-auth/better-auth/commit/8581f97ea0000e03edd6aa7911efabf694a9ff95)]:
  - better-auth@1.6.23
  - @better-auth/core@1.6.23
  - @better-auth/telemetry@1.6.23

## 1.6.22

### Patch Changes

- Updated dependencies [[`c06a56d`](https://github.com/better-auth/better-auth/commit/c06a56d83a40bbaeac12d3a8b8b67e59f92a9110), [`8bd43d9`](https://github.com/better-auth/better-auth/commit/8bd43d9d8312fd9ddbfb8fb5c827cf0a0e55132d), [`3a035e9`](https://github.com/better-auth/better-auth/commit/3a035e968e27bfdee1e53ad857e5569090d9f2d1)]:
  - better-auth@1.6.22
  - @better-auth/core@1.6.22
  - @better-auth/telemetry@1.6.22

## 1.6.21

### Patch Changes

- [#10198](https://github.com/better-auth/better-auth/pull/10198) [`570267c`](https://github.com/better-auth/better-auth/commit/570267cd5e782f018933ce3af4f51dbd250bf7de) Thanks [@rachit367](https://github.com/rachit367)! - Honor `disableMigration` on plugin schema tables. Tables flagged with `disableMigration: true` are now skipped by `better-auth generate` (Drizzle and Prisma output) and by the runtime migrator, instead of being emitted and created anyway. The flag was previously dropped while assembling the table list, so it had no effect.

- Updated dependencies [[`e0762a1`](https://github.com/better-auth/better-auth/commit/e0762a127ce351a96614e60866b3455e6eddffa1), [`882cf9e`](https://github.com/better-auth/better-auth/commit/882cf9e592d1d305b5b78cadbb10aaeee7acd6dc), [`f52e1ab`](https://github.com/better-auth/better-auth/commit/f52e1ab50b60d289b64d6b06f1bff5a4358cdfd0), [`90d509e`](https://github.com/better-auth/better-auth/commit/90d509e0b9f72614170ad7124ae9d3a7a97d7d3a), [`b5bec19`](https://github.com/better-auth/better-auth/commit/b5bec193a56cec2f7b71c84d71dacb632f0b96a0), [`816d7f9`](https://github.com/better-auth/better-auth/commit/816d7f92522518e90d437c2a366d75db56690f86), [`239bcc8`](https://github.com/better-auth/better-auth/commit/239bcc836cf39c4fb409a15333be45134f9e9e65), [`1bc370a`](https://github.com/better-auth/better-auth/commit/1bc370aef5c249e82127cb9d35972101087ecde6), [`570267c`](https://github.com/better-auth/better-auth/commit/570267cd5e782f018933ce3af4f51dbd250bf7de), [`461ca6f`](https://github.com/better-auth/better-auth/commit/461ca6fd2453a2e145fa18a1df543e435e884701), [`88409b0`](https://github.com/better-auth/better-auth/commit/88409b0078c2bfddcc6503031fff333bfa045cd2), [`5953157`](https://github.com/better-auth/better-auth/commit/5953157acf619bcb8233c91952b1e4072202f055), [`b046f9e`](https://github.com/better-auth/better-auth/commit/b046f9ec112b2cf547efea8dc870a4895602c53b), [`ae647b4`](https://github.com/better-auth/better-auth/commit/ae647b4abe5a4d606c326f1ce0ffa2500b5424d1)]:
  - better-auth@1.6.21
  - @better-auth/core@1.6.21
  - @better-auth/telemetry@1.6.21

## 1.6.20

### Patch Changes

- Updated dependencies [[`21448b1`](https://github.com/better-auth/better-auth/commit/21448b1b77681e71e80ae0728d8658c936c18eb8), [`8ecf238`](https://github.com/better-auth/better-auth/commit/8ecf23817f5e501bdd8ab63ad5fdf2554ff1dff5), [`930f534`](https://github.com/better-auth/better-auth/commit/930f5341d956bf3075f43758392a5c7f50947104)]:
  - better-auth@1.6.20
  - @better-auth/core@1.6.20
  - @better-auth/telemetry@1.6.20

## 1.6.19

### Patch Changes

- [#9564](https://github.com/better-auth/better-auth/pull/9564) [`cfbb9a0`](https://github.com/better-auth/better-auth/commit/cfbb9a05243da942d4c5f9fae80077bbccd17f5c) Thanks [@brone1323](https://github.com/brone1323)! - fix(cli): handle directory path passed to --output in generate command

- [#10048](https://github.com/better-auth/better-auth/pull/10048) [`d6aec12`](https://github.com/better-auth/better-auth/commit/d6aec123d8cf9f50e357e67c2916010f9f09b561) Thanks [@tsushanth](https://github.com/tsushanth)! - fix(cli): serialize array additionalField defaultValue in drizzle generator

- Updated dependencies [[`de4aa52`](https://github.com/better-auth/better-auth/commit/de4aa52e991f0a56786300af3e0d9ac8331f1996), [`b4b0266`](https://github.com/better-auth/better-auth/commit/b4b02660c760fe4c8889d1311a3dbf3165f88d0b), [`5bd5e1c`](https://github.com/better-auth/better-auth/commit/5bd5e1cc73d2c9c38e69011f03038b61a4312a63), [`581f827`](https://github.com/better-auth/better-auth/commit/581f8271fb911cea2ce74810e086709909457cd3), [`8407885`](https://github.com/better-auth/better-auth/commit/840788502a13d6fa4aa4540b930ddb4a99dc1ed6), [`c1a8a64`](https://github.com/better-auth/better-auth/commit/c1a8a64c146fab20c7ad0076ffdf12eff9adc17a), [`635f190`](https://github.com/better-auth/better-auth/commit/635f1908702d0c63cf66b4e5f054e9d527a3c8f7), [`a787e0b`](https://github.com/better-auth/better-auth/commit/a787e0b66b368a1af0b4ba17c9750c2839668246), [`c2f718f`](https://github.com/better-auth/better-auth/commit/c2f718fcdeec0c1767bb8acd5fefdd3810863b0a), [`7d18175`](https://github.com/better-auth/better-auth/commit/7d18175637a0b95a501fde0cf3db080879367a9d)]:
  - better-auth@1.6.19
  - @better-auth/core@1.6.19
  - @better-auth/telemetry@1.6.19

## 1.6.18

### Patch Changes

- Updated dependencies [[`9ef7240`](https://github.com/better-auth/better-auth/commit/9ef7240fec4a9d8469dd5ed24249949d3400e732), [`b21a5f7`](https://github.com/better-auth/better-auth/commit/b21a5f7f6ca1f63c6b69666a498b4227b15e316c)]:
  - better-auth@1.6.18
  - @better-auth/core@1.6.18
  - @better-auth/telemetry@1.6.18

## 1.6.17

### Patch Changes

- [#9834](https://github.com/better-auth/better-auth/pull/9834) [`6987c62`](https://github.com/better-auth/better-auth/commit/6987c628f16b7c4bd855d73b16304b04a1fe766d) Thanks [@bytaesu](https://github.com/bytaesu)! - Resolve framework virtual-module imports when loading the auth config so the
  CLI no longer crashes on them: SvelteKit (`$app/*`, `$env/*`,
  `$service-worker`), Vite asset and query imports (`?raw`, `?url`, `?inline`,
  `?worker`, `.css`, `.svg`, and other known asset extensions), and Cloudflare
  Workers (`cloudflare:workers`). tsconfig `paths` aliases (including SvelteKit's
  `$lib` and any `kit.alias`) continue to resolve through the project's tsconfig.

- [#9729](https://github.com/better-auth/better-auth/pull/9729) [`108aadd`](https://github.com/better-auth/better-auth/commit/108aadd25171ffd20ee3a79a2650243a796067aa) Thanks [@GautamBytes](https://github.com/GautamBytes)! - Prisma schema generation now updates existing numeric fields when `bigint` changes, so regenerating after switching between `bigint: true` and `bigint: false` emits the correct `BigInt` or `Int` type.

- Updated dependencies [[`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`3e99e6c`](https://github.com/better-auth/better-auth/commit/3e99e6c77ef788377a3ddb7abe790c7dc3df1493), [`96c78c3`](https://github.com/better-auth/better-auth/commit/96c78c3e983ab3a2d914780fcc5d66d90537f9ac), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`ed7b6c9`](https://github.com/better-auth/better-auth/commit/ed7b6c9ac0fa2bb7f246f552b41046302ef8138c), [`e0a768c`](https://github.com/better-auth/better-auth/commit/e0a768c973f9d9ccd4aee959efcbe1fbcc2e608d), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`d9c526b`](https://github.com/better-auth/better-auth/commit/d9c526b2a57afe9e01ff25da400f1d634b4c1ac7), [`0c3856f`](https://github.com/better-auth/better-auth/commit/0c3856f098f4a130abc49e9003ebc285824b0ba7), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7), [`7343284`](https://github.com/better-auth/better-auth/commit/73432841493a2d99144786c986ee57c071d816d8), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`8960f5f`](https://github.com/better-auth/better-auth/commit/8960f5f3bd2f0dccbfb768d69737d8a24d793a9e), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`5c289b5`](https://github.com/better-auth/better-auth/commit/5c289b52bc166be3a36ec3c112b04195dc7621d8), [`1dbf5bb`](https://github.com/better-auth/better-auth/commit/1dbf5bb59de5d628f0d07d5e846eba8287b831d7), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`baeaa00`](https://github.com/better-auth/better-auth/commit/baeaa00bc2a600c04f746c7cc2a07065b7691dcc), [`59e0ccb`](https://github.com/better-auth/better-auth/commit/59e0ccbedc6c336b1e77f71c62484d654fd2fca3), [`b803c61`](https://github.com/better-auth/better-auth/commit/b803c61fdcfc64be4e26bf6fa10953621f0070cc), [`fdef997`](https://github.com/better-auth/better-auth/commit/fdef997eb944d85254816f7a4b2d76c06e9b8ec7)]:
  - better-auth@1.6.17
  - @better-auth/core@1.6.17
  - @better-auth/telemetry@1.6.17

## 1.6.16

### Patch Changes

- Updated dependencies [[`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`87e7aa5`](https://github.com/better-auth/better-auth/commit/87e7aa5e0fd8f19b326beb5bec409a9ed1f245ca), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`893cf6c`](https://github.com/better-auth/better-auth/commit/893cf6cb3f1f2669b39f6ac8d3d49cf830e5732e), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15), [`5e49c56`](https://github.com/better-auth/better-auth/commit/5e49c56a9e12a9b6b3fd1202bbc7a2fc97aeeafd), [`cb1cbfa`](https://github.com/better-auth/better-auth/commit/cb1cbfa4ccba1ce13f7fea419a6fc37dcbdc2f15)]:
  - better-auth@1.6.16
  - @better-auth/core@1.6.16
  - @better-auth/telemetry@1.6.16

## 1.6.15

### Patch Changes

- Updated dependencies [[`1012b69`](https://github.com/better-auth/better-auth/commit/1012b690466ccd7078441dbfb406eef166fca805), [`ad60333`](https://github.com/better-auth/better-auth/commit/ad60333d1517142d688c61b6ccee14b4c30864ae), [`0933c05`](https://github.com/better-auth/better-auth/commit/0933c050ff8735466a273347c9aab0fdd8cd38ff), [`b0ddfd3`](https://github.com/better-auth/better-auth/commit/b0ddfd3433cafac312ee99ec5fb7dbb9a240da35)]:
  - better-auth@1.6.15
  - @better-auth/core@1.6.15
  - @better-auth/telemetry@1.6.15

## 1.6.14

### Patch Changes

- Updated dependencies [[`2d9781a`](https://github.com/better-auth/better-auth/commit/2d9781a83ddc7b51ecffbd7d24c28e4b917e2323), [`5a2d642`](https://github.com/better-auth/better-auth/commit/5a2d642bc7d940f4242df9b304818a8653ea2a10), [`13abc79`](https://github.com/better-auth/better-auth/commit/13abc7922b47f800da59ca212d364a64feeec91f), [`9d3450a`](https://github.com/better-auth/better-auth/commit/9d3450ae23e8387d24adfb7bb1cb24cc6965b6e3)]:
  - better-auth@1.6.14
  - @better-auth/core@1.6.14
  - @better-auth/telemetry@1.6.14

## 1.6.13

### Patch Changes

- Updated dependencies [[`e7eb45b`](https://github.com/better-auth/better-auth/commit/e7eb45b065903f5fccddae491696cb069814a3c8), [`03e6c94`](https://github.com/better-auth/better-auth/commit/03e6c94e965a7e87c1d44074b8e90257cb1f1cd2), [`1e5b808`](https://github.com/better-auth/better-auth/commit/1e5b80847208cf839c9d45363ca19b8eab41c68a), [`13abc79`](https://github.com/better-auth/better-auth/commit/13abc7922b47f800da59ca212d364a64feeec91f)]:
  - better-auth@1.7.0-beta.4
  - @better-auth/core@1.7.0-beta.4
  - @better-auth/telemetry@1.7.0-beta.4

## 1.7.0-beta.3

### Minor Changes

- [#9501](https://github.com/better-auth/better-auth/pull/9501) [`526aa32`](https://github.com/better-auth/better-auth/commit/526aa322efd648cc2d2583897ab3d24ba565fa6f) Thanks [@bytaesu](https://github.com/bytaesu)! - The CLI now auto-detects auth configs that export the same instance as both a named export and the default export (e.g. `export const auth = betterAuth(...); export default auth;`). Previously such configs failed when no explicit `--config` path was passed.

### Patch Changes

- Updated dependencies [[`4e8e4c7`](https://github.com/better-auth/better-auth/commit/4e8e4c7fc5fb2723144cbf41c4a1bfa28de8d671), [`523f95c`](https://github.com/better-auth/better-auth/commit/523f95c10db24b790bbd75fe85c86c34d3465267), [`729c00d`](https://github.com/better-auth/better-auth/commit/729c00d74c94f558893da1e3a9ee86451d1b23da)]:
  - better-auth@1.7.0-beta.3
  - @better-auth/core@1.7.0-beta.3
  - @better-auth/telemetry@1.7.0-beta.3

## 1.7.0-beta.2

### Patch Changes

- Updated dependencies [[`9aed910`](https://github.com/better-auth/better-auth/commit/9aed910499eb4cbc3dd0c395ff5534893daab7a4), [`acbd6ef`](https://github.com/better-auth/better-auth/commit/acbd6ef69f88ea54174446ac0465a426bad7ca09), [`954b664`](https://github.com/better-auth/better-auth/commit/954b664f4f251f8dd028451dab3ab43067dbf890), [`39d6af2`](https://github.com/better-auth/better-auth/commit/39d6af2a392dc41018a036d1d909dc48c09749c9)]:
  - better-auth@1.7.0-beta.2
  - @better-auth/core@1.7.0-beta.2
  - @better-auth/telemetry@1.7.0-beta.2

## 1.7.0-beta.1

### Patch Changes

- Updated dependencies [[`5142e9c`](https://github.com/better-auth/better-auth/commit/5142e9cec55825eb14da0f14022ae02d3c9dfd45), [`484ce6a`](https://github.com/better-auth/better-auth/commit/484ce6a262c39b9c1be91d37774a2a13de3a5a1f), [`f875897`](https://github.com/better-auth/better-auth/commit/f8758975ae475429d56b34aa6067e304ee973c8f), [`c7d2253`](https://github.com/better-auth/better-auth/commit/c7d22539ec4f7322d9625ae2953d397c3863d097), [`9a6d475`](https://github.com/better-auth/better-auth/commit/9a6d4759cd4451f0535d53f171bcfc8891c41db7), [`513dabb`](https://github.com/better-auth/better-auth/commit/513dabb132e2c08a5b6d3b7e88dd397fcd66c1af), [`6f2948e`](https://github.com/better-auth/better-auth/commit/6f2948e87bb5fa14bd2174a91f7143e1eced1b87)]:
  - better-auth@1.7.0-beta.1
  - @better-auth/core@1.7.0-beta.1
  - @better-auth/telemetry@1.7.0-beta.1

## 1.7.0-beta.0

## 1.6.10

### Patch Changes

- [#9455](https://github.com/better-auth/better-auth/pull/9455) [`e44427b`](https://github.com/better-auth/better-auth/commit/e44427b37331c6bcf29d553ed2f135a512bcd750) Thanks [@GautamBytes](https://github.com/GautamBytes)! - Fix `auth init` to generate working MySQL and PostgreSQL Kysely database configs by passing the database driver directly.

- Updated dependencies [[`1e0f26d`](https://github.com/better-auth/better-auth/commit/1e0f26d4c83608d14a533f33458ade0f8504fd16), [`8c1e917`](https://github.com/better-auth/better-auth/commit/8c1e91757d91d103c332e90201c39ce5892c37e8), [`b2d655c`](https://github.com/better-auth/better-auth/commit/b2d655c77c7c627ada17456d1de106fdce6fa18e), [`09f1327`](https://github.com/better-auth/better-auth/commit/09f1327acb9c6bbfeb272dc62c7013172cf33153), [`906b7b3`](https://github.com/better-auth/better-auth/commit/906b7b34a710d49798e166395da2bcd2be13ef46), [`e9c978e`](https://github.com/better-auth/better-auth/commit/e9c978e2af9e61d35f50fd040305cbb8fdda32ba), [`e71aad3`](https://github.com/better-auth/better-auth/commit/e71aad3b6d67502cfb770fa8890f3ab58c537114), [`80a655d`](https://github.com/better-auth/better-auth/commit/80a655d271dcae5f785a70f13be60f80fb828cf1), [`15ff28a`](https://github.com/better-auth/better-auth/commit/15ff28a957a18df8ecd2aa08d66b94c91ae9a6a4), [`88a7c67`](https://github.com/better-auth/better-auth/commit/88a7c678f4db3f7da580d53071b2595b92354a45), [`9a7b51d`](https://github.com/better-auth/better-auth/commit/9a7b51d0d3dfbc6b2697fe5f9edd0bb480bdf89b), [`1b25902`](https://github.com/better-auth/better-auth/commit/1b259024dcd1bbbc08559ee057f22c01929a72a7), [`cf59136`](https://github.com/better-auth/better-auth/commit/cf591360e72a8d01741618cd61cdeea84cf8398a), [`a597ee0`](https://github.com/better-auth/better-auth/commit/a597ee01ed4e6d85aba5ee9f15100acc578390d9), [`fc02ced`](https://github.com/better-auth/better-auth/commit/fc02cedb708e2b5987a177539a903cc35155a426), [`9f1ef1f`](https://github.com/better-auth/better-auth/commit/9f1ef1f7e5500e0b3dbe2a18e25e3519847cd7a9), [`36ef808`](https://github.com/better-auth/better-auth/commit/36ef808c6cedec6eeb9a3a4e6790e0ab46d96ff3), [`c1336c5`](https://github.com/better-auth/better-auth/commit/c1336c563d45f93ca3fd4da4e6c767fc267d86d0), [`3a9a2c3`](https://github.com/better-auth/better-auth/commit/3a9a2c37eeab1d0c98845a47642d4dc27fe54ceb), [`fde0432`](https://github.com/better-auth/better-auth/commit/fde043207ef3d5a5e1f74aa5ddabf77d523d52d4), [`2220a6d`](https://github.com/better-auth/better-auth/commit/2220a6d6c25ebd24c8568131636389dc0c12f82b)]:
  - better-auth@1.6.10
  - @better-auth/core@1.6.10
  - @better-auth/telemetry@1.6.10

## 1.6.9

### Patch Changes

- Updated dependencies [[`815ecf6`](https://github.com/better-auth/better-auth/commit/815ecf62b6f6c5bf656ab55da393ce63d7eed0a6)]:
  - @better-auth/core@1.6.9
  - better-auth@1.6.9
  - @better-auth/telemetry@1.6.9

## 1.6.8

### Patch Changes

- Updated dependencies [[`856ab24`](https://github.com/better-auth/better-auth/commit/856ab2426c0dce7377ee1ca26dbb7d9e52fb6429), [`9aa8e63`](https://github.com/better-auth/better-auth/commit/9aa8e63de84549634216e13e407cf6d8aa61acc3)]:
  - better-auth@1.6.8
  - @better-auth/core@1.6.8
  - @better-auth/telemetry@1.6.8

## 1.6.7

### Patch Changes

- Updated dependencies [[`307196a`](https://github.com/better-auth/better-auth/commit/307196a405e067f4a863de2ed68528e8d4bdc162), [`4a180f0`](https://github.com/better-auth/better-auth/commit/4a180f0b0c084c59e7b006058d3fdbd8542face5), [`4f373ee`](https://github.com/better-auth/better-auth/commit/4f373eed8a42e02460dbd2ee9973b9493cea04eb), [`e1b1cfc`](https://github.com/better-auth/better-auth/commit/e1b1cfc7a262c8bf0c383a7b2b1d140472d33e56), [`d053a45`](https://github.com/better-auth/better-auth/commit/d053a4583e0db9132e52a100ae33e13d040a6bae)]:
  - better-auth@1.6.7
  - @better-auth/core@1.6.7
  - @better-auth/telemetry@1.6.7

## 1.6.6

### Patch Changes

- Updated dependencies [[`b5742f9`](https://github.com/better-auth/better-auth/commit/b5742f9d08d7c6ae0848279b79c8bcc0a09082d7), [`4debfb6`](https://github.com/better-auth/better-auth/commit/4debfb600ff448f3e63ed242a2fb5a2c41654be1), [`9ea7eb1`](https://github.com/better-auth/better-auth/commit/9ea7eb1eab28d50d40836ab4e2cbe5a81c4da1aa), [`a844c7d`](https://github.com/better-auth/better-auth/commit/a844c7dd087715678787cb10bf9670fad46e535b), [`ab4c10f`](https://github.com/better-auth/better-auth/commit/ab4c10fbc09defcd851d614acecc111cc114b543), [`a61083e`](https://github.com/better-auth/better-auth/commit/a61083e023163d0a14d9e886ce556ba459677428), [`e64ff72`](https://github.com/better-auth/better-auth/commit/e64ff720fb8514cb78aedd1660223d8b948284da)]:
  - @better-auth/core@1.6.6
  - better-auth@1.6.6
  - @better-auth/telemetry@1.6.6

## 1.6.5

### Patch Changes

- Updated dependencies [[`938dd80`](https://github.com/better-auth/better-auth/commit/938dd80e2debfab7f7ef480792a5e63876e779d9), [`0538627`](https://github.com/better-auth/better-auth/commit/05386271ca143d07416297611d3b31e6c20e2f2a)]:
  - better-auth@1.6.5
  - @better-auth/core@1.6.5
  - @better-auth/telemetry@1.6.5

## 1.6.4

### Patch Changes

- Updated dependencies [[`9aed910`](https://github.com/better-auth/better-auth/commit/9aed910499eb4cbc3dd0c395ff5534893daab7a4), [`acbd6ef`](https://github.com/better-auth/better-auth/commit/acbd6ef69f88ea54174446ac0465a426bad7ca09), [`39d6af2`](https://github.com/better-auth/better-auth/commit/39d6af2a392dc41018a036d1d909dc48c09749c9)]:
  - better-auth@1.6.4
  - @better-auth/core@1.6.4
  - @better-auth/telemetry@1.6.4

## 1.6.3

### Patch Changes

- [#9032](https://github.com/better-auth/better-auth/pull/9032) [`4673c6d`](https://github.com/better-auth/better-auth/commit/4673c6d83ce0710e8875e81539b376ee408e28b3) Thanks [@bytaesu](https://github.com/bytaesu)! - fix tsconfig path alias resolution for extended configs and mid-path wildcards

- Updated dependencies [[`6ce30cf`](https://github.com/better-auth/better-auth/commit/6ce30cf13853619b9022e93bd6ecb956bc32482d), [`f6428d0`](https://github.com/better-auth/better-auth/commit/f6428d02fcabc2e628f39b0e402f1a6eb0602649), [`c5066fe`](https://github.com/better-auth/better-auth/commit/c5066fe5d68babf2376cfc63d813de5542eca463), [`5f84335`](https://github.com/better-auth/better-auth/commit/5f84335815d75410320bdfa665a6712d3416b04f), [`93d3871`](https://github.com/better-auth/better-auth/commit/93d3871bd2f7c2fdd423c4c88a22a50b6333e656), [`544f1c6`](https://github.com/better-auth/better-auth/commit/544f1c63c9826831d96a126fbe568d8a8a8fde68)]:
  - better-auth@1.7.0-beta.0
  - @better-auth/core@1.7.0-beta.0
  - @better-auth/telemetry@1.7.0-beta.0
- Updated dependencies [[`5142e9c`](https://github.com/better-auth/better-auth/commit/5142e9cec55825eb14da0f14022ae02d3c9dfd45), [`484ce6a`](https://github.com/better-auth/better-auth/commit/484ce6a262c39b9c1be91d37774a2a13de3a5a1f), [`f875897`](https://github.com/better-auth/better-auth/commit/f8758975ae475429d56b34aa6067e304ee973c8f), [`6ce30cf`](https://github.com/better-auth/better-auth/commit/6ce30cf13853619b9022e93bd6ecb956bc32482d), [`f6428d0`](https://github.com/better-auth/better-auth/commit/f6428d02fcabc2e628f39b0e402f1a6eb0602649), [`9a6d475`](https://github.com/better-auth/better-auth/commit/9a6d4759cd4451f0535d53f171bcfc8891c41db7), [`513dabb`](https://github.com/better-auth/better-auth/commit/513dabb132e2c08a5b6d3b7e88dd397fcd66c1af), [`c5066fe`](https://github.com/better-auth/better-auth/commit/c5066fe5d68babf2376cfc63d813de5542eca463), [`5f84335`](https://github.com/better-auth/better-auth/commit/5f84335815d75410320bdfa665a6712d3416b04f)]:
  - better-auth@1.6.3
  - @better-auth/core@1.6.3
  - @better-auth/telemetry@1.6.3

## 1.6.2

### Patch Changes

- Updated dependencies [[`9deb793`](https://github.com/better-auth/better-auth/commit/9deb7936aba7931f2db4b460141f476508f11bfd), [`2cbcb9b`](https://github.com/better-auth/better-auth/commit/2cbcb9baacdd8e6fa1ed605e9b788f8922f0a8c2), [`b20fa42`](https://github.com/better-auth/better-auth/commit/b20fa424c379396f0b86f94fbac1604e4a17fe19), [`608d8c3`](https://github.com/better-auth/better-auth/commit/608d8c3082c2d6e52c6ca6a8f38348619869b1ae), [`8409843`](https://github.com/better-auth/better-auth/commit/84098432ad8432fe33b3134d933e574259f3430a), [`e78a7b1`](https://github.com/better-auth/better-auth/commit/e78a7b120d56b7320cc8d818270e20057963a7b2)]:
  - better-auth@1.6.2
  - @better-auth/core@1.6.2
  - @better-auth/telemetry@1.6.2

## 1.6.1

### Patch Changes

- Updated dependencies [[`2e537df`](https://github.com/better-auth/better-auth/commit/2e537df5f7f2a4263f52cce74d7a64a0a947792b), [`f61ad1c`](https://github.com/better-auth/better-auth/commit/f61ad1cab7360e4460e6450904e97498298a79d5), [`7495830`](https://github.com/better-auth/better-auth/commit/749583065958e8a310badaa5ea3acc8382dc0ca2)]:
  - better-auth@1.6.1
  - @better-auth/core@1.6.1
  - @better-auth/telemetry@1.6.1

## 1.6.0

### Minor Changes

- [#8836](https://github.com/better-auth/better-auth/pull/8836) [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Migrate MCP server URL to mcp.better-auth.com

### Patch Changes

- Updated dependencies [[`dd537cb`](https://github.com/better-auth/better-auth/commit/dd537cbdeb618abe9e274129f1670d0c03e89ae5), [`bd9bd58`](https://github.com/better-auth/better-auth/commit/bd9bd58f8768b2512f211c98c227148769d533c5), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`5dd9e44`](https://github.com/better-auth/better-auth/commit/5dd9e44c041839bf269056cb246fd617abe6cd33), [`469eee6`](https://github.com/better-auth/better-auth/commit/469eee6d846b32a43f36b418868e6a4c916382dc), [`560230f`](https://github.com/better-auth/better-auth/commit/560230f751dfc5d6efc8f7f3f12e5970c9ba09ea)]:
  - better-auth@1.6.0
  - @better-auth/core@1.6.0
  - @better-auth/telemetry@1.6.0

## 1.6.0-beta.0

### Minor Changes

- [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b) Thanks [@gustavovalverde](https://github.com/gustavovalverde)! - Migrate MCP server URL to mcp.better-auth.com

### Patch Changes

- Updated dependencies [[`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b), [`28b1291`](https://github.com/better-auth/better-auth/commit/28b1291a86d726b8f2602bf1f4898451cf7c195b)]:
  - better-auth@1.6.0-beta.0
  - @better-auth/core@1.6.0-beta.0
  - @better-auth/telemetry@1.6.0-beta.0
