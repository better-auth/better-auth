---
"better-auth": patch
---

Deleting an organization dynamic role now checks every candidate member before allowing deletion, so a member assigned to the role is not missed behind other substring-matching roles. Inviting a user or updating a member's roles also checks all matching dynamic role records when validating requested roles.
