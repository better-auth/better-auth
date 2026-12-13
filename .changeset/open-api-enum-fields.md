---
"better-auth": patch
---

The OpenAPI schema now describes fields that take a fixed set of values, such as an `additionalFields` entry with `type: ["free", "pro"]`, as a string with an `enum` list. Before, it put the list of values in `type`, which is not valid OpenAPI.
