---
"@better-auth/cimd": patch
---

The Node metadata transport now rejects the fetch when the connection to the metadata host fails at once, for example when the server has no route to the host's address family. On some Node releases this failure previously raised an uncaught exception that ended the process.
