---
"better-auth": patch
---

Organization permission checks now limit the cost of large requests.

Checks allow up to 64 unrecognized roles, 64 resources, and 256 actions. Members with more than 64 recognized roles may need to request fewer resources or actions at once. For oversized checks, `/organization/has-permission` returns `400`, organization API key operations return `403`, and `checkRolePermission` returns `false`.

Member and invitation role lists now ignore duplicate roles. Permission checks ignore duplicate actions within a resource. The `/organization/has-permission` endpoint also applies these limits to the deprecated `permission` field and treats names such as `toString` as ordinary resource names.
