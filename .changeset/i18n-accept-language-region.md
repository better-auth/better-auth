---
"@better-auth/i18n": patch
---

Header-based locale detection now honors regional translations such as `zh-TW` or `pt-BR` instead of always using the base language, and falls back to the base language when no regional translation exists.
