---
"better-auth": patch
---

Email OTP now rejects a stored code it cannot decrypt as an invalid code, with `storeOTP: "encrypted"` or a custom `decrypt` function. Before, the request failed with a server error, for example for a code stored before encryption was turned on.
