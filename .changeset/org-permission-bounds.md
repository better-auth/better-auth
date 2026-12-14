---
"better-auth": patch
---

Organization permission checks now limit the cost of large requests.

Checks allow up to 64 unrecognized roles, 64 resources, and 256 actions. Members with more than 64 recognized roles may need to request fewer resources or actions at once. The server returns `400` for oversized checks, and `checkRolePermission` returns `false`.

Role writes and permission checks now ignore duplicates. The `/organization/has-permission` endpoint also applies these limits to the deprecated `permission` field and treats names such as `toString` as ordinary resource names.
