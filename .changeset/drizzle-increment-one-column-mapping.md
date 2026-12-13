---
"@better-auth/drizzle-adapter": patch
---

The Drizzle adapter's `incrementOne` now writes to the column of the field you name, even when that field's custom `fieldName` equals the name of another field.
